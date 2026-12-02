import { connect as tcpConnect } from "nats";
import { connect as wsConnect } from "nats.ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectNats } from "../src/nats-connect.js";

vi.mock("nats", () => ({ connect: vi.fn().mockResolvedValue("tcp connection") }));
vi.mock("nats.ws", () => ({ connect: vi.fn().mockResolvedValue("websocket connection") }));

afterEach(() => vi.clearAllMocks());

describe("NATS transport selection", () => {
  it.each(["nats://example:4222", "tls://example:4222", "example:4222"])("uses TCP for %s", async (servers) => {
    const authenticator = vi.fn();
    const options = { servers, name: "test", timeout: 1234, maxReconnectAttempts: -1, authenticator };
    await expect(connectNats(options)).resolves.toBe("tcp connection");
    expect(tcpConnect).toHaveBeenCalledExactlyOnceWith(options);
    expect(wsConnect).not.toHaveBeenCalled();
  });

  it.each(["ws://example:8080", "wss://example:443"])("uses WebSocket for %s", async (servers) => {
    const authenticator = vi.fn();
    const options = { servers, name: "test", timeout: 1234, reconnectTimeWait: 2000, authenticator };
    await expect(connectNats(options)).resolves.toBe("websocket connection");
    expect(wsConnect).toHaveBeenCalledExactlyOnceWith(options);
    expect(tcpConnect).not.toHaveBeenCalled();
  });

  it.each([
    ["nats://one:4222", "ws://two:8080"],
    ["ws://one:8080", "wss://two:443"],
    ["nats://one:4222", "tls://two:4222"],
  ])("rejects mixed schemes %s and %s", async (first, second) => {
    await expect(connectNats({ servers: [first, second] })).rejects.toThrow("must not mix schemes");
    expect(tcpConnect).not.toHaveBeenCalled();
    expect(wsConnect).not.toHaveBeenCalled();
  });

  it("passes a same-scheme server list unchanged", async () => {
    const options = { servers: ["wss://one:443", "wss://two:443"] };
    await connectNats(options);
    expect(wsConnect).toHaveBeenCalledExactlyOnceWith(options);
  });
});
