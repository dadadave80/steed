import { Database } from "bun:sqlite";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { digest, root } from "@steed/engine";
import { z } from "zod";
import { check, ProvisionError, safeError } from "./errors";
import { STEPS } from "./health";
import { buildRelease, credentials, deploymentPin, hashValue, type TestnetRelease } from "./release";

const ledger = z.int().nonnegative();
const packet = z.strictObject({ credentials, checkpoint: ledger });
export const journal = z.strictObject({
  ...packet.shape,
  pin: hashValue,
  confirmed: z.array(z.enum(STEPS)).max(STEPS.length),
  faucet: z.strictObject({ at: ledger, count: z.int().positive().max(2) }).optional(),
  pending: z.strictObject({ step: z.enum(STEPS), hash: hashValue, deadline: ledger }).optional(),
});
export type Journal = z.infer<typeof journal>;
export type LoadOptions = { directory?: string; config?: string; pin?: string };

const STATE = "journal.json";
const PUBLIC = "deployment.json";
const PIN = "deployment.sha256";
export const defaultDirectory = () =>
  resolve(homedir(), ".config", "steed", "testnet", digest(root).slice(0, 20));

function outsideGit(path: string) {
  let cursor = path;
  while (true) {
    check(cursor !== root && !existsSync(join(cursor, ".git")), "PRIVATE_PATH");
    if (cursor === dirname(cursor)) return;
    cursor = dirname(cursor);
  }
}

const owned = (uid: number) => process.getuid?.() === uid;
function directory(path: string, create = false) {
  check(path.length > 0, "PRIVATE_PATH");
  const absolute = resolve(path);
  outsideGit(absolute);
  let existing = absolute;
  while (!existsSync(existing) && existing !== dirname(existing)) existing = dirname(existing);
  outsideGit(realpathSync(existing));
  if (create) mkdirSync(absolute, { recursive: true, mode: 0o700 });
  check(existsSync(absolute), "CONFIG");
  const stat = lstatSync(absolute);
  check(stat.isDirectory() && owned(stat.uid) && (stat.mode & 0o077) === 0, "PRIVATE_PATH");
  const actual = realpathSync(absolute);
  outsideGit(actual);
  return actual;
}

function read(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(
      stat.isFile() &&
        owned(stat.uid) &&
        stat.nlink === 1 &&
        (stat.mode & 0o077) === 0 &&
        stat.size <= 16_384,
      "PRIVATE_PATH",
    );
    return readFileSync(fd, "utf8").trim();
  } finally {
    closeSync(fd);
  }
}

function write(dir: string, name: string, data: string) {
  check(/^[a-z0-9][a-z0-9.-]*$/.test(name), "PRIVATE_PATH");
  const dest = join(dir, name);
  const temp = join(dir, `.save-${crypto.randomUUID()}`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, `${data}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, dest);
    const parent = openSync(dir, "r");
    try {
      fsyncSync(parent);
    } finally {
      closeSync(parent);
    }
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

export { read as readPrivateFile, write as writePrivateFile };

export interface JournalStore {
  get(): Journal | undefined;
  save(value: Journal): void;
  publish(release: TestnetRelease): void;
}

/**
 * An OS-released SQLite lock serializes provisioning across processes.
 * The journal is committed separately before every external effect.
 */
export async function withDirectory<T>(
  path: string,
  action: (store: JournalStore, dir: string) => Promise<T>,
) {
  const dir = directory(path, true);
  const lock = join(dir, "provision.lock");
  const file = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fstatSync(file);
    check(
      stat.isFile() && owned(stat.uid) && stat.nlink === 1 && (stat.mode & 0o077) === 0,
      "PRIVATE_PATH",
    );
  } finally {
    closeSync(file);
  }
  const database = new Database(lock);
  try {
    try {
      database.exec("BEGIN EXCLUSIVE");
    } catch {
      throw new ProvisionError("BUSY");
    }
    return await action(
      {
        get: () => {
          const state = join(dir, STATE);
          if (!existsSync(state)) {
            check(!existsSync(join(dir, PUBLIC)) && !existsSync(join(dir, PIN)), "CONFIG");
            return;
          }
          return journal.parse(JSON.parse(read(state)));
        },
        save: (value) => write(dir, STATE, JSON.stringify(journal.parse(value))),
        publish: (release) => {
          write(dir, PUBLIC, JSON.stringify(release.deployment, null, 2));
          write(dir, PIN, release.pin);
        },
      },
      dir,
    );
  } catch (error) {
    throw safeError(error, "CONFIG");
  } finally {
    database.close();
  }
}

function complete(dir: string) {
  const saved = journal.parse(JSON.parse(read(join(dir, STATE))));
  check(
    saved.checkpoint > 0 && !saved.pending && STEPS.every((step) => saved.confirmed.includes(step)),
    "CONFIG",
  );
  const pin = read(join(dir, PIN));
  check(pin === saved.pin && deploymentPin(JSON.parse(read(join(dir, PUBLIC)))) === pin, "PIN");
  return { credentials: saved.credentials, checkpoint: saved.checkpoint, pin };
}

/** Load a completed local journal or an explicitly pinned, server-only hosted packet. */
export function loadTestnet(options: LoadOptions = {}): TestnetRelease {
  try {
    const encoded =
      options.config ?? (options.directory === undefined ? process.env.STEED_TESTNET_CONFIG : undefined);
    const expected =
      options.pin ?? (options.directory === undefined ? process.env.STEED_TESTNET_PIN : undefined);
    if (encoded !== undefined) {
      check(!options.directory && encoded.length <= 4096 && /^[A-Za-z0-9_-]+$/.test(encoded), "CONFIG");
      check(expected && hashValue.safeParse(expected).success, "PIN");
      const data = packet.parse(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
      check(data.checkpoint > 0, "CONFIG");
      const release = buildRelease(data.credentials, data.checkpoint);
      check(release.pin === expected, "PIN");
      return release;
    }
    const dir = directory(options.directory ?? process.env.STEED_TESTNET_DIR ?? defaultDirectory());
    const saved = complete(dir);
    const release = buildRelease(saved.credentials, saved.checkpoint);
    check(saved.pin === release.pin && (expected === undefined || expected === saved.pin), "PIN");
    return release;
  } catch (error) {
    throw safeError(error, "CONFIG");
  }
}

/** Never send environment contents to stdout, argv or a public deployment manifest. */
export function exportHosted(path: string) {
  try {
    const dir = directory(path);
    const { credentials, checkpoint, pin } = complete(dir);
    const release = buildRelease(credentials, checkpoint);
    check(release.pin === pin, "PIN");
    const config = Buffer.from(JSON.stringify({ credentials, checkpoint })).toString("base64url");
    write(dir, "server.env", `STEED_TESTNET_CONFIG=${config}\nSTEED_TESTNET_PIN=${pin}`);
    return { file: join(dir, "server.env"), pin };
  } catch (error) {
    throw safeError(error, "CONFIG");
  }
}
