// Live delivery for Antigravity CLI (agy) sessions.
//
// Claude Code takes bus messages as <channel> notifications and Codex takes
// them through its app-server, but agy has no client-side push: it ignores
// unknown MCP notifications and exposes no API to start a turn. The bus server
// agy spawns is its direct child and inherits the agy pane's TMUX_PANE, so it
// types each message into that pane. agy queues typed input while a turn runs,
// so the only condition is an empty composer: never type over Piotr's input.
import { execFile } from "node:child_process";
import { readlinkSync } from "node:fs";
import { basename } from "node:path";

export type TmuxRunner = (args: string[]) => Promise<string>;

export interface AgyNudge {
  fromAgent: string;
  content: string;
  originHost: string;
  kind?: "dm" | "broadcast" | "channel";
  group?: string;
  channel?: string;
  // The registered name of the bus session it is for.
  recipient?: string;
}

export interface AgyDeliveryOptions {
  pane: string;
  tmux?: TmuxRunner;
  pollMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  // Tried first for each message: posts it through agy's shared server. False
  // means it did not go out, and the message is typed into the pane instead.
  postToServer?: (text: string, recipient?: string) => Promise<boolean>;
}

// Same tags as the Codex nudge, on one line: a newline would submit early.
export function formatAgyNudge(message: AgyNudge): string {
  let tag = "<dm>";
  if (message.kind === "broadcast") tag = `<bcast group="${message.group ?? "default"}">`;
  if (message.kind === "channel") tag = `<channel name="${message.channel ?? "default"}">`;
  return `${tag} [${message.fromAgent}@${message.originHost}] ${message.content}`
    .replace(/\s*[\r\n]+\s*/g, " ")
    .trim();
}

// A divider may carry agy's usage indicator, as in "──── ctx 42% ──".
const RULE = /^─{10,}(?:\s.*)?$/;
// agy draws its placeholder hint in grey (SGR 90) and typed input in the
// default colour, so a grey run is not input.
const GREY_RUN = /\x1b\[90m[^\x1b]*/g;
const SGR = /\x1b\[[0-9;]*m/g;

// The agy prompt box is a bare ">" between two horizontal rules. Anything after
// the ">" is someone's unsent input. Takes `capture-pane -p -e` output; plain
// text works too.
// agy greys the dividers while a turn runs, so they are matched with colour
// stripped; only the prompt line drops its grey placeholder text.
export function agyComposerEmpty(capture: string): boolean {
  const lines = capture
    .split("\n")
    .map((raw) => ({ raw, plain: raw.replace(SGR, "").trim() }))
    .filter((line) => line.plain.length > 0);
  for (let i = lines.length - 3; i >= 0; i--) {
    if (RULE.test(lines[i].plain) && RULE.test(lines[i + 2].plain)) {
      return lines[i + 1].raw.replace(GREY_RUN, "").replace(SGR, "").trim() === ">";
    }
  }
  return false;
}

// The pane belongs to agy only when this server is agy's direct child.
export function agyPaneFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  ppid: number = process.ppid,
  readExe: (pid: number) => string = (pid) => readlinkSync(`/proc/${pid}/exe`),
): string | null {
  if (env.AGENTS_AGY_NUDGES === "0") return null;
  const pane = env.TMUX_PANE;
  if (!pane) return null;
  try {
    return basename(readExe(ppid)) === "agy" ? pane : null;
  } catch {
    return null;
  }
}

const defaultTmux: TmuxRunner = (args) =>
  new Promise((resolve, reject) => {
    execFile("tmux", args, { timeout: 5000 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });

export class AgyPaneDelivery {
  private readonly queue: Array<{ text: string; recipient?: string }> = [];
  private draining: Promise<void> | null = null;
  private readonly tmux: TmuxRunner;
  private readonly pollMs: number;
  private readonly maxWaitMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly options: AgyDeliveryOptions) {
    this.tmux = options.tmux ?? defaultTmux;
    this.pollMs = options.pollMs ?? 2000;
    this.maxWaitMs = options.maxWaitMs ?? 10 * 60 * 1000;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
  }

  // The tmux border shows [AGENT: name@group] from these pane options, which
  // Claude's register hook sets; agy runs no such hook.
  async label(name: string, group: string): Promise<void> {
    try {
      await this.tmux(["set-option", "-p", "-t", this.options.pane, "@agent_name", name]);
      await this.tmux(["set-option", "-p", "-t", this.options.pane, "@agent_group", group]);
    } catch (error) {
      console.error("[agy-nudge] pane label failed:", error instanceof Error ? error.message : error);
    }
  }

  // Messages go out one at a time, in arrival order. The returned promise
  // settles when the queue drains; the bus fan-out does not wait on it.
  enqueue(message: AgyNudge): Promise<void> {
    this.queue.push({ text: formatAgyNudge(message), recipient: message.recipient });
    this.draining ??= this.drain().finally(() => {
      this.draining = null;
    });
    return this.draining;
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const { text, recipient } = this.queue[0];
      try {
        if (this.options.postToServer && (await this.options.postToServer(text, recipient))) {
          this.queue.shift();
          continue;
        }
        if (!(await this.typeWhenEmpty(text))) {
          console.error(`[agy-nudge] composer in ${this.options.pane} stayed busy; dropped: ${text.slice(0, 80)}`);
        }
      } catch (error) {
        console.error("[agy-nudge] delivery failed:", error instanceof Error ? error.message : error);
      }
      this.queue.shift();
    }
  }

  private async typeWhenEmpty(text: string): Promise<boolean> {
    const pane = this.options.pane;
    const deadline = this.now() + this.maxWaitMs;
    while (this.now() <= deadline) {
      if (agyComposerEmpty(await this.tmux(["capture-pane", "-p", "-e", "-t", pane]))) {
        await this.tmux(["send-keys", "-t", pane, "-l", text]);
        await this.sleep(300);
        await this.tmux(["send-keys", "-t", pane, "Enter"]);
        return true;
      }
      await this.sleep(this.pollMs);
    }
    return false;
  }
}
