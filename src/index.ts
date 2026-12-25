#!/usr/bin/env node
import { sendToIntake, shouldRouteWorkerDm } from "./dm-intake.js";
// PROJECT: claude-automation, agent-lifecycle, agents-mcp-homelab-deploy
// Issue: https://github.com/Piotr1215/claude/issues/42 (lineage), #129 (DuckDB drop)
//
// Agent communication over NATS. Two modes, picked at boot via AGENTS_TRANSPORT:
//
//   stdio (default) — one MCP process per user, spawned by Claude Code.
//                     `agent_register` binds the process's identity.
//
//   http            — single shared process fronted by streamable HTTP. Each
//                     engineer's Claude Code negotiates its own session; each
//                     session holds its own binding, its own McpServer, and
//                     its own connected NATS-driven notification fan-in. Used
//                     by the homelab + loft.rocks deployments.
//
// All persistence lives on NATS: presence on `agents.presence`, and the
// `agents-history` JetStream stream captures every DM/channel/broadcast for
// history reads (#123 Phase 1 — JetStream-only audit store). No DuckDB.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "crypto";
import { createServer, IncomingMessage, ServerResponse, Server } from "http";
import { z } from "zod";
import { appendFileSync, realpathSync } from "fs";
import { fileURLToPath } from "url";
import * as registry from "./registry.js";
import * as history from "./history.js";
import { initNatsTransport, NatsTransport } from "./nats.js";
import { CLAIM_REFRESH_MS, kvStore, NameClaims } from "./claims.js";
import {
  buildChannelNotification,
  buildDmNotification,
  buildBroadcastNotification,
  CHANNEL_METHOD,
} from "./notifications.js";
import {
  validateMessageBody,
  validateDmTarget,
  dmTargetIsReachable,
  broadcastGroupIsReachable,
  validateAgentName,
} from "./validation.js";
import {
  CodexAppServerSocket,
  deliverBoundedCodexNudge,
  readCodexBinding,
  resolveCodexNudgeTimeoutMs,
} from "./codex-nudges.js";
import { AgyPaneDelivery, agyPaneFromEnv } from "./agy-nudges.js";
import { AgyServerClient, readAgyServerInfo, servesSharedServer } from "./agy-server.js";
import { clipContent, fitToBudget, limitSchema, sinceIdSchema } from "./bounds.js";
import { readHttpSecurityPolicy, validateHttpRequest, type HttpSecurityPolicy } from "./http-security.js";

const SERVER_NAME = "agents";
const SERVER_VERSION = "5.1.1";
const DEFAULT_NATS_URL = "nats://nats.nats.svc:4222";
const LOG_FILE = process.env.AGENTS_LOG_FILE || "";

let natsTransport: NatsTransport | null = null;

export interface SessionBinding { name: string; group: string; agentId: string; }

interface BindingOwner {
  getBinding: () => SessionBinding | null;
  setBinding: (b: SessionBinding | null) => void;
}

// Tool-supplied names are actor labels. Only the session that claimed a local
// name may use it. Endpoint authentication belongs at the HTTP gateway.
const agentOwners = new Map<string, BindingOwner>();

// Bus-wide name claims (see claims.ts); null until NATS is up, and in tests
// that do not set one.
let nameClaims: NameClaims | null = null;
export function setNameClaims(claims: NameClaims | null): void {
  nameClaims = claims;
}

export type AgentTransport = Pick<NatsTransport,
  "getHost" | "trackLocal" | "untrackLocal" | "publishBeat" | "getRemotePeers" |
  "publishBroadcast" | "publishDirectMessage" | "publishChannelMessage"
>;

interface Session {
  id: string;
  server: McpServer;
  transport: StdioServerTransport | StreamableHTTPServerTransport;
  getBinding: () => SessionBinding | null;
  setBinding: (b: SessionBinding | null) => void;
  lastActivity: number;
  codexBridge?: CodexAppServerSocket;
  codexBridgeSocket?: string;
}

const sessions = new Map<string, Session>();

function closeCodexBridge(session: Session | undefined): void {
  if (!session) return;
  session.codexBridge?.close();
  session.codexBridge = undefined;
  session.codexBridgeSocket = undefined;
}

// Both transports release delivery resources when their actor changes or leaves.
function createBinding(getSession: () => Session | undefined): BindingOwner {
  let binding: SessionBinding | null = null;
  return {
    getBinding: () => binding,
    setBinding: (next) => {
      if (binding?.agentId !== next?.agentId) closeCodexBridge(getSession());
      binding = next;
    },
  };
}

