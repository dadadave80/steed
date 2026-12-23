// SPDX-License-Identifier: GPL-3.0-only
import { Database, constants as sqlite } from "bun:sqlite";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { openStore, ServiceError, type Store } from "@steed/db";
import { derive, root } from "@steed/engine";
import { ProvisionError, type TestnetRelease } from "@steed/provision";
import { parseArchive, type ReceiptArchive } from "@steed/sdk";

function privatePath(ok: unknown): asserts ok {
  if (!ok) throw new ProvisionError("PRIVATE_PATH");
}
function outsideGit(path: string) {
  let dir = path;
  for (;;) {
    privatePath(dir !== root && !existsSync(join(dir, ".git")));
    const next = dirname(dir);
    if (dir === next) break;
    dir = next;
  }
}
function storage(directory: string, create: boolean) {
  privatePath(directory.trim().length > 0);
  const path = resolve(directory);
  outsideGit(path);
  let parent = path;
  while (!existsSync(parent) && dirname(parent) !== parent) parent = dirname(parent);
  outsideGit(realpathSync(parent));
  if (!create && !existsSync(path)) throw new ServiceError("NOT_FOUND");
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  privatePath(stat.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o077));
  const canonical = realpathSync(path);
  outsideGit(canonical);
  return canonical;
}

function privateFile(path: string, create: boolean, readOnly = false) {
  if (!create && !existsSync(path)) throw new ServiceError("NOT_FOUND");
  const fd = openSync(
    path,
    (readOnly ? constants.O_RDONLY : constants.O_RDWR) |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK |
      (create ? constants.O_CREAT : 0),
    0o600,
  );
  try {
    const s = fstatSync(fd);
    privatePath(s.isFile() && s.nlink === 1 && s.uid === process.getuid?.() && !(s.mode & 0o077));
  } finally {
    closeSync(fd);
  }
}

// One writer per local release. An OS lock is automatically released on a process crash.
// Use the same directory and packet on every retry, including after power loss.
export async function withJournal<T>(
  directory: string,
  release: TestnetRelease,
  create: boolean,
  action: (store: Store, directory: string) => Promise<T>,
  clock?: () => number,
) {
  const base = storage(directory, create);
  const runs = storage(join(base, "observer"), create);
  const dir = storage(join(runs, release.pin), create);
  const filename = join(dir, "journal.sqlite");
  const mutex = join(dir, "writer.lock");
  privateFile(mutex, create);
  const lock = new Database(mutex);
  try {
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch {
      throw new ServiceError("OPERATION_PENDING");
    }
    privateFile(filename, create);
    for (const suffix of ["-shm", "-wal", "-journal"]) {
      if (existsSync(filename + suffix)) privateFile(filename + suffix, false);
    }
    const store = await openStore({
      network: "testnet",
      epoch: release.deployment.epoch,
      sqlitePath: filename,
      encryptionKey: Buffer.from(derive(release.authorities.secret, "observer-cli", release.pin), "hex"),
      // There is no browser session. The local actor identifies one encrypted operator workspace.
      sessionSeconds: 365 * 86400,
      leaseSeconds: 45,
      clock,
    });
    try {
      return await action(store, dir);
    } finally {
      await store.close();
    }
  } finally {
    lock.close();
  }
}

// Read under a shared lock, bypassing writable startup and migrations. Honor an
// existing WAL, and avoid creating sidecars for an already checkpointed database.
export function readJournal<T>(directory: string, pin: string, read: (db: Database) => T): T {
  const runs = storage(join(storage(directory, false), "observer"), false);
  const dir = storage(join(runs, pin), false);
  const lockfile = join(dir, "writer.lock");
  const file = join(dir, "journal.sqlite");
  privateFile(lockfile, false, true);
  const lock = new Database(lockfile, { readonly: true });
  try {
    lock.exec("BEGIN; SELECT count(*) FROM sqlite_schema");
    privateFile(file, false, true);
    if (existsSync(`${file}-journal`)) throw new ServiceError("OPERATION_PENDING");
    const wal = existsSync(`${file}-wal`) && lstatSync(`${file}-wal`).size > 0;
    if (wal) {
      privateFile(`${file}-wal`, false, true);
      privateFile(`${file}-shm`, false, true);
    }
    const uri = pathToFileURL(file);
    uri.search = wal ? "?mode=ro" : "?mode=ro&immutable=1";
    const db = new Database(uri.href, sqlite.SQLITE_OPEN_READONLY | sqlite.SQLITE_OPEN_URI);
    try {
      return read(db);
    } finally {
      db.close();
    }
  } finally {
    lock.close();
  }
}

// Publish only validated, portable receipt fields. No payment references or private witnesses.
export function writeArchive(dir: string, archive: ReceiptArchive) {
  const clean = parseArchive(archive);
  const file = `receipt-${clean.receipt.publicId}.json`;
  const tmp = join(dir, `.saving-${crypto.randomUUID()}`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, `${JSON.stringify({ format: archive.format, ...clean }, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, join(dir, file));
    return file;
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}
