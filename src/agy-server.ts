import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// agy 1.6 runs a shared local server (`agy server start`) that terminals attach
// to with `agy --server`. Its local Connect API takes a user message into a
// conversation, as Codex's app-server takes turn/start, so a bus message shows
// up in every attached terminal without typing into a pane. The API is agy's
// own and unpublished: every failure here returns false and the caller falls
// back to typing.

export interface AgyServerInfo {
  pid: number;
  port: number;
  csrfToken: string;
}

export type HttpPost = (
  url: string,
  headers: Record<string, string>,
  body: string,
) => Promise<{ status: number; text: string }>;

const SERVICE = "/exa.language_server_pb.LanguageServerService/";

export function agyServerInfoPath(home = homedir()): string {
  return join(home, ".gemini", "antigravity-cli", "daemon", "cli-server.json");
}

export function readAgyServerInfo(
  path = agyServerInfoPath(),
  read: (p: string) => string = (p) => readFileSync(p, "utf8"),
): AgyServerInfo | null {
  try {
    const raw = JSON.parse(read(path)) as Partial<AgyServerInfo>;
    if (typeof raw.pid !== "number" || typeof raw.port !== "number" || typeof raw.csrfToken !== "string") return null;
    return { pid: raw.pid, port: raw.port, csrfToken: raw.csrfToken };
  } catch {
    return null;
  }
}

// This bus process serves an agy conversation on the shared server when the
// server itself started it, or when its parent is a terminal attached with
// --server.
export function servesSharedServer(
  info: AgyServerInfo | null,
  ppid: number,
  readCmdline: (pid: number) => string[] = (pid) => readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"),
): boolean {
  if (!info) return false;
  if (ppid === info.pid) return true;
  try {
    return readCmdline(ppid).includes("--server");
  } catch {
    return false;
  }
}

const defaultPost: HttpPost = async (url, headers, body) => {
  const response = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(5000) });
  return { status: response.status, text: await response.text() };
};

// agy keeps ~/.gemini/antigravity-cli/presence/<conversation>.lock and the
// process running a conversation holds a flock on it: on the shared server,
// the server itself. Returns the conversations that pid holds, so a post can
// never reach a conversation another agy process runs.
export function conversationsHeldBy(
  pid: number,
  presenceDir = join(homedir(), ".gemini", "antigravity-cli", "presence"),
  readLocks: () => string = () => readFileSync("/proc/locks", "utf8"),
  list: (dir: string) => string[] = (dir) => readdirSync(dir),
  inodeOf: (path: string) => number = (path) => statSync(path).ino,
): Set<string> {
  const held = new Set<string>();
  for (const line of readLocks().split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields[1] !== "FLOCK" || Number(fields[4]) !== pid) continue;
    const inode = Number(fields[5]?.split(":")[2]);
    if (Number.isFinite(inode)) held.add(String(inode));
  }
  const ids = new Set<string>();
  for (const name of list(presenceDir)) {
    if (!name.endsWith(".lock")) continue;
    try {
      if (held.has(String(inodeOf(join(presenceDir, name))))) ids.add(name.slice(0, -".lock".length));
    } catch {
      // The lock file went away between listing and stat.
    }
  }
  return ids;
}

const BUS_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

// A PostToolUse hook in Gemini's config writes this file when the agent calls
// agent_register, naming the conversation that registered: the exact target.
export function boundConversation(
  name: string | undefined,
  dir = join(homedir(), ".local", "state", "agy-bindings"),
  read: (p: string) => string = (p) => readFileSync(p, "utf8"),
): string | null {
  if (!name || !BUS_NAME.test(name)) return null;
  try {
    const id = (JSON.parse(read(join(dir, `${name}.json`))) as { conversation_id?: unknown }).conversation_id;
    return typeof id === "string" && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

interface TrajectorySummary {
  lastModifiedTime?: string;
  [key: string]: unknown;
}

// Of the conversations this server runs, the one touched last.
export function latestCascadeId(
  summaries: Record<string, TrajectorySummary> | undefined,
  allowed: Set<string>,
): string | null {
  let best: { id: string; at: number } | null = null;
  for (const [id, summary] of Object.entries(summaries ?? {})) {
    if (!allowed.has(id)) continue;
    const at = Date.parse(String(summary?.lastModifiedTime ?? ""));
    const when = Number.isNaN(at) ? 0 : at;
    if (!best || when > best.at) best = { id, at: when };
  }
  return best?.id ?? null;
}

export class AgyServerClient {
  constructor(
    private readonly info: () => AgyServerInfo | null,
    private readonly post: HttpPost = defaultPost,
    private readonly heldBy: (pid: number) => Set<string> = (pid) => conversationsHeldBy(pid),
    private readonly boundTo: (name: string | undefined) => string | null = (name) => boundConversation(name),
  ) {}

  private async call(method: string, body: unknown): Promise<unknown> {
    const info = this.info();
    if (!info) throw new Error("no agy shared server");
    const response = await this.post(
      `http://127.0.0.1:${info.port}${SERVICE}${method}`,
      {
        "content-type": "application/json",
        "connect-protocol-version": "1",
        "x-antigravity-csrf-token": info.csrfToken,
      },
      JSON.stringify(body),
    );
    if (response.status !== 200) throw new Error(`${method} returned HTTP ${response.status}`);
    return response.text ? JSON.parse(response.text) : {};
  }

  // Posts text as a user message into the recipient's conversation: the one its
  // agent_register bound, else the one this server touched last. Only
  // conversations this server runs qualify. False when the server, the
  // conversation or the call is missing, so the caller can type instead.
  async send(text: string, recipient?: string): Promise<boolean> {
    try {
      const info = this.info();
      if (!info) return false;
      const held = this.heldBy(info.pid);
      const bound = this.boundTo(recipient);
      let cascadeId = bound && held.has(bound) ? bound : null;
      if (!cascadeId) {
        const all = (await this.call("GetAllCascadeTrajectories", {})) as {
          trajectorySummaries?: Record<string, TrajectorySummary>;
        };
        cascadeId = latestCascadeId(all.trajectorySummaries, held);
      }
      if (!cascadeId) return false;
      await this.call("SendUserCascadeMessage", { cascadeId, items: [{ text }] });
      return true;
    } catch (error) {
      console.error("[agy-server] post failed, typing instead:", error instanceof Error ? error.message : error);
      return false;
    }
  }
}
