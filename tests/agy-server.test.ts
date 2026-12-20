import { describe, expect, it } from "vitest";
import {
  AgyServerClient,
  boundConversation,
  conversationsHeldBy,
  latestCascadeId,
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
  const locks = [
    "1: FLOCK  ADVISORY  WRITE 4242 fd:01:100 0 EOF",
    "2: FLOCK  ADVISORY  WRITE 5555 fd:01:200 0 EOF",
    "3: POSIX  ADVISORY  WRITE 4242 fd:01:300 0 EOF",
  ].join("\n");
  const inodes: Record<string, number> = { "/p/mine.lock": 100, "/p/other.lock": 200, "/p/posix.lock": 300 };

  it("returns only the presence locks the pid holds with flock", () => {
    const held = conversationsHeldBy(4242, "/p", () => locks, () => ["mine.lock", "other.lock", "posix.lock", "x.txt"], (p) => inodes[p]);
    expect([...held]).toEqual(["mine"]);
  });
});

describe("boundConversation", () => {
  it("reads the conversation agent_register bound for a bus name", () => {
    expect(boundConversation("gemini", "/b", (p) => (p === "/b/gemini.json" ? '{"conversation_id":"c-1","pane":"%46"}' : ""))).toBe("c-1");
  });

  it("refuses names that could leave the bindings dir, and missing files", () => {
    let read = false;
    expect(boundConversation("../etc/x", "/b", () => { read = true; return "{}"; })).toBeNull();
    expect(read).toBe(false);
    expect(boundConversation("gemini", "/b", () => { throw new Error("ENOENT"); })).toBeNull();
    expect(boundConversation(undefined, "/b", () => "{}")).toBeNull();
  });
});

describe("latestCascadeId", () => {
  it("picks the most recently modified conversation among the allowed ones", () => {
    const summaries = {
      a: { lastModifiedTime: "2026-12-20T16:00:00Z" },
      b: { lastModifiedTime: "2026-12-20T16:10:00Z" },
      stranger: { lastModifiedTime: "2026-12-20T17:00:00Z" },
    };
    expect(latestCascadeId(summaries, new Set(["a", "b"]))).toBe("b");
    expect(latestCascadeId(summaries, new Set())).toBeNull();
  });
});

describe("AgyServerClient.send", () => {
  function fakePost(status = 200) {
    const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    const post: HttpPost = async (url, headers, body) => {
      calls.push({ url, headers, body: JSON.parse(body) });
      if (url.endsWith("GetAllCascadeTrajectories")) {
        return { status, text: JSON.stringify({ trajectorySummaries: { old: { lastModifiedTime: "2026-12-20T15:00:00Z" }, recent: { lastModifiedTime: "2026-12-20T16:00:00Z" } } }) };
      }
      return { status, text: "{}" };
    };
    return { post, calls };
  }

  it("posts straight into the conversation the recipient registered from", async () => {
    const { post, calls } = fakePost();
    const client = new AgyServerClient(() => INFO, post, () => new Set(["old", "recent"]), () => "old");
    expect(await client.send("<dm> [klod@serval] hi", "gemini")).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://127.0.0.1:37029/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage");
    expect(calls[0].headers).toMatchObject({ "x-antigravity-csrf-token": "tok", "connect-protocol-version": "1", "content-type": "application/json" });
    expect(calls[0].body).toEqual({ cascadeId: "old", items: [{ text: "<dm> [klod@serval] hi" }] });
  });

  it("ignores a binding to a conversation this server does not run and uses its latest one", async () => {
    const { post, calls } = fakePost();
    const client = new AgyServerClient(() => INFO, post, () => new Set(["old", "recent"]), () => "elsewhere");
    expect(await client.send("x", "gemini")).toBe(true);
    expect(calls.map((c) => c.url.split("/").pop())).toEqual(["GetAllCascadeTrajectories", "SendUserCascadeMessage"]);
    expect(calls[1].body).toMatchObject({ cascadeId: "recent" });
  });

  it("sends nothing when the server holds no conversation", async () => {
    const { post, calls } = fakePost();
    const client = new AgyServerClient(() => INFO, post, () => new Set(), () => null);
    expect(await client.send("x", "gemini")).toBe(false);
    expect(calls.map((c) => c.url.split("/").pop())).toEqual(["GetAllCascadeTrajectories"]);
  });

  it("returns false on an HTTP error or with no server, so the caller types", async () => {
    const { post } = fakePost(403);
    expect(await new AgyServerClient(() => INFO, post, () => new Set(["old"]), () => "old").send("x", "gemini")).toBe(false);
    expect(await new AgyServerClient(() => null, post, () => new Set(["old"]), () => "old").send("x", "gemini")).toBe(false);
  });
});
