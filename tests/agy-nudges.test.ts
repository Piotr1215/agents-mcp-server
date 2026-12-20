import { describe, expect, it } from "vitest";
import {
  AgyPaneDelivery,
  agyComposerEmpty,
  agyPaneFromEnv,
  formatAgyNudge,
  type TmuxRunner,
} from "../src/agy-nudges.js";

const RULE = "─".repeat(60);
const screen = (composer: string, footer: string) =>
  ["  Still no reply from klod.", RULE, composer, RULE, footer, ""].join("\n");
const IDLE = screen(">", "? for shortcuts                       auto · Gemini Helium · xhigh");
const BUSY = screen(">", "esc to cancel                         auto · Gemini Helium · xhigh");
const TYPING = screen("> which claude", "? for shortcuts                auto · Gemini Helium · xhigh");

const message = { fromAgent: "klod", content: "Neon works", originHost: "serval" };

// A fake tmux that serves captures in order (the last one repeats) and records sends.
function fakeTmux(captures: string[]): { tmux: TmuxRunner; sent: string[][] } {
  const sent: string[][] = [];
  let i = 0;
  const tmux: TmuxRunner = async (args) => {
    if (args[0] === "capture-pane") return captures[Math.min(i++, captures.length - 1)];
    sent.push(args);
    return "";
  };
  return { tmux, sent };
}

function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => { t += ms; } };
}

describe("formatAgyNudge", () => {
  it("tags a DM like the Codex nudge", () => {
    expect(formatAgyNudge(message)).toBe("<dm> [klod@serval] Neon works");
  });

  it("tags a broadcast with its group and keeps it on one line", () => {
    expect(formatAgyNudge({ ...message, kind: "broadcast", group: "default", content: "line one\n\nline two\r\n" }))
      .toBe('<bcast group="default"> [klod@serval] line one line two');
  });
});

describe("agyComposerEmpty", () => {
  it("is true for an empty prompt box, idle or busy, since agy queues input", () => {
    expect(agyComposerEmpty(IDLE)).toBe(true);
    expect(agyComposerEmpty(BUSY)).toBe(true);
  });

  it("is false while someone has unsent text in the prompt box", () => {
    expect(agyComposerEmpty(TYPING)).toBe(false);
  });

  it("is false when no prompt box is on screen", () => {
    expect(agyComposerEmpty("Welcome to Antigravity CLI!\nChoose your color scheme:")).toBe(false);
  });

  it("treats agy's grey placeholder hint as an empty prompt box", () => {
    const styled = screen("\x1b[94m>\x1b[39m \x1b[90mAuto mode: edits & safe commands auto-approved\x1b[39m", "? for shortcuts");
    expect(agyComposerEmpty(styled)).toBe(true);
  });

  it("treats default-colour text after the prompt as unsent input", () => {
    expect(agyComposerEmpty(screen("\x1b[94m>\x1b[39m hello probe", "? for shortcuts"))).toBe(false);
  });

  it("finds the prompt box when its lower divider carries the context indicator", () => {
    const lines = ["● Done", RULE, ">", `${"─".repeat(40)} ctx 93% ──`, "Gemini 4 Neon (High) 93%"];
    expect(agyComposerEmpty(lines.join("\n"))).toBe(true);
    lines[2] = "> half typed";
    expect(agyComposerEmpty(lines.join("\n"))).toBe(false);
  });

  it("finds the prompt box when a running turn greys its dividers", () => {
    const rule = "\x1b[90m" + "─".repeat(60);
    const busy = [
      "\x1b[90m▸ you are restarted (alt+m to send immediately)\x1b[39m",
      rule,
      "\x1b[94m>\x1b[39m",
      "\x1b[90m" + "─".repeat(50) + " ctx 24% ──",
      "Gemini 4 Neon (High) 24%",
    ].join("\n");
    expect(agyComposerEmpty(busy)).toBe(true);
    expect(agyComposerEmpty(busy.replace("\x1b[94m>\x1b[39m", "\x1b[94m>\x1b[39m half typed"))).toBe(false);
  });

  it("reads the last prompt box when a status line sits below it", () => {
    expect(agyComposerEmpty(`${IDLE}\nctx 42% · quota 80%`)).toBe(true);
  });
});

