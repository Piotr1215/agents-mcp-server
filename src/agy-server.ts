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
  fileId: (path: string) => { dev: number; ino: number } = (path) => statSync(path),
): Set<string> {
  // /proc/locks names a file as MAJ:MIN:INODE, major and minor in hex.
  const held = new Set<string>();
  for (const line of readLocks().split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields[1] !== "FLOCK" || Number(fields[4]) !== pid) continue;
    const [major, minor, inode] = (fields[5] ?? "").split(":");
    if (inode === undefined) continue;
    held.add(`${makedev(parseInt(major, 16), parseInt(minor, 16))}:${inode}`);
  }
  const ids = new Set<string>();
  for (const name of list(presenceDir)) {
    if (!name.endsWith(".lock")) continue;
    try {
      const id = fileId(join(presenceDir, name));
      if (held.has(`${id.dev}:${id.ino}`)) ids.add(name.slice(0, -".lock".length));
    } catch {
      // The lock file went away between listing and stat.
    }
  }
  return ids;
}

// Linux's dev_t encoding, as stat() reports st_dev.
function makedev(major: number, minor: number): number {
  return (minor & 0xff) + (major & 0xfff) * 0x100 + (minor & ~0xff) * 0x1000;
}

const BUS_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

export interface AgyBinding {
  conversationId: string;
  pane: string;
}

// A PostToolUse hook in Gemini's config writes this file when the agent calls
// agent_register, naming the conversation and pane that registered.
export function boundConversation(
  name: string | undefined,
  dir = join(homedir(), ".local", "state", "agy-bindings"),
  read: (p: string) => string = (p) => readFileSync(p, "utf8"),
): AgyBinding | null {
  if (!name || !BUS_NAME.test(name)) return null;
  try {
    const raw = JSON.parse(read(join(dir, `${name}.json`))) as { conversation_id?: unknown; pane?: unknown };
    if (typeof raw.conversation_id !== "string" || raw.conversation_id.length === 0) return null;
    return { conversationId: raw.conversation_id, pane: typeof raw.pane === "string" ? raw.pane : "" };
  } catch {
    return null;
  }
}

export class AgyServerClient {
  constructor(
    private readonly pane: string,
    private readonly info: () => AgyServerInfo | null,
    private readonly post: HttpPost = defaultPost,
    private readonly heldBy: (pid: number) => Set<string> = (pid) => conversationsHeldBy(pid),
    private readonly boundTo: (name: string | undefined) => AgyBinding | null = (name) => boundConversation(name),
  ) {}

  // Posts text as a user message into the recipient's conversation: the one its
  // agent_register bound from this pane, or, with no usable binding, the only
  // conversation the server runs. Only conversations whose presence lock this
  // server holds qualify, and one read of the server info serves both the
  // check and the post. False when that does not settle one conversation or
  // the server refuses the post: nothing went in, so the caller types it. A
  // post whose outcome is unknown counts as sent, since typing could double it.
  async send(text: string, recipient?: string): Promise<boolean> {
    let cascadeId: string | null = null;
    let info: AgyServerInfo | null = null;
    try {
      info = this.info();
      if (!info) return false;
      const held = this.heldBy(info.pid);
      const bound = this.boundTo(recipient);
      if (bound && bound.pane === this.pane && held.has(bound.conversationId)) cascadeId = bound.conversationId;
      else if (held.size === 1) cascadeId = [...held][0];
    } catch (error) {
      console.error("[agy-server] no target, typing instead:", error instanceof Error ? error.message : error);
      return false;
    }
    if (!cascadeId) return false;
    let status: number;
    try {
      ({ status } = await this.post(
        `http://127.0.0.1:${info.port}${SERVICE}SendUserCascadeMessage`,
        {
          "content-type": "application/json",
          "connect-protocol-version": "1",
          "x-antigravity-csrf-token": info.csrfToken,
        },
        JSON.stringify({ cascadeId, items: [{ text }] }),
      ));
    } catch (error) {
      console.error(
        `[agy-server] post to ${cascadeId} has an unknown outcome; not typing it again:`,
        error instanceof Error ? error.message : error,
      );
      return true;
    }
    if (status === 200) return true;
    console.error(`[agy-server] post to ${cascadeId} refused with HTTP ${status}; typing instead`);
    return false;
  }
}
