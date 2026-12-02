import type { ConnectionOptions, NatsConnection } from "nats";

export async function connectNats(options: ConnectionOptions): Promise<NatsConnection> {
  const servers = options.servers === undefined ? [] :
    Array.isArray(options.servers) ? options.servers : [options.servers];
  const schemes = new Set(servers.map((server) =>
    server.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1].toLowerCase() ?? "nats"));
  if (schemes.size > 1) {
    throw new Error("NATS server URL list must not mix schemes");
  }

  const scheme = schemes.values().next().value;
  if (scheme === "ws" || scheme === "wss") {
    const ws = await import("nats.ws");
    // Both clients expose the same NATS and JetStream API, but their types
    // come from separate copies of the client library.
    return await ws.connect(options as Parameters<typeof ws.connect>[0]) as unknown as NatsConnection;
  }
  const nats = await import("nats");
  return nats.connect(options);
}
