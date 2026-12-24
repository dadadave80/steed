import { Database } from "bun:sqlite";
import { createPrivateKey, createPublicKey } from "node:crypto";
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
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { FundingRoute } from "@steed/db";
import type { ConfirmedChange } from "../../packages/accounts/src";
import { SyntheticAuthenticator } from "../../packages/auth-service/test/authenticator";
import { deploymentPin } from "../../packages/provision/src";
import type { MissionProgress } from "./mission";

export const ORIGIN = "http://localhost:4320";
export const API = "http://127.0.0.1:4321/api/v1";
export const caseName = /^[a-z0-9][a-z0-9-]{0,31}$/;

export class CheckFailure extends Error {}
export function check(condition: unknown, code: string): asserts condition {
  if (!condition) throw new CheckFailure(code);
}

type Key = { id: string; der: string; counter: number };
type State = {
  pin: string;
  keys: Key[];
  changes: ConfirmedChange[];
  pending?: { operationId: string; token: string };
  workspace?: string;
  name?: string;
  mission?: MissionProgress & {
    /** The operator's independent pin. Null means direct sponsorship. */
    fundingRoute?: FundingRoute | null;
    stale?: { token: string; expiresAt: number };
    staleCheck?: "denied" | "expired";
  };
};
export type Journal = { state: State; save(): void };

function directory(path: string) {
  const actual = realpathSync(path);
  for (let parent = actual; ; parent = dirname(parent)) {
    check(!existsSync(join(parent, ".git")), "WORKTREE");
    if (parent === dirname(parent)) break;
  }
  const stat = lstatSync(path);
  check(
    stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o700,
    "PRIVATE_DIRECTORY",
  );
  return actual;
}

function file(path: string, flags = constants.O_RDONLY) {
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    check(
      stat.isFile() &&
        stat.uid === process.getuid?.() &&
        stat.nlink === 1 &&
        (stat.mode & 0o777) === 0o600 &&
        stat.size <= 32768,
      "PRIVATE_FILE",
    );
    return readFileSync(fd, "utf8").trim();
  } finally {
    closeSync(fd);
  }
}

// The check has no need for sponsor credentials, server.env or the provisioning journal.
export function publicRelease(path: string) {
  const dir = directory(path);
  const deployment = JSON.parse(file(join(dir, "deployment.json")));
  const pin = file(join(dir, "deployment.sha256"));
  check(deploymentPin(deployment) === pin, "PIN");
  return { dir, deployment, pin };
}

export async function withJournal<T>(
  parent: string,
  pin: string,
  action: (journal: Journal) => Promise<T>,
  name?: string,
) {
  check(/^[a-f0-9]{64}$/.test(pin), "PIN");
  check(name === undefined || caseName.test(name), "NAME");
  const base = `account-check-${pin.slice(0, 16)}`;
  const path = join(directory(parent), name ? `${base}-funded-${name}` : base);
  if (!existsSync(path)) mkdirSync(path, { mode: 0o700 });
  const dir = directory(path);
  const dest = join(dir, "state.json");
  const lockFile = join(dir, "run.lock");
  file(lockFile, constants.O_CREAT | constants.O_RDWR);
  const lock = new Database(lockFile);
  try {
    lock.exec("BEGIN EXCLUSIVE");
    const state: State = existsSync(dest)
      ? JSON.parse(file(dest))
      : { pin, name, changes: [], keys: [] };
    check(
      state.pin === pin &&
        state.name === name &&
        (name || !state.mission) &&
        Array.isArray(state.keys) &&
        state.keys.length <= 3 &&
        Array.isArray(state.changes) &&
        state.changes.length <= 4 &&
        state.keys.length >= Math.min(3, state.changes.length),
      "STATE",
    );
    function save() {
      const contents = `${JSON.stringify(state)}\n`;
      check(Buffer.byteLength(contents) <= 32768, "STATE_SIZE");
      const tmp = join(dir, `.save-${crypto.randomUUID()}`);
      const fd = openSync(tmp, "wx", 0o600);
      try {
        writeFileSync(fd, contents);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, dest);
      const parent = openSync(dir, "r");
      try {
        fsyncSync(parent);
      } finally {
        closeSync(parent);
      }
    }
    return await action({ state, save });
  } finally {
    lock.close();
  }
}

// Each sign-in gets its own keyring containing exactly one credential from this run.
// Persist counters before sending assertions so a retry cannot roll them backwards.
export function authenticator({ state, save }: Journal, index?: number) {
  const keys = new SyntheticAuthenticator();
  keys.origin = ORIGIN;
  if (index !== undefined) {
    const stored = state.keys[index];
    check(stored && /^[\w-]{43}$/.test(stored.id) && Number.isSafeInteger(stored.counter), "CREDENTIAL");
    const privateKey = createPrivateKey({
      key: Buffer.from(stored.der, "base64url"),
      format: "der",
      type: "pkcs8",
    });
    const pub = createPublicKey(privateKey);
    const { crv, x, y } = pub.export({ format: "jwk" });
    check(crv === "P-256" && x && y, "CREDENTIAL");
    keys.chosen = stored.id;
    keys.keys.set(stored.id, {
      id: stored.id,
      counter: stored.counter,
      privateKey,
      x: Uint8Array.from(Buffer.from(x, "base64url")),
      y: Uint8Array.from(Buffer.from(y, "base64url")),
      spki: pub.export({ format: "der", type: "spki" }).toString("base64url"),
    });
  }
  const { register, assert } = keys;
  keys.register = async (options) => {
    const result = await register(options);
    const key = keys.keys.get(result.id)!;
    const der = key.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url");
    const next = state.changes.length;
    check(
      next < 3 && !state.pending && !state.keys.some((k) => k.id === result.id || k.der === der),
      "DUPLICATE",
    );
    state.keys[next] = { id: result.id, der, counter: key.counter };
    save();
    return result;
  };
  keys.assert = async (options) => {
    const result = await assert(options);
    const stored = state.keys.find((k) => k.id === result.id);
    check(stored, "CREDENTIAL");
    stored.counter = keys.keys.get(result.id)!.counter;
    save();
    return result;
  };
  return keys;
}
