import { spawn } from "node:child_process";

export function shouldRouteWorkerDm(from: string, to: string): boolean {
  return process.env.AGENTS_INTAKE_DM !== "0" && to === "triage" && !/^(human|intake$|rsi$|ledger$)/.test(from);
}

// Hands a worker DM to Intake as an event and returns the event id. Intake's
// rules then drop, hold or deliver it, like every other event. null means
// Intake did not take it, so the caller must deliver it live. A timeout can
// come after the event was written: that DM arrives twice, never zero times.
export async function sendToIntake(from: string, to: string, body: string, id: string, ts: string): Promise<string | null> {
  if (!shouldRouteWorkerDm(from, to)) return null;
  return new Promise((resolve) => {
    let settled = false;
    let output = "";
    const finish = (value: string | null) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    const child = spawn("intake", ["event", "send", "--source", "agent-dm", "--kind", "worker-message",
      "--title", `${from} -> ${to}`, "--meta", `from=${from}`, "--meta", `to=${to}`,
      "--meta", `message_id=${id}`, "--meta", `ts=${ts}`, "--body", "-"], { stdio: ["pipe", "pipe", "ignore"] });
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(null); }, 3000);
    child.on("error", () => finish(null));
    child.stdin.on("error", () => {}); // a refusal closes stdin early; the exit code decides
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.on("close", (code) => {
      if (code !== 0) return finish(null);
      try {
        const sent = JSON.parse(output);
        finish(typeof sent.id === "string" && sent.id ? sent.id : null);
      } catch { finish(null); }
    });
    child.stdin.end(body);
  });
}