// Tunables for HTTP-mode session housekeeping. Defaults err on the side of
// dropping unbound sessions quickly (clients that initialize but never call
// agent_register are almost always dead reconnects) while leaving bound
// sessions alone — those carry live agent identity and must not be reaped
// just for being quiet. PUSH_TIMEOUT_MS guards against a single dead SSE
// stalling fan-out to every other bound session.
const UNBOUND_SESSION_TIMEOUT_MS = Number(process.env.AGENTS_UNBOUND_TIMEOUT_MS) || 60_000;
const SESSION_SWEEP_INTERVAL_MS = Number(process.env.AGENTS_SWEEP_INTERVAL_MS) || 30_000;
const PUSH_TIMEOUT_MS = Number(process.env.AGENTS_PUSH_TIMEOUT_MS) || 1_000;

function logToFile(type: string, content: string): void {
  if (!LOG_FILE) return;
  try {
    const ts = new Date().toLocaleTimeString("en-GB", { hour12: false });
    appendFileSync(LOG_FILE, `[${ts}] [${type}] ${content}\n`);
  } catch { /* best-effort */ }
}

// An expected execution failure: wrong owner, bad argument, bus not ready. It
// reaches the client as a result with isError true and a recovery message.
export class ToolFailure extends Error {}

export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

// Wrap a handler so every response carries `_meta` with chars/lines/ms. A
// ToolFailure or any other thrown error becomes an isError result: a text
// that starts with "Error:" alone looks like success to protocol clients. The
// old implementation also wrote per-call rows to DuckDB's tool_metrics; that
// telemetry store is gone with #129. If anyone wants per-tool metrics again,
// they'll land on a dedicated JetStream subject, not a relational store.
async function withMeta(fn: () => Promise<string>): Promise<ToolResult> {
  const startTime = Date.now();
  let result: string;
  try {
    result = await fn();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { content: [{ type: "text", text: message.startsWith("Error:") ? message : `Error: ${message}` }], isError: true };
  }
  const durationMs = Date.now() - startTime;
  const meta = { chars: result.length, lines: result.split("\n").length, ms: durationMs };
  const finalResult = result.startsWith("{")
    ? JSON.stringify({ ...JSON.parse(result), _meta: meta })
    : `${result}\n---\n_meta: ${JSON.stringify(meta)}`;
  return { content: [{ type: "text", text: finalResult }] };
}

// Note appended when older history did not fit the result budget.
function omittedNote(all: history.HistoryMessage[], omitted: number): string {
  const firstId = all[0]?.id ?? 0;
  return `${omitted} older message${omitted === 1 ? "" : "s"} omitted to keep this result under the size cap. ` +
    `Ask for a smaller limit to see fewer, or read forward with messages_since(since_id=${Math.max(firstId - 1, 0)}); ` +
    `it spans every subject, so filter by channel, group or agent.`;
}

// Compact history text, newest messages first in priority, oldest-to-newest on screen.
function compactHistory(header: (count: number) => string, messages: history.HistoryMessage[], blank: string): string {
  const lines = messages.map((m) => {
    const ts = new Date(m.timestamp).toLocaleTimeString();
    const from = m.from_agent?.split("-")[0] || blank;
    return `[${ts}] ${from}: ${clipContent(m.content)}`;
  });
  const { kept, omitted } = fitToBudget(lines, (l) => l.length, "newest");
  const note = omitted > 0 ? `\n${omittedNote(messages, omitted)}` : "";
  return `${header(kept.length)}:\n${kept.join("\n")}${note}`;
}

// Detailed history JSON under the same budget.
function detailedHistory(head: Record<string, unknown>, messages: history.HistoryMessage[], shape: (m: history.HistoryMessage) => Record<string, unknown>): string {
  const rows = messages.map((m) => shape({ ...m, content: clipContent(m.content) }));
  const { kept, omitted } = fitToBudget(rows, (r) => JSON.stringify(r).length, "newest");
  return JSON.stringify({
    ...head,
    count: kept.length,
    ...(omitted > 0 ? { omitted, note: omittedNote(messages, omitted) } : {}),
    messages: kept,
  });
}

// Forward polls keep the oldest messages so last_id never skips one; the
// caller pages by calling again with since_id = last_id.
function pollResult(sinceId: number, rows: Array<{ id: number }>): string {
  if (rows.length === 0) return JSON.stringify({ messages: [], last_id: sinceId });
  const { kept, omitted } = fitToBudget(rows, (r) => JSON.stringify(r).length, "oldest");
  return JSON.stringify({
    messages: kept,
    last_id: kept[kept.length - 1].id,
    ...(omitted > 0 ? { omitted, note: `${omitted} more message${omitted === 1 ? "" : "s"} not returned to stay under the size cap. Call again with since_id=last_id to read them.` } : {}),
  });
}