describe("agyPaneFromEnv", () => {
  const env = { TMUX_PANE: "%46" };

  it("returns the pane when the parent process is agy", () => {
    expect(agyPaneFromEnv(env, 10, () => "/home/decoder/.local/bin/agy")).toBe("%46");
  });

  it("returns null under Claude, without a pane, or when switched off", () => {
    expect(agyPaneFromEnv(env, 10, () => "/home/decoder/.local/share/claude/versions/2.1.353")).toBeNull();
    expect(agyPaneFromEnv({}, 10, () => "/home/decoder/.local/bin/agy")).toBeNull();
    expect(agyPaneFromEnv({ ...env, AGENTS_AGY_NUDGES: "0" }, 10, () => "/usr/bin/agy")).toBeNull();
    expect(agyPaneFromEnv(env, 10, () => { throw new Error("ENOENT"); })).toBeNull();
  });
});

describe("AgyPaneDelivery", () => {
  it("waits for the prompt box to empty, then types the message and presses Enter", async () => {
    const { tmux, sent } = fakeTmux([TYPING, TYPING, IDLE]);
    const delivery = new AgyPaneDelivery({ pane: "%46", tmux, ...clock() });

    await delivery.enqueue(message);

    expect(sent).toEqual([
      ["send-keys", "-t", "%46", "-l", "<dm> [klod@serval] Neon works"],
      ["send-keys", "-t", "%46", "Enter"],
    ]);
  });

  it("types nothing when the prompt box stays occupied past the wait limit", async () => {
    const { tmux, sent } = fakeTmux([TYPING]);
    const delivery = new AgyPaneDelivery({ pane: "%46", tmux, maxWaitMs: 10_000, ...clock() });

    await delivery.enqueue(message);

    expect(sent).toEqual([]);
  });

  it("delivers queued messages one at a time in arrival order", async () => {
    const { tmux, sent } = fakeTmux([IDLE]);
    const delivery = new AgyPaneDelivery({ pane: "%46", tmux, ...clock() });

    const first = delivery.enqueue({ ...message, content: "first" });
    const second = delivery.enqueue({ ...message, content: "second" });
    await Promise.all([first, second]);

    expect(sent.filter((args) => args.includes("-l")).map((args) => args.at(-1))).toEqual([
      "<dm> [klod@serval] first",
      "<dm> [klod@serval] second",
    ]);
  });

  it("labels the pane with the registered name and group", async () => {
    const { tmux, sent } = fakeTmux([IDLE]);
    await new AgyPaneDelivery({ pane: "%46", tmux, ...clock() }).label("gemini", "default");

    expect(sent).toEqual([
      ["set-option", "-p", "-t", "%46", "@agent_name", "gemini"],
      ["set-option", "-p", "-t", "%46", "@agent_group", "default"],
    ]);
  });

  it("posts through the shared server first and types nothing when that works", async () => {
    const { tmux, sent } = fakeTmux([IDLE]);
    const posted: Array<[string, string | undefined]> = [];
    const delivery = new AgyPaneDelivery({
      pane: "%46", tmux, ...clock(),
      postToServer: async (text, recipient) => { posted.push([text, recipient]); return true; },
    });
    await delivery.enqueue({ ...message, recipient: "gemini" });

    expect(posted).toEqual([["<dm> [klod@serval] Neon works", "gemini"]]);
    expect(sent).toEqual([]);
  });

  it("types the message when the server post fails", async () => {
    const { tmux, sent } = fakeTmux([IDLE]);
    const delivery = new AgyPaneDelivery({ pane: "%46", tmux, ...clock(), postToServer: async () => false });
    await delivery.enqueue(message);

    expect(sent).toEqual([
      ["send-keys", "-t", "%46", "-l", "<dm> [klod@serval] Neon works"],
      ["send-keys", "-t", "%46", "Enter"],
    ]);
  });

  it("keeps draining after one tmux failure", async () => {
    let calls = 0;
    const sent: string[] = [];
    const tmux: TmuxRunner = async (args) => {
      if (args[0] === "capture-pane") {
        calls++;
        if (calls === 1) throw new Error("no server running");
        return IDLE;
      }
      if (args.includes("-l")) sent.push(args.at(-1)!);
      return "";
    };
    const delivery = new AgyPaneDelivery({ pane: "%46", tmux, ...clock() });

    await Promise.all([delivery.enqueue({ ...message, content: "lost" }), delivery.enqueue({ ...message, content: "kept" })]);

    expect(sent).toEqual(["<dm> [klod@serval] kept"]);
  });
});
