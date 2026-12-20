import { describe, expect, it } from "vitest";
import {
  AgyServerClient,
  boundConversation,
  conversationsHeldBy,
  readAgyServerInfo,
  servesSharedServer,
  type AgyServerInfo,
  type HttpPost,
} from "../src/agy-server.js";

const INFO: AgyServerInfo = { pid: 4242, port: 37029, csrfToken: "tok" };

describe("readAgyServerInfo", () => {
  it("reads pid, port and token from cli-server.json", () => {
    const raw = JSON.stringify({ schemaVersion: 1, pid: 4242, port: 37029, csrfToken: "tok", mode: "local" });
    expect(readAgyServerInfo("x", () => raw)).toEqual(INFO);
  });

  it("returns null when the file is missing or incomplete", () => {
    expect(readAgyServerInfo("x", () => { throw new Error("ENOENT"); })).toBeNull();
    expect(readAgyServerInfo("x", () => JSON.stringify({ pid: 1 }))).toBeNull();
  });
});

describe("servesSharedServer", () => {
  it("is true when the server spawned this process or the parent attached with --server", () => {
    expect(servesSharedServer(INFO, 4242, () => [])).toBe(true);
    expect(servesSharedServer(INFO, 77, () => ["agy", "--server", "-c"])).toBe(true);
  });

  it("is false for a standalone agy parent or no server", () => {
    expect(servesSharedServer(INFO, 77, () => ["agy", "--no-server"])).toBe(false);
    expect(servesSharedServer(null, 4242, () => ["agy", "--server"])).toBe(false);
  });
});

describe("conversationsHeldBy", () => {
  // fd:01 is major 253, minor 1: st_dev 64769.
  const locks = [
    "1: FLOCK  ADVISORY  WRITE 4242 fd:01:100 0 EOF",
    "2: FLOCK  ADVISORY  WRITE 5555 fd:01:200 0 EOF",
    "3: POSIX  ADVISORY  WRITE 4242 fd:01:300 0 EOF",
    "4: FLOCK  ADVISORY  WRITE 4242 08:02:400 0 EOF",
  ].join("\n");
  const files: Record<string, { dev: number; ino: number }> = {
    "/p/mine.lock": { dev: 64769, ino: 100 },
    "/p/other.lock": { dev: 64769, ino: 200 },
    "/p/posix.lock": { dev: 64769, ino: 300 },
    "/p/samenode-otherdisk.lock": { dev: 64769, ino: 400 },
  };

  it("returns only presence files the pid flocks, matched by device and inode", () => {
    const held = conversationsHeldBy(4242, "/p", () => locks, () => [...Object.keys(files).map((f) => f.slice(3)), "x.txt"], (p) => files[p]);
    expect([...held]).toEqual(["mine"]);
  });
});

describe("boundConversation", () => {
  it("reads the conversation agent_register bound for a bus name", () => {
    expect(boundConversation("gemini", "/b", (p) => (p === "/b/gemini.json" ? '{"conversation_id":"c-1","pane":"%46"}' : ""))).toEqual({ conversationId: "c-1", pane: "%46" });
  });

  it("refuses names that could leave the bindings dir, and missing files", () => {
    let read = false;
    expect(boundConversation("../etc/x", "/b", () => { read = true; return "{}"; })).toBeNull();
    expect(read).toBe(false);
    expect(boundConversation("gemini", "/b", () => { throw new Error("ENOENT"); })).toBeNull();
    expect(boundConversation(undefined, "/b", () => "{}")).toBeNull();
  });
});

describe("AgyServerClient.send", () => {
  function fakePost(status = 200) {
    const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    const post: HttpPost = async (url, headers, body) => {
      calls.push({ url, headers, body: JSON.parse(body) });
      return { status, text: "{}" };
    };
    return { post, calls };
  }

  it("posts into the conversation the recipient registered from", async () => {
    const { post, calls } = fakePost();
    const client = new AgyServerClient("%46", () => INFO, post, () => new Set(["a", "b"]), () => ({ conversationId: "a", pane: "%46" }));
    expect(await client.send("<dm> [klod@serval] hi", "gemini")).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://127.0.0.1:37029/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage");
    expect(calls[0].headers).toMatchObject({ "x-antigravity-csrf-token": "tok", "connect-protocol-version": "1", "content-type": "application/json" });
    expect(calls[0].body).toEqual({ cascadeId: "a", items: [{ text: "<dm> [klod@serval] hi" }] });
  });

  it("without a usable binding, posts only when the server runs exactly one conversation", async () => {
    const one = fakePost();
    expect(await new AgyServerClient("%46", () => INFO, one.post, () => new Set(["only"]), () => null).send("x", "gemini")).toBe(true);
    expect(one.calls[0].body).toMatchObject({ cascadeId: "only" });

    const stale = fakePost();
    expect(await new AgyServerClient("%46", () => INFO, stale.post, () => new Set(["only"]), () => ({ conversationId: "gone", pane: "%46" })).send("x", "gemini")).toBe(true);
    expect(stale.calls[0].body).toMatchObject({ cascadeId: "only" });

    const several = fakePost();
    expect(await new AgyServerClient("%46", () => INFO, several.post, () => new Set(["a", "b"]), () => ({ conversationId: "gone", pane: "%46" })).send("x", "gemini")).toBe(false);
    expect(several.calls).toEqual([]);
  });

  it("ignores a binding written from another pane", async () => {
    const { post, calls } = fakePost();
    const client = new AgyServerClient("%46", () => INFO, post, () => new Set(["a", "b"]), () => ({ conversationId: "a", pane: "%9" }));
    expect(await client.send("x", "gemini")).toBe(false);
    expect(calls).toEqual([]);
  });

  it("counts a post with an unknown outcome as sent, so it is never typed twice", async () => {
    const post: HttpPost = async () => { throw new Error("timeout"); };
    const client = new AgyServerClient("%46", () => INFO, post, () => new Set(["a"]), () => null);
    expect(await client.send("x", "gemini")).toBe(true);
  });

  it("sends nothing when the server holds no conversation", async () => {
    const { post, calls } = fakePost();
    expect(await new AgyServerClient("%46", () => INFO, post, () => new Set(), () => null).send("x", "gemini")).toBe(false);
    expect(calls).toEqual([]);
  });

  it("reads the server info once, so the lock check and the post use the same server", async () => {
    let reads = 0;
    const { post, calls } = fakePost();
    const info = () => (++reads === 1 ? INFO : { pid: 9, port: 1, csrfToken: "new" });
    expect(await new AgyServerClient("%46", info, post, () => new Set(["a"]), () => ({ conversationId: "a", pane: "%46" })).send("x", "gemini")).toBe(true);
    expect(reads).toBe(1);
    expect(calls[0].url).toContain(":37029/");
  });

  it("returns false on an HTTP error or with no server, so the caller types", async () => {
    const { post } = fakePost(403);
    expect(await new AgyServerClient("%46", () => INFO, post, () => new Set(["a"]), () => ({ conversationId: "a", pane: "%46" })).send("x", "gemini")).toBe(false);
    expect(await new AgyServerClient("%46", () => null, post, () => new Set(["a"]), () => ({ conversationId: "a", pane: "%46" })).send("x", "gemini")).toBe(false);
  });
});