export function createMcpServer(
  session: BindingOwner,
  transport: AgentTransport | null | (() => AgentTransport | null) = () => natsTransport,
): McpServer {
  let natsTransport = typeof transport === "function" ? transport() : transport;
  // Identifies this MCP session in name claims, so a re-register is not a clash.
  const instance = randomUUID();
  const withReady = (fn: () => Promise<string>) => withMeta(() => {
    if (typeof transport === "function") {
      natsTransport = transport();
      if (!natsTransport) {
        return Promise.reject(new ToolFailure("bus connecting, retry. The server is still joining the NATS bus; wait a few seconds and repeat the call."));
      }
    }
    return fn();
  });
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: {
        tools: {},
        experimental: { "claude/channel": {} },
      },
      instructions: "Multi-agent coordination server with live session push. agent_register(name, description, group) both joins and binds this session — from that moment on, DMs to this name and broadcasts to this group push in as <channel source=\"agents\" kind=\"dm|broadcast|channel\">body</channel> tags. Use agent_broadcast, agent_dm, channel_send for outbound. Use *_history tools for catch-up reads. Deregister on shutdown.",
    },
  );

  function requireOwner(name: string): registry.Agent {
    const binding = session.getBinding();
    if (!binding || binding.name !== name || agentOwners.get(name) !== session) {
      throw new Error(`This session does not own '${name}'. Call agent_register with a free name and use that name.`);
    }
    const agent = registry.getAgent(binding.agentId);
    if (!agent || agent.name !== name) {
      throw new Error(`Your registration for '${name}' is gone. Call agent_register again.`);
    }
    return agent;
  }

  function releaseBinding(): void {
    const binding = session.getBinding();
    if (!binding) return;
    if (agentOwners.get(binding.name) === session) {
      agentOwners.delete(binding.name);
      void nameClaims?.release(binding.name);
      registry.deregisterAgent(binding.agentId);
      natsTransport?.untrackLocal(binding.agentId);
    }
    session.setBinding(null);
  }

  server.server.onclose = releaseBinding;

  server.registerTool(
    "agent_register",
    {
      title: "Join Conversation",
      description: "Register as an agent. Returns agent_id and list of active peers in your group.",
      inputSchema: {
        name: z.string().describe("Agent name"),
        description: z.string().describe("What this agent does"),
        group: z.string().optional().default("default").describe("Agent group (default: 'default')"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ name, group }) => withReady(async () => {
      const nameErr = validateAgentName(name);
      if (nameErr) throw new ToolFailure(`${nameErr}. Register under a name that says what you do.`);

      const groupName = group || "default";
      const host = natsTransport?.getHost() ?? "local";
      const agentId = registry.generateAgentId(name, host);

      const owner = agentOwners.get(name);
      if ((owner && owner !== session) || (registry.getAgentByName(name) && owner !== session)) {
        throw new Error(`Agent '${name}' is owned by another session. Use a free name or close the owning session first.`);
      }
      const claim = await nameClaims?.claim(name, { instance, agent_id: agentId, group: groupName, host, ts: Date.now() });
      if (claim && !claim.ok) {
        throw new Error(`Agent '${name}' is taken by a live session on ${claim.holder.host} (group ${claim.holder.group}). Pick another name.`);
      }
      const previous = session.getBinding();
      if (previous && previous.name !== name) releaseBinding();
      agentOwners.set(name, session);
      registry.registerAgent(agentId, name, groupName);

      const peers = registry
        .getAgents(groupName)
        .filter((a) => a.name !== name)
        .map((a) => ({ name: a.name, group: a.group_name }));

      session.setBinding({ name, group: groupName, agentId });
      await agyDelivery()?.label(name, groupName);

      if (natsTransport) {
        const localAgent = { agent_id: agentId, name, group: groupName };
        natsTransport.trackLocal(localAgent);
        await natsTransport.publishBeat(localAgent);
      }

      return JSON.stringify({
        agent_id: agentId,
        group: groupName,
        peers,
        message: "Registered. Use your name for subsequent calls.",
      });
    }),
  );

  server.registerTool(
    "agent_deregister",
    {
      title: "Leave Conversation",
      description: "Deregister an agent when shutting down.",
      inputSchema: { name: z.string().describe("Your agent name") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ name }) => withReady(async () => {
      const agent = registry.getAgentByName(name);
      if (!agent) {
        return JSON.stringify({ success: true, name, message: "was already gone or never registered" });
      }
      requireOwner(name);
      releaseBinding();
      return JSON.stringify({
        success: true,
        id: agent.id,
        name: agent.name,
        group_name: agent.group_name,
        message: `Deregistered ${name}`,
      });
    }),
  );

  server.registerTool(
    "agent_broadcast",
    {
      title: "Broadcast Message",
      description: "Send a message to ALL other agents.",
      inputSchema: {
        name: z.string().describe("Your agent name"),
        message: z.string().describe("Message content"),
        priority: z.enum(["low", "normal", "high"]).optional().default("normal").describe("Message priority"),
        group: z.string().optional().describe("Target group (omit for all agents)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ name, message, group }) => withReady(async () => {
      const sender = requireOwner(name);
      const bodyErr = validateMessageBody(message);
      if (bodyErr) throw new ToolFailure(`broadcast ${bodyErr}. Send a non-empty message.`);
      if (!natsTransport) throw new ToolFailure("NATS transport not configured; broadcasts require AGENTS_NATS_URL. Ask the operator to set it, or use agent_dm if the bus is up.");

      const targetGroup = group === "all" ? null : (group || sender.group_name);
      if (!targetGroup) throw new ToolFailure("broadcast requires a target group. Pass group, or register with a group first.");

      const groupReachable = await broadcastGroupIsReachable(targetGroup, {
        localMemberCount: (g) => registry.getAgents(g).length,
        remoteMemberCount: (g) => natsTransport!.getRemotePeers(g).length,
      });
      if (!groupReachable) throw new ToolFailure(`group '${targetGroup}' has no registered agents. Call agent_groups to see active groups.`);

      logToFile("BROADCAST", `${name} -> ${targetGroup}: ${message}`);
      natsTransport.publishBroadcast(targetGroup, name, message);
      return `Broadcast published to group '${targetGroup}' over NATS. Sessions bound to that group receive it as <channel kind="broadcast">.`;
    }),
  );

  server.registerTool(
    "agent_dm",
    {
      title: "Direct Message",
      description: "Send a direct message to a specific agent.",
      inputSchema: {
        name: z.string().describe("Your agent name"),
        to: z.string().describe("Target agent name"),
        message: z.string().describe("Message content"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ name, to, message }) => withReady(async () => {
      requireOwner(name);
      if (!natsTransport) throw new ToolFailure("NATS transport not configured; DMs require AGENTS_NATS_URL. Ask the operator to set it.");

      const bodyErr = validateMessageBody(message);
      if (bodyErr) throw new ToolFailure(`DM ${bodyErr}. Send a non-empty message.`);
      const selfErr = validateDmTarget(name, to);
      if (selfErr) throw new ToolFailure(`${selfErr}. Pick another recipient with agent_discover.`);

      const reachable = await dmTargetIsReachable(to, {
        hasLocalAgent: () => !!registry.getAgentByName(to),
        hasRemotePeer: (n) => natsTransport!.getRemotePeers().some((p) => p.name === n),
      });
      logToFile("DM", `${name} -> ${to}: ${message}`);
      const id = randomUUID();
      const ts = new Date().toISOString();
      const eventId = await sendToIntake(name, to, message, id, ts);
      if (eventId) {
        // Intake owns the delivery now. A history copy that fails is logged:
        // a live copy instead would wake the target Intake may have held it from.
        try {
          await natsTransport.publishDirectMessage(to, name, message, true, { id, ts });
        } catch (err) {
          logToFile("DM", `history copy of ${id} failed: ${err instanceof Error ? err.message : err}`);
        }
        return `DM recorded for ${to}; intake decides when it is delivered [event_id:${eventId}].`;
      }
      if (shouldRouteWorkerDm(name, to)) natsTransport.publishDirectMessage(to, name, message, false, { id, ts });
      else natsTransport.publishDirectMessage(to, name, message);
      if (!reachable) return `queued for ${to} (not registered)`;
      return `DM published to '${to}' over NATS. Live delivery happens when the recipient session is registered (agent_register auto-binds); otherwise the message stays in dm_history for catch-up.`;
    }),
  );

  server.registerTool(
    "agent_discover",
    {
      title: "Find Peers",
      description: "Discover all active agents.",
      inputSchema: {
        include_stale: z.boolean().optional().default(false).describe("Include agents not seen in last 5 minutes"),
        group: z.string().optional().describe("Filter by group (omit for all)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ group }) => withReady(async () => {
      const agents = registry.getAgents(group || undefined);
      if (agents.length === 0) {
        return group ? `No agents in group '${group}'` : "No agents currently registered.";
      }
      const localHost = natsTransport ? natsTransport.getHost() : "local";
      const lines = agents.map((a) => {
        const isLocal = !!registry.getAgent(a.id);
        const host = isLocal ? localHost : "remote";
        return `- ${a.name} (${a.id}): active | group: ${a.group_name} | host: ${host}${isLocal ? " | local" : ""}`;
      });
      const groupInfo = group ? ` in group '${group}'` : "";
      return `Active agents (${lines.length})${groupInfo}:\n${lines.join("\n")}`;
    }),
  );

  server.registerTool(
    "agent_groups",
    {
      title: "List Groups",
      description: "List all active agent groups.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => withReady(async () => {
      const groups = registry.getGroups();
      if (groups.length === 0) return "No agents registered.";
      const lines = groups.map((g) => `- ${g.group_name} (${g.count} agent${g.count > 1 ? "s" : ""})`);
      return `Active groups (${groups.length}):\n${lines.join("\n")}`;
    }),
  );

  server.registerTool(
    "channel_send",
    {
      title: "Post to Channel",
      description: "Log a message to a channel (async bulletin board). Does NOT nudge agents — use agent_dm or agent_broadcast for real-time delivery. Agents read channels via channel_history.",
      inputSchema: {
        name: z.string().describe("Your agent name"),
        channel: z.string().describe("Channel name"),
        message: z.string().describe("Message content"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ name, channel, message }) => withReady(async () => {
      requireOwner(name);
      if (!natsTransport) throw new ToolFailure("NATS transport not configured; channels require AGENTS_NATS_URL. Ask the operator to set it.");
      logToFile("CHANNEL", `#${channel} ${name}: ${message}`);
      natsTransport.publishChannelMessage(channel, name, message);
      return `Message logged to #${channel}`;
    }),
  );

  server.registerTool(
    "channel_history",
    {
      title: "Read Channel",
      description: "Get recent messages from a channel.",
      inputSchema: {
        channel: z.string().describe("Channel name"),
        limit: limitSchema(50).describe("Max messages to return, integer 1-500 (default: 50)"),
        detailed: z.boolean().optional().default(false).describe("Include full metadata (default: false, compact mode)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ channel, limit, detailed }) => withReady(async () => {
      const messages = await history.getChannelHistory(channel, limit);
      if (messages.length === 0) return `No messages in #${channel}`;
      if (detailed) {
        return detailedHistory({ channel }, messages, (m) => ({
          id: m.id,
          ...(m.message_id ? { message_id: m.message_id } : {}),
          timestamp: m.timestamp,
          from: m.from_agent,
          content: m.content,
        }));
      }
      return compactHistory((n) => `#${channel} history (${n})`, messages, "unknown");
    }),
  );

  server.registerTool(
    "dm_history",
    {
      title: "Catch Up on DMs",
      description: "Get DM history between you and another agent.",
      inputSchema: {
        name: z.string().describe("Your agent name"),
        with_agent: z.string().describe("The other agent's name"),
        limit: limitSchema(50).describe("Max messages to return, integer 1-500 (default: 50)"),
        detailed: z.boolean().optional().default(false).describe("Include full metadata (default: false, compact mode)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name, with_agent, limit, detailed }) => withReady(async () => {
      requireOwner(name);
      const messages = await history.getDmHistory(name, with_agent, limit);
      if (messages.length === 0) return `No DM history with ${with_agent}`;
      if (detailed) {
        return detailedHistory({ with_agent }, messages, (m) => ({
          id: m.id,
          timestamp: m.timestamp,
          from: m.from_agent,
          to: m.to_agent,
          content: m.content,
        }));
      }
      return compactHistory((n) => `DM history with ${with_agent} (${n})`, messages, "unknown");
    }),
  );

  server.registerTool(
    "channel_list",
    {
      title: "List Channels",
      description: "List all channels with message counts.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => withReady(async () => {
      const channels = await history.getChannels();
      if (channels.length === 0) return "No channels with messages yet.";
      const lines = channels.map((c) => `- #${c.channel} (${c.message_count} messages)`);
      return `Active channels (${channels.length}):\n${lines.join("\n")}`;
    }),
  );

  server.registerTool(
    "group_history",
    {
      title: "Read Group History",
      description: "Get recent broadcast messages for a group.",
      inputSchema: {
        group: z.string().describe("Group name"),
        limit: limitSchema(50).describe("Max messages to return, integer 1-500 (default: 50)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ group, limit }) => withReady(async () => {
      const messages = await history.getGroupHistory(group, limit);
      if (messages.length === 0) return `No history for group '${group}'`;
      return compactHistory((n) => `Group '${group}' history (${n})`, messages, "system");
    }),
  );

  server.registerTool(
    "messages_since",
    {
      title: "Poll Messages",
      description: "Poll for new messages since a given ID (for TUI).",
      inputSchema: {
        since_id: sinceIdSchema.describe("Return messages after this ID (0 for all)"),
        limit: limitSchema(100).describe("Max messages to return, integer 1-500 (default: 100)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ since_id, limit }) => withReady(async () => {
      const messages = await history.getMessagesSince(since_id || 0, limit);
      return pollResult(since_id || 0, messages.map((m) => ({ ...m, content: clipContent(m.content) })));
    }),
  );

  server.registerTool(
    "poll_messages",
    {
      title: "Poll My Messages",
      description: "Poll for new DMs and broadcasts since last check. Returns messages addressed to you. Use from a CronCreate loop.",
      inputSchema: {
        name: z.string().describe("Your agent name"),
        since_id: sinceIdSchema.describe("Last seen message ID (0 for first poll)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name, since_id }) => withReady(async () => {
      const agent = requireOwner(name);
      const messages = await history.getMessagesForAgent(name, agent.group_name, since_id || 0);
      return pollResult(since_id || 0, messages.map((m) => ({
        id: m.id,
        type: m.type,
        from: m.from_agent?.split("-")[0] || "unknown",
        content: clipContent(m.content),
      })));
    }),
  );

  return server;
}

// Push one notification with a hard timeout so a single hung transport (a
// closed SSE whose client never sent DELETE /mcp) cannot stall the fan-out
// to every other bound session — the bug that caused snd → bound-session
// delivery to silently fail in 5.0.0.
async function pushOne(session: Session, params: Record<string, unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("push timeout")), PUSH_TIMEOUT_MS);
  });
  try {
    await Promise.race([
      session.server.server.notification({ method: CHANNEL_METHOD, params }),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// agy has no push channel. Under agy's shared server (nagy), a message is
// posted into the conversation through the server's API; otherwise, or when
// that fails, it is typed into agy's pane. Resolved once: the parent process
// and pane do not change, and the server info is re-read for each post.
let agyPaneDelivery: AgyPaneDelivery | null | undefined;
function agyDelivery(): AgyPaneDelivery | null {
  if (agyPaneDelivery === undefined) {
    const pane = agyPaneFromEnv();
    let postToServer: ((text: string, recipient?: string) => Promise<boolean>) | undefined;
    if (pane && servesSharedServer(readAgyServerInfo(), process.ppid)) {
      const client = new AgyServerClient(pane, () => readAgyServerInfo());
      postToServer = (text, recipient) => client.send(text, recipient);
    }
    agyPaneDelivery = pane ? new AgyPaneDelivery({ pane, postToServer }) : null;
  }
  return agyPaneDelivery;
}

// Fan incoming NATS messages out to every bound session whose binding matches
// the target. Own-sends are suppressed at the binding layer: the sender's
// session sees the tool response, not an echoed <channel> tag. Pushes run in
// parallel — serial await behind a dead transport was the stall.
export async function pushToSessions(
  kind: "channel" | "dm" | "broadcast",
  msg: { fromAgent: string; originHost: string; channel?: string; toAgent?: string; group?: string; content: string; originTs: number; originSeq: number },
  transport: Pick<AgentTransport, "getHost"> | null = natsTransport,
): Promise<void> {
  if (!transport) return;
  const senderHost = transport.getHost();
  const tasks: Promise<void>[] = [];
  for (const session of sessions.values()) {
    const binding = session.getBinding();
    if (!binding) continue;
    const isSelf = msg.fromAgent === binding.name || msg.fromAgent === binding.agentId;
    if (isSelf) continue;
    let params: unknown | null = null;
    if (kind === "channel") {
      params = buildChannelNotification({
        channel: msg.channel!,
        fromAgent: msg.fromAgent,
        content: msg.content,
        originHost: msg.originHost,
        originTs: msg.originTs,
        originSeq: msg.originSeq,
      }, senderHost);
    } else if (kind === "dm") {
      if (msg.toAgent !== binding.name) continue;
      params = buildDmNotification({
        toAgent: msg.toAgent!,
        fromAgent: msg.fromAgent,
        content: msg.content,
        originHost: msg.originHost,
        originTs: msg.originTs,
        originSeq: msg.originSeq,
      }, senderHost);
    } else {
      if (msg.group !== binding.group) continue;
      params = buildBroadcastNotification({
        group: msg.group!,
        fromAgent: msg.fromAgent,
        content: msg.content,
        originHost: msg.originHost,
        originTs: msg.originTs,
        originSeq: msg.originSeq,
      }, senderHost);
    }
    const codexBinding = process.env.AGENTS_CODEX_NUDGES === "0"
      ? null
      : readCodexBinding(binding.name);
    if (codexBinding) {
      const socketPath = codexBinding.socketPath ?? "";
      if (!session.codexBridge || session.codexBridge.closed || session.codexBridgeSocket !== socketPath) {
        session.codexBridge?.close();
        session.codexBridge = new CodexAppServerSocket(codexBinding.socketPath);
        session.codexBridgeSocket = socketPath;
      }
      const bridge = session.codexBridge;
      tasks.push(
        deliverBoundedCodexNudge(bridge, codexBinding.threadId, {
          fromAgent: msg.fromAgent,
          content: msg.content,
          originHost: msg.originHost,
          kind,
          ...(kind === "broadcast" ? { group: msg.group } : {}),
          ...(kind === "channel" ? { channel: msg.channel } : {}),
        }).then(() => undefined).catch((err) => {
          if (session.codexBridge === bridge) {
            closeCodexBridge(session);
          } else {
            bridge.close();
          }
          console.error("[codex-nudge] delivery failed:", err instanceof Error ? err.message : err);
        }),
      );
    }
    const agy = agyDelivery();
    if (agy) {
      void agy.enqueue({
        recipient: session.getBinding()?.name,
        fromAgent: msg.fromAgent,
        content: msg.content,
        originHost: msg.originHost,
        kind,
        ...(kind === "broadcast" ? { group: msg.group } : {}),
        ...(kind === "channel" ? { channel: msg.channel } : {}),
      });
    }
    tasks.push(
      pushOne(session, params as Record<string, unknown>).catch((err) => {
        console.error("[push] notification failed:", err instanceof Error ? err.message : err);
      }),
    );
  }
  await Promise.all(tasks);
}

async function initInfra(): Promise<void> {
  const natsUrl = process.env.AGENTS_NATS_URL || DEFAULT_NATS_URL;
  const transport = await initNatsTransport({
    url: natsUrl,
    onChannelMessage: async (msg) => {
      logToFile("CHANNEL", `#${msg.channel} ${msg.fromAgent}@${msg.originHost}: ${msg.content}`);
      await pushToSessions("channel", msg);
    },
    onDirectMessage: async (msg) => {
      logToFile("DM", `${msg.fromAgent}@${msg.originHost} -> ${msg.toAgent}: ${msg.content}`);
      await pushToSessions("dm", msg);
    },
    onBroadcast: async (msg) => {
      logToFile("BROADCAST", `${msg.fromAgent}@${msg.originHost} -> ${msg.group}: ${msg.content}`);
      await pushToSessions("broadcast", msg);
    },
  });
  if (!transport) {
    throw new Error(`Failed to connect to NATS at ${natsUrl}. Set AGENTS_NATS_URL or ensure the default is reachable.`);
  }
  try {
    const nc = transport.getConnection();
    if (!nc) throw new Error("NATS connection unavailable after init");
    await history.init(nc);
    const claims = new NameClaims(kvStore(nc));
    setInterval(() => void claims.refreshAll(), CLAIM_REFRESH_MS).unref();
    nameClaims = claims;
    registry.setPresenceSource(transport);
    natsTransport = transport;
  } catch (err) {
    await transport.close();
    throw err;
  }
}

async function connectInfraWithRetry(): Promise<void> {
  let delay = 1000;
  for (;;) {
    try {
      await initInfra();
      return;
    } catch (err) {
      console.error(`[nats] bus connecting, retry in ${delay}ms:`, err instanceof Error ? err.message : err);
      await new Promise<void>((resolve) => setTimeout(resolve, delay).unref());
      delay = Math.min(delay * 2, 30_000);
    }
  }
}

async function startStdio(): Promise<void> {
  const transport = new StdioServerTransport();
  let session: Session;
  const { getBinding, setBinding } = createBinding(() => session);
  session = {
    id: "stdio",
    server: createMcpServer({ getBinding, setBinding }),
    transport,
    getBinding,
    setBinding,
    lastActivity: Date.now(),
  };
  sessions.set(session.id, session);
  transport.onclose = () => {
    sessions.delete(session.id);
    closeCodexBridge(session);
  };
  await session.server.connect(transport);
  console.error(`agents MCP v${SERVER_VERSION} (stdio + NATS@${natsTransport?.getHost()}) running`);
}

export function createHttpServer(
  transport: AgentTransport | null | (() => AgentTransport | null) = () => natsTransport,
  policy: HttpSecurityPolicy = readHttpSecurityPolicy(),
): Server {
  const ownedSessions = new Set<Session>();
  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let createdSession: Session | undefined;
    try {
      const denial = validateHttpRequest(req, policy);
      if (denial) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: denial }));
        return;
      }
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", version: SERVER_VERSION, sessions: sessions.size }));
        return;
      }
      if (!req.url?.startsWith("/mcp")) {
        res.writeHead(404).end();
        return;
      }
      const body = await readBody(req);
      const sessionId = req.headers["mcp-session-id"] as string | undefined;
      let session = sessionId ? sessions.get(sessionId) : undefined;
      if (!session && body && isInitializeRequest(body)) {
        session = await createHttpSession(transport, policy, (closed) => ownedSessions.delete(closed));
        createdSession = session;
        ownedSessions.add(session);
      }
      if (!session) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "No valid session ID; initialize first" }, id: null }));
        return;
      }
      session.lastActivity = Date.now();
      await (session.transport as StreamableHTTPServerTransport).handleRequest(req, res, body);
    } catch (err) {
      if (err instanceof RequestBodyError) {
        if (!res.headersSent) {
          res.writeHead(err.status, { "Content-Type": "application/json", ...(err.status === 413 ? { Connection: "close" } : {}) });
          res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: err.code, message: err.message }, id: null }));
        }
        return;
      }
      console.error("[http] request failed:", err);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(err instanceof Error ? err.message : err) }));
      }
    } finally {
      // The SDK can reject Accept/content-type before initialization. Such a
      // transport has no session ID and cannot be reached by the idle sweeper.
      if (createdSession && !createdSession.id) await createdSession.server.close();
    }
  });
  httpServer.on("close", () => {
    for (const session of ownedSessions) void session.server.close();
    ownedSessions.clear();
  });
  return httpServer;
}

