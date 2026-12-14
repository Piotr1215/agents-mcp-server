import { readFileSync } from "node:fs";
import { nkeyAuthenticator, nkeys, type ConnectionOptions } from "nats";

export function natsAuthOptions(): Pick<ConnectionOptions, "authenticator"> {
  const path = process.env.AGENTS_NATS_NKEY_SEED_FILE;
  if (!path) return {};

  let seed: string;
  try {
    seed = readFileSync(path, "utf8").trim();
  } catch {
    throw new Error(`AGENTS_NATS_NKEY_SEED_FILE: cannot read seed file at ${path}`);
  }
  const seedBytes = Buffer.from(seed, "utf8");
  try {
    if (!seed.startsWith("SU")) throw new Error("not a user seed");
    nkeys.fromSeed(Buffer.from(seedBytes)).clear();
  } catch {
    throw new Error(`AGENTS_NATS_NKEY_SEED_FILE: expected a user NKey seed at ${path}`);
  }
  return { authenticator: nkeyAuthenticator(seedBytes) };
}
