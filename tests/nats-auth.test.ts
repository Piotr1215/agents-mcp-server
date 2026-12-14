import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, nkeys } from "nats";
import { afterEach, describe, expect, it, vi } from "vitest";
import { natsAuthOptions } from "../src/nats-auth.js";
import { initNatsTransport, NatsTransport } from "../src/nats.js";

vi.mock("nats", async (importOriginal) => ({
  ...await importOriginal<typeof import("nats")>(),
  connect: vi.fn().mockRejectedValue(new Error("connection intercepted")),
}));

const dirs: string[] = [];
function seedFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "agents-nkey-"));
  dirs.push(dir);
  const path = join(dir, "user.seed");
  writeFileSync(path, content);
  return path;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(connect).mockClear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("NATS NKey authentication", () => {
  it("returns no options for an unset or empty path", () => {
    vi.stubEnv("AGENTS_NATS_NKEY_SEED_FILE", undefined);
    expect(natsAuthOptions()).toEqual({});
    vi.stubEnv("AGENTS_NATS_NKEY_SEED_FILE", "");
    expect(natsAuthOptions()).toEqual({});
  });

  it("loads a whitespace-padded user seed as an authenticator", () => {
    const key = nkeys.createUser();
    vi.stubEnv("AGENTS_NATS_NKEY_SEED_FILE", seedFile(` \n${Buffer.from(key.getSeed()).toString()}\n `));
    const { authenticator } = natsAuthOptions();
    expect(authenticator).toBeTypeOf("function");
    expect(authenticator!("challenge")).toMatchObject({ nkey: key.getPublicKey() });
  });

  it("names the missing file and environment variable", () => {
    const path = join(tmpdir(), "agents-nkey-file-that-does-not-exist");
    vi.stubEnv("AGENTS_NATS_NKEY_SEED_FILE", path);
    expect(() => natsAuthOptions()).toThrow(`AGENTS_NATS_NKEY_SEED_FILE: cannot read seed file at ${path}`);
  });

  it("fails before connecting when the configured path cannot be read as a file", async () => {
    const path = mkdtempSync(join(tmpdir(), "agents-nkey-unreadable-"));
    dirs.push(path);
    vi.stubEnv("AGENTS_NATS_NKEY_SEED_FILE", path);
    const transport = new NatsTransport({ url: "nats://example:4222" });
    await expect(transport.start()).rejects.toThrow(`AGENTS_NATS_NKEY_SEED_FILE: cannot read seed file at ${path}`);
    expect(connect).not.toHaveBeenCalled();
  });

  it.each(["not-a-user-seed-private-content", "SU-invalid-private-content"])("rejects invalid seed content without disclosing it", (content) => {
    const path = seedFile(content);
    vi.stubEnv("AGENTS_NATS_NKEY_SEED_FILE", path);
    try {
      natsAuthOptions();
      throw new Error("expected rejection");
    } catch (error) {
      expect((error as Error).message).toContain("AGENTS_NATS_NKEY_SEED_FILE");
      expect((error as Error).message).toContain(path);
      expect((error as Error).message).not.toContain(content);
    }
  });

  it.each([false, true])("default connector passes auth only when configured: %s", async (configured) => {
    const key = nkeys.createUser();
    vi.stubEnv("AGENTS_NATS_NKEY_SEED_FILE", configured ? seedFile(Buffer.from(key.getSeed()).toString()) : "");
    const transport = new NatsTransport({ url: "nats://example:4222", host: "test-host" });
    await expect(transport.start()).rejects.toThrow("connection intercepted");
    const options = vi.mocked(connect).mock.calls[0][0]!;
    expect(options).toMatchObject({
      servers: "nats://example:4222", name: "agents-mcp@test-host",
      maxReconnectAttempts: -1, reconnectTimeWait: 2000, pingInterval: 20_000,
    });
    if (configured) {
      expect(options.authenticator).toBeTypeOf("function");
    } else {
      expect(options).not.toHaveProperty("authenticator");
      expect(Object.keys(options)).toHaveLength(5);
    }
  });

  it.each([
    ["", "set AGENTS_NATS_NKEY_SEED_FILE"],
    ["seeded", "list the public key of AGENTS_NATS_NKEY_SEED_FILE"],
  ])("explains an authorization violation (seed %s)", async (seeded, hint) => {
    vi.stubEnv("AGENTS_NATS_NKEY_SEED_FILE", seeded ? seedFile(Buffer.from(nkeys.createUser().getSeed()).toString()) : "");
    vi.mocked(connect).mockRejectedValueOnce(new Error("'Authorization Violation'"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(initNatsTransport({ url: "nats://example:4222" })).resolves.toBeNull();
      expect(log.mock.calls.map((c) => String(c[0])).join("\n")).toContain(hint);
    } finally {
      log.mockRestore();
    }
  });

  it("adds no login hint to other connect failures", async () => {
    vi.stubEnv("AGENTS_NATS_NKEY_SEED_FILE", "");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(initNatsTransport({ url: "nats://example:4222" })).resolves.toBeNull();
      expect(log.mock.calls.map((c) => String(c[0])).join("\n")).not.toContain("AGENTS_NATS_NKEY_SEED_FILE");
    } finally {
      log.mockRestore();
    }
  });
});