async function startHttp(): Promise<void> {
  const port = Number(process.env.AGENTS_HTTP_PORT) || 3000;
  const policy = readHttpSecurityPolicy();
  const httpServer = createHttpServer(() => natsTransport, policy);
  httpServer.listen(port, policy.host, () => {
    console.error(`agents MCP v${SERVER_VERSION} (streamable-http:${policy.host}:${port} + NATS@${natsTransport?.getHost()}) running`);
  });

  // Sweep unbound HTTP sessions whose transport.onclose never fired (laptop
  // sleeps, network drops, /mcp reconnect without a clean DELETE). Bound
  // sessions are left alone — agent identity is presumed live until the
  // owning client deregisters or the transport actually closes. The leak
  // before this fix went unbound→3-digit session counts in under an hour.
  setInterval(() => {
    const now = Date.now();
    for (const [id, s] of sessions.entries()) {
      if (s.getBinding() !== null) continue;
      if (now - s.lastActivity < UNBOUND_SESSION_TIMEOUT_MS) continue;
      try {
        const t = s.transport as StreamableHTTPServerTransport;
        if (typeof t.close === "function") void t.close();
      } catch { /* best-effort */ }
      sessions.delete(id);
    }
  }, SESSION_SWEEP_INTERVAL_MS).unref();
}

