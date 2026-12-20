import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, nkeys } from "nats";
import { afterEach, describe, expect, it, vi } from "vitest";
import { natsAuthOptions } from "../src/nats-auth.js";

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

async function waitFor(read: () => boolean | Promise<boolean>, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await read()) return;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("test process exited before becoming ready");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("test process did not become ready");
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

describe("NKey broker authentication", () => {
  it.skipIf(!hasNatsServer && !hasDocker)("authenticates with the seed and snd, and rejects anonymous connections", async () => {
    const port = await freePort();
    const dir = await mkdtemp(join(tmpdir(), "agents-nkey-integration-"));
    dirs.push(dir);
    const key = nkeys.createUser();
    const seedPath = join(dir, "user.seed");
    const configPath = join(dir, "nats.conf");
    await writeFile(seedPath, key.getSeed());
    await writeFile(configPath, `port: ${port}\nauthorization { users = [ { nkey: ${key.getPublicKey()} } ] }\n`);

    let broker: ChildProcess;
    if (hasNatsServer) {
      broker = spawn("nats-server", ["-c", configPath], { stdio: "ignore" });
    } else {
      const name = `agents-nkey-test-${process.pid}-${port}`;
      containers.push(name);
      broker = spawn("docker", ["run", "--rm", "--name", name, "--network", "host", "-v", `${configPath}:/etc/nats/nats.conf:ro`, "nats:2.15.3-alpine", "-c", "/etc/nats/nats.conf"], { stdio: "ignore" });
    }
    children.push(broker);
    await waitFor(() => portOpen(port), broker);
    const url = `nats://127.0.0.1:${port}`;

    vi.stubEnv("AGENTS_NATS_NKEY_SEED_FILE", "");
    await expect(connect({ servers: url, reconnect: false, timeout: 3000 })).rejects.toThrow();
    vi.stubEnv("AGENTS_NATS_NKEY_SEED_FILE", seedPath);
    const connection = await connect({ servers: url, reconnect: false, timeout: 3000, ...natsAuthOptions() });
    await connection.close();

    const env = { ...process.env, AGENTS_NATS_URL: url, AGENTS_NATS_NKEY_SEED_FILE: seedPath };
    const publish = spawnSync(process.execPath, ["build/snd.js", "recipient", "hello"], { env, encoding: "utf8", timeout: 5000 });
    expect(publish.status).toBe(0);
    const tail = spawn(process.execPath, ["build/snd.js", "--tail"], { env, stdio: ["ignore", "pipe", "pipe"] });
    children.push(tail);
    let stderr = "";
    tail.stderr!.on("data", (data) => { stderr += data.toString(); });
    await waitFor(() => stderr.includes("watching"), tail);
  }, 30_000);
});
