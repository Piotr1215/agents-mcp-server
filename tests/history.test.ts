import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type NatsConnection } from "nats";
import { afterEach, describe, expect, it } from "vitest";
import * as history from "../src/history.js";

const hasNats = spawnSync("nats-server", ["--version"], { stdio: "ignore" }).status === 0;
let server: ChildProcess | undefined;
let connection: NatsConnection | undefined;
let store: string | undefined;

afterEach(async () => {
  await connection?.close();
  connection = undefined;
  if (server && server.exitCode === null) {
    const child = server;
    await new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.kill("SIGTERM"); });
  }
  server = undefined;
  if (store) await rm(store, { recursive: true, force: true });
  store = undefined;
});

describe("DM history", () => {
  it.skipIf(!hasNats)("returns the newest conversation messages across busy inboxes and hosts", async () => {
    const socket = createServer();
    await new Promise<void>((resolve) => socket.listen(0, "127.0.0.1", resolve));
    const port = (socket.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
    store = await mkdtemp(join(tmpdir(), "agents-history-test-"));
    server = spawn("nats-server", ["-js", "-sd", store, "-p", String(port)], { stdio: "ignore" });
    for (let attempt = 0; attempt < 50; attempt++) {
      try { connection = await connect({ servers: `127.0.0.1:${port}`, maxReconnectAttempts: 0 }); break; }
      catch { await new Promise((resolve) => setTimeout(resolve, 50)); }
    }
    if (!connection) throw new Error("temporary NATS server did not start");
    await history.init(connection);
    const js = connection.jetstream();
    const send = async (from: string, to: string, content: string, resolved = false) => {
      const subject = `agents.dm.${Buffer.from(to).toString("base64url")}${resolved ? ".resolved" : ""}`;
      await js.publish(subject, Buffer.from(JSON.stringify({ from_agent: from, to_agent: to, content, origin_host: from === "triage" ? "host-a" : "host-b" })));
    };
    await send("triage", "dev", "old");
    await send("dev", "triage", "reply", true);
    await send("triage", "dev", "new");
    for (let i = 0; i < 12; i++) await send("other", i % 2 ? "triage" : "dev", `noise-${i}`);
    expect((await history.getDmHistory("triage", "dev", 2)).map((m) => m.content)).toEqual(["reply", "new"]);
    expect((await history.getDmHistory("dev", "triage", 3)).map((m) => m.content)).toEqual(["old", "reply", "new"]);
  }, 15_000);
});
