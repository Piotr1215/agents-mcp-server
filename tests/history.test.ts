import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { connect as dial, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type NatsConnection } from "nats";
import { afterEach, describe, expect, it } from "vitest";
import * as history from "../src/history.js";

const hasNats = spawnSync("nats-server", ["--version"], { stdio: "ignore" }).status === 0;
let server: ChildProcess | undefined;
let connection: NatsConnection | undefined;
let store: string | undefined;
let proxy: Server | undefined;
let direct: NatsConnection | undefined;

afterEach(async () => {
  await connection?.close().catch(() => {});
  connection = undefined;
  await direct?.close();
  direct = undefined;
  proxy?.close();
  proxy = undefined;
  if (server && server.exitCode === null) {
    const child = server;
    await new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.kill("SIGTERM"); });
  }
  server = undefined;
  if (store) await rm(store, { recursive: true, force: true });
  store = undefined;
});

async function freePort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve) => socket.listen(0, "127.0.0.1", resolve));
  const port = (socket.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  return port;
}

let natsPort = 0;
async function startNats(): Promise<NatsConnection> {
  natsPort = await freePort();
  store = await mkdtemp(join(tmpdir(), "agents-history-test-"));
  server = spawn("nats-server", ["-js", "-sd", store, "-p", String(natsPort)], { stdio: "ignore" });
  for (let attempt = 0; attempt < 50; attempt++) {
    try { return await connect({ servers: `127.0.0.1:${natsPort}`, maxReconnectAttempts: 0 }); }
    catch { await new Promise((resolve) => setTimeout(resolve, 50)); }
  }
  throw new Error("temporary NATS server did not start");
}

// A link that carries bytesPerSecond from the server, and breaks for good
// after cutAfter bytes.
async function slowLink(bytesPerSecond: number, cutAfter = Infinity): Promise<NatsConnection> {
  let sent = 0;
  proxy = createServer((client: Socket) => {
    const upstream = dial(natsPort, "127.0.0.1");
    client.on("error", () => {}); upstream.on("error", () => {});
    client.pipe(upstream);
    client.on("close", () => upstream.destroy());
    upstream.on("data", (chunk: Buffer) => {
      sent += chunk.length;
      if (sent > cutAfter) { client.destroy(); upstream.destroy(); return; }
      client.write(chunk);
      upstream.pause();
      setTimeout(() => upstream.resume(), (chunk.length / bytesPerSecond) * 1000);
    });
  });
  await new Promise<void>((resolve) => proxy!.listen(0, "127.0.0.1", resolve));
  return connect({ servers: `127.0.0.1:${(proxy.address() as { port: number }).port}`, maxReconnectAttempts: 0 });
}

async function fillBusyInbox(js: ReturnType<NatsConnection["jetstream"]>, count: number): Promise<void> {
  const subject = `agents.dm.${Buffer.from("triage").toString("base64url")}`;
  const message = (from: string, content: string) => Buffer.from(JSON.stringify({ from_agent: from, to_agent: "triage", content, origin_host: "h" }));
  await js.publish(subject, message("dev", "first"));
  const noise = message("other", "x".repeat(1000));
  for (let i = 0; i < count; i += 500) await Promise.all(Array.from({ length: 500 }, () => js.publish(subject, noise)));
  await js.publish(`${subject}.resolved`, message("dev", "held"));
}

describe("DM history", () => {
  it.skipIf(!hasNats)("returns the newest conversation messages across busy inboxes and hosts", async () => {
    connection = await startNats();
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

  it.skipIf(!hasNats)("finds the newest messages of a busy inbox over a slow link", async () => {
    direct = await startNats();
    await history.init(direct);
    await fillBusyInbox(direct.jetstream(), 4000);
    connection = await slowLink(2_000_000);
    await history.init(connection);
    expect((await history.getDmHistory("dev", "triage", 1)).map((m) => m.content)).toEqual(["held"]);
    // The older one lies outside the first window.
    expect((await history.getDmHistory("dev", "triage", 5)).map((m) => m.content)).toEqual(["first", "held"]);
  }, 30_000);

  it.skipIf(!hasNats)("reports a broken read instead of an empty history", async () => {
    direct = await startNats();
    await history.init(direct);
    await fillBusyInbox(direct.jetstream(), 1000);
    connection = await slowLink(5_000_000, 300_000);
    await history.init(connection);
    await expect(history.getDmHistory("dev", "triage", 5)).rejects.toThrow();
  }, 30_000);
});
