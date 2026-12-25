import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
import { spawn } from "node:child_process";
import { sendToIntake } from "../src/dm-intake.js";

function fakeChild(output: string, code: number | null = 0, fail = false) {
  const child = new EventEmitter() as any;
  child.stdin = new EventEmitter(); child.stdin.end = vi.fn(() => {
    queueMicrotask(() => { if (fail) child.emit("error", new Error("missing")); else if (code !== null) { child.stdout.emit("data", Buffer.from(output)); child.emit("close", code); } });
  });
  child.stdout = new EventEmitter(); child.kill = vi.fn();
  vi.mocked(spawn).mockReturnValue(child);
  return child;
}
const send = (from = "worker", to = "triage", body = "x") => sendToIntake(from, to, body, "id-1", "2026-11-16T00:00:00Z");
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.clearAllMocks(); });

describe("worker DM to intake", () => {
  it("sends the exact body and who it is from, and returns the event id", async () => {
    const child = fakeChild('{"class":"agent-dm","id":"0123456789abcd"}\n');
    expect(await send("worker", "triage", "line one\nline | two")).toBe("0123456789abcd");
    expect(child.stdin.end).toHaveBeenCalledWith("line one\nline | two");
    const [cmd, args] = vi.mocked(spawn).mock.calls[0];
    expect(cmd).toBe("intake");
    expect(args.slice(0, 4)).toEqual(["event", "send", "--source", "agent-dm"]);
    for (const pair of ["from=worker", "to=triage", "message_id=id-1"]) expect(args[args.indexOf(pair) - 1]).toBe("--meta");
  });
  it.each([["a refusal", "", 1, false], ["bad output", "bad", 0, false], ["no id", "{}", 0, false], ["a missing program", "", 0, true]] as const)(
    "leaves delivery to the bus on %s", async (_name, out, code, fail) => { fakeChild(out, code, fail); expect(await send()).toBeNull(); });
  it("leaves delivery to the bus on a timeout", async () => {
    vi.useFakeTimers(); const child = fakeChild("", null); const result = send();
    await vi.advanceTimersByTimeAsync(3000); expect(await result).toBeNull(); expect(child.kill).toHaveBeenCalled();
  });
  it("survives stdin closing before the body is written", async () => {
    const child = fakeChild("", 1); const result = send(); child.stdin.emit("error", new Error("EPIPE")); expect(await result).toBeNull();
  });
  it.each(["human", "human-piotr", "intake", "rsi", "ledger"])("never sends for %s", async from => { expect(await send(from)).toBeNull(); expect(spawn).not.toHaveBeenCalled(); });
  it("never sends a DM to another agent", async () => { expect(await send("worker", "peer")).toBeNull(); expect(spawn).not.toHaveBeenCalled(); });
  it("honors the off switch", async () => { vi.stubEnv("AGENTS_INTAKE_DM", "0"); expect(await send()).toBeNull(); expect(spawn).not.toHaveBeenCalled(); });
});
