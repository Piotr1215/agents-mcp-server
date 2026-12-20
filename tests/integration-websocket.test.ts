import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nkeys, StorageType } from "nats";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectNats } from "../src/nats-connect.js";
import { NatsTransport } from "../src/nats.js";
import { init as initHistory } from "../src/history.js";
import { kvStore } from "../src/claims.js";

const hasNatsServer = spawnSync("nats-server", ["--version"], { stdio: "ignore" }).status === 0;
const hasDocker = !hasNatsServer && spawnSync("docker", ["info"], { stdio: "ignore", timeout: 5000 }).status === 0;
const children: ChildProcess[] = [];
const dirs: string[] = [];
const containers: string[] = [];

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("could not reserve a port");
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

async function waitFor(
  description: string,
  read: () => boolean | Promise<boolean>,
  child: ChildProcess,
  output: () => string = () => "",
): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await read()) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`${description}: child exited (${child.signalCode ?? child.exitCode})\n${output()}`.trimEnd());
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`${description}: timed out\n${output()}`.trimEnd());
}

async function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
  });
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGTERM");
      await exited;
    }
  }
  for (const container of containers.splice(0)) spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" });
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("WebSocket NKey and JetStream integration", () => {
  it.skipIf(!hasNatsServer && !hasDocker)("authenticates, exchanges messages, and uses JetStream over WebSocket", async () => {
    const port = await freePort();
    let wsPort = await freePort();
    while (wsPort === port) wsPort = await freePort();
    const dir = await mkdtemp(join(tmpdir(), "agents-ws-integration-"));
    dirs.push(dir);
    const key = nkeys.createUser();
    const seedPath = join(dir, "user.seed");
    const configPath = join(dir, "nats.conf");
    await writeFile(seedPath, key.getSeed());
    await writeFile(configPath, `port: ${port}\njetstream: { store_dir: "${dir}" }\nauthorization { users = [ { nkey: ${key.getPublicKey()} } ] }\nwebsocket { port: ${wsPort}, no_tls: true }\n`);

    let broker: ChildProcess;
    if (hasNatsServer) {
      broker = spawn("nats-server", ["-c", configPath], { stdio: "ignore" });
    } else {
      const name = `agents-ws-test-${process.pid}-${wsPort}`;
      containers.push(name);
      broker = spawn("docker", ["run", "--rm", "--name", name, "--network", "host", "--user", `${process.getuid!()}:${process.getgid!()}`, "-v", `${dir}:${dir}`, "nats:2.15.3-alpine", "-c", configPath], { stdio: "ignore" });
    }
    children.push(broker);
    await waitFor("NATS WebSocket listener", () => portOpen(wsPort), broker);
    const url = `ws://127.0.0.1:${wsPort}`;

    vi.stubEnv("AGENTS_NATS_NKEY_SEED_FILE", "");
    await expect(connectNats({ servers: url, reconnect: false, timeout: 3000 })).rejects.toThrow();
    vi.stubEnv("AGENTS_NATS_NKEY_SEED_FILE", seedPath);
    const transport = new NatsTransport({ url, host: "integration" });
    await transport.start();
    const nc = transport.getConnection()!;
    try {
      const sub = nc.subscribe("test.roundtrip", { max: 1 });
      await nc.flush();
      nc.publish("test.roundtrip", Buffer.from("hello websocket"));
      const message = await sub[Symbol.asyncIterator]().next();
      expect(Buffer.from(message.value!.data).toString()).toBe("hello websocket");

      const manager = await nc.jetstreamManager();
      await manager.streams.add({ name: "test_stream", subjects: ["test.stream.>"] });
      expect((await manager.streams.info("test_stream")).config.name).toBe("test_stream");
      const kv = await nc.jetstream().views.kv("test_kv", { storage: StorageType.Memory });
      await kv.put("key", Buffer.from("value"));
      expect(Buffer.from((await kv.get("key"))!.value).toString()).toBe("value");

      await initHistory(nc);
      expect((await manager.streams.info("agents-history")).config.name).toBe("agents-history");
      const claims = (await kvStore(nc, "test_claims")())!;
      await claims.create("agent", Buffer.from("holder"));
      expect(Buffer.from((await claims.get("agent"))!.value).toString()).toBe("holder");

      const env = { ...process.env, AGENTS_NATS_URL: url, AGENTS_NATS_NKEY_SEED_FILE: seedPath };
      const tail = spawn(process.execPath, ["build/snd.js", "--tail"], { env, stdio: ["ignore", "pipe", "pipe"] });
      children.push(tail);
      let stderr = "";
      let stdout = "";
      tail.stderr!.on("data", (data) => { stderr += data.toString(); });
      tail.stdout!.on("data", (data) => { stdout += data.toString(); });
      await waitFor("snd --tail readiness", () => stderr.includes("watching"), tail, () => stderr);
      const publish = spawnSync(process.execPath, ["build/snd.js", "recipient", "hello websocket"], { env, encoding: "utf8", timeout: 5000 });
      expect(publish.status, publish.stderr).toBe(0);
      await waitFor("snd --tail message", () => stdout.includes("hello websocket"), tail, () => stderr);
    } finally {
      await transport.close();
    }
  }, 30_000);
});