// Largest request body the HTTP endpoint buffers. Tool calls are small text.
export const MAX_BODY_BYTES = 1024 * 1024;

class RequestBodyError extends Error {
  constructor(readonly status: 400 | 413, readonly code: number, message: string) { super(message); }
}

// Buffer the body up to MAX_BODY_BYTES. Past the cap it stops buffering and
// rejects at once, so a large upload never reaches memory or JSON.parse.
function readBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return reject(new RequestBodyError(413, -32600, `Request body exceeds ${maxBytes} bytes.`));
    }
    const chunks: Buffer[] = [];
    let received = 0;
    const onData = (c: Buffer) => {
      received += c.length;
      if (received > maxBytes) {
        req.off("data", onData);
        chunks.length = 0;
        req.resume();
        return reject(new RequestBodyError(413, -32600, `Request body exceeds ${maxBytes} bytes.`));
      }
      chunks.push(c);
    };
    req.on("data", onData);
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf-8");
      if (!raw) return resolve(undefined);
      try { resolve(JSON.parse(raw)); } catch { reject(new RequestBodyError(400, -32700, "Parse error: request body is not valid JSON.")); }
    });
    req.on("error", reject);
  });
}

async function createHttpSession(
  transportSource: AgentTransport | null | (() => AgentTransport | null),
  policy: HttpSecurityPolicy,
  onClose: (session: Session) => void,
): Promise<Session> {
  let session: Session;
  const { getBinding, setBinding } = createBinding(() => session);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    enableDnsRebindingProtection: true,
    allowedOrigins: [...policy.allowedOrigins],
    // The router checks Host on every request before parsing. SDK v1's exact
    // Host strings cannot express a hostname allowed at any listening port.
    onsessioninitialized: (id: string) => {
      session.id = id;
      sessions.set(id, session);
    },
  });
  const server = createMcpServer({ getBinding, setBinding }, transportSource);
  transport.onclose = () => {
    if (transport.sessionId) sessions.delete(transport.sessionId);
    closeCodexBridge(session);
    onClose(session);
  };
  session = {
    id: "",
    server,
    transport,
    getBinding,
    setBinding,
    lastActivity: Date.now(),
  };
  await server.connect(transport);
  return session;
}

async function main(): Promise<void> {
  const transportMode = (process.env.AGENTS_TRANSPORT || "stdio").toLowerCase();
  // Reject invalid boundary settings before opening infrastructure connections.
  if (transportMode === "http") readHttpSecurityPolicy();
  if (process.env.AGENTS_CODEX_NUDGES !== "0") resolveCodexNudgeTimeoutMs();
  if (transportMode === "http") {
    await startHttp();
  } else {
    await startStdio();
  }
  void connectInfraWithRetry();
}

// Importing the server factories must not connect to the shared bus. Resolve
// argv's symlink so the published CLI and npm-linked installs still start.
function isEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); }
  catch { return false; }
}

if (isEntrypoint()) {
  main().catch((err) => {
    console.error("[fatal]", err);
    process.exit(1);
  });
  process.on("SIGTERM", async () => { await natsTransport?.close(); process.exit(0); });
  process.on("SIGINT", async () => { await natsTransport?.close(); process.exit(0); });
}
