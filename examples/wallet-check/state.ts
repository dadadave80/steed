import { Database } from "bun:sqlite";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import type { FundingApproval, OwnerAuthorization } from "@steed/db";
import type { Deployment } from "@steed/schema";
import { testnetPin } from "@steed/sdk/rpc";
import { Keypair } from "@stellar/stellar-sdk";
import { check, publicRelease } from "../account-check/state";

type Progress = {
  workspace?: string;
  start?: { key: string; approval: FundingApproval; mandate: string; id: string };
  runId?: string;
  revoke?: { key: string; payload: OwnerAuthorization };
  close?: string;
};
export type Wallet = {
  deployment: Deployment;
  pin: string;
  key: Keypair;
  progress: Progress;
  save(): void;
};

// Public deployment files are sufficient. The sponsor's key and the provisioner's journal
// are never read. Keep the synthetic owner and pending signed inputs in one private database.
export async function withWallet<T>(
  directory: string,
  prepare: boolean,
  task: (wallet: Wallet) => Promise<T>,
) {
  const { dir, pin, deployment: release } = publicRelease(directory);
  const deployment = testnetPin(release);
  const path = join(dir, `wallet-check-${pin.slice(0, 16)}`);
  if (!existsSync(path)) {
    check(prepare, "PREPARE_FIRST");
    mkdirSync(path, { mode: 0o700 });
  }
  const stat = lstatSync(path);
  check(
    stat.isDirectory() &&
      stat.uid === process.getuid?.() &&
      (stat.mode & 0o777) === 0o700 &&
      !existsSync(join(path, ".git")),
    "PRIVATE_DIRECTORY",
  );
  const filename = join(path, "wallet.sqlite");
  const fd = openSync(
    filename,
    constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDWR | (prepare ? constants.O_CREAT : 0),
    0o600,
  );
  try {
    const info = fstatSync(fd);
    check(
      info.isFile() &&
        info.uid === process.getuid?.() &&
        info.nlink === 1 &&
        (info.mode & 0o777) === 0o600,
      "PRIVATE_FILE",
    );
  } finally {
    closeSync(fd);
  }
  const db = new Database(filename);
  try {
    // Hold the SQLite writer lock across requests, with each checkpoint committed separately.
    db.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE; COMMIT;");
    if (prepare)
      db.exec(
        "CREATE TABLE IF NOT EXISTS wallet(id INTEGER PRIMARY KEY CHECK(id=1), pin TEXT NOT NULL, secret TEXT NOT NULL, progress TEXT NOT NULL)",
      );
    const row = db
      .query<{ pin: string; secret: string; progress: string }, []>(
        "SELECT pin, secret, progress FROM wallet WHERE id=1",
      )
      .get();
    check(row ? row.pin === pin : prepare, "PIN");
    const key = row ? Keypair.fromSecret(row.secret) : Keypair.random();
    check(![deployment.sponsor, deployment.worker, deployment.payee].includes(key.publicKey()), "OWNER");
    if (!row) db.run("INSERT INTO wallet VALUES(1, ?, ?, '{}')", [pin, key.secret()]);
    const progress: Progress = JSON.parse(row?.progress ?? "{}");
    const save = () => {
      db.run("UPDATE wallet SET progress=? WHERE id=1", [JSON.stringify(progress)]);
    };
    return await task({ deployment, pin, key, progress, save });
  } finally {
    db.close();
  }
}
