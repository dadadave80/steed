import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { existsSync, lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { openStore } from "@steed/db";
import { derive } from "@steed/engine";
import { loadTestnet } from "@steed/provision";

export const hash = /^[a-f0-9]{64}$/;
export const consent = "--confirm-testnet-writes";

export function settings(args: string[], env: NodeJS.ProcessEnv) {
  const [name, flag] = args;
  const { STEED_TESTNET_DIR: directory, STEED_TESTNET_PIN: pin } = env;
  assert(name && /^[a-z][a-z0-9-]{0,35}$/.test(name) && flag === consent && args.length === 2);
  assert(directory && isAbsolute(directory) && pin && hash.test(pin));
  assert(!env.STEED_HOSTED && !env.STEED_TESTNET_CONFIG && !env.STEED_FUNDING_GATEWAY);
  assert(!env.STEED_NETWORK || env.STEED_NETWORK === "testnet");
  const release = loadTestnet({ directory, pin });
  const dir = join(directory, "restart-clean");
  return { directory, name, release, dir, file: join(dir, "journey-clean-" + name + ".sqlite") };
}

export function privatePath(path: string, directory = false) {
  const s = lstatSync(path);
  assert(s.uid === process.getuid?.() && !(s.mode & 0o077));
  assert(directory ? s.isDirectory() : s.isFile() && s.nlink === 1);
}

export function journal({ release, name, file }: ReturnType<typeof settings>, clock?: () => number) {
  return openStore({
    network: "testnet",
    epoch: release.deployment.epoch,
    sqlitePath: file,
    clock,
    leaseSeconds: 10,
    encryptionKey: Buffer.from(derive(release.authorities.secret, "restart", release.pin, name), "hex"),
    limits: { globalStartsPerHour: 1 },
  });
}

type Effect = {
  kind: string;
  name: string;
  reference: string;
  phase: string;
  status: string;
  attempt: number;
  result: number;
  leased: number;
  terminal: number;
};

/** Never read the signed envelope, session, proof inputs or operation body. */
export function snapshot(file: string) {
  privatePath(file);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (existsSync(file + suffix)) privatePath(file + suffix);
  }
  const db = new Database(file, { readonly: true });
  try {
    const { runs } = db.query<{ runs: number }, []>("SELECT COUNT(*) AS runs FROM steed_run").get()!;
    assert(runs <= 1);
    const effects = db
      .query<Effect, []>(`SELECT o.kind, e.name, e.phase, e.reference, o.status,
      e.attempt_box IS NOT NULL AS attempt, e.result_box IS NOT NULL AS result,
      b.lease_token IS NOT NULL AS leased, r.terminal
      FROM steed_effect e JOIN steed_operation o ON o.epoch=e.epoch AND o.id=e.operation_id
      JOIN steed_run r ON r.epoch=e.epoch AND r.id=e.run_id
      LEFT JOIN steed_outbox b ON b.epoch=e.epoch AND b.operation_id=e.operation_id`)
      .all();
    const claim = effects.find((e) => e.kind === "claims");
    return { runs, effects, claim };
  } finally {
    db.close();
  }
}

export function claimJournal(file: string, hashValue: string, interrupted: boolean) {
  const { runs, effects, claim } = snapshot(file);
  assert(runs === 1 && effects.length === 3 && claim && hash.test(hashValue));
  assert(claim.reference === hashValue && /^core\.[0-9a-f]{64}\.claim\.0$/.test(claim.name));
  const prefix = claim.name.slice(0, -7);
  const confirmed = (method: "fund" | "seal") => {
    const row = effects.find((e) => e.name === prefix + method);
    assert(row?.phase === "confirmed" && row.status === "succeeded" && hash.test(row.reference));
    return row.reference;
  };
  if (interrupted) {
    assert(claim.phase === "broadcast" && claim.status === "running" && claim.leased === 1);
    assert(!claim.terminal && claim.attempt && !claim.result);
  } else {
    assert(claim.phase === "confirmed" && claim.status === "succeeded" && !claim.leased);
    assert(claim.terminal && !claim.attempt && claim.result);
  }
  return { funding: confirmed("fund"), handoff: confirmed("seal"), claim: claim.reference };
}
