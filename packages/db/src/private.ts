import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function opaque(): string {
  return randomBytes(32).toString("base64url");
}

export function equalToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function canonicalInput(value: unknown): string {
  return JSON.stringify(value, (_key, current: unknown) => {
    if (!current || typeof current !== "object" || Array.isArray(current)) return current;
    return Object.fromEntries(Object.entries(current).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
}

/** Deployment keys must be supplied externally. Only synthetic local demos create a sidecar key. */
export function localKey(path: string): Uint8Array {
  if (path === ":memory:") return randomBytes(32);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const file = path + ".key";
  try {
    const fd = openSync(file, "wx", 0o600);
    try {
      writeFileSync(fd, randomBytes(32));
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return readFileSync(file);
}

/** Encrypt private rows with a random nonce and bind their role, epoch and ID as authenticated data. */
export function vault(master: Uint8Array, epoch: string) {
  if (master.byteLength !== 32) throw new Error("Steed needs a 32-byte data key");
  const derive = (purpose: string) =>
    createHmac("sha256", master)
      .update(JSON.stringify([epoch, purpose]))
      .digest();
  const dataKey = derive("data-v1");
  const csrfKey = derive("csrf-v1");
  const keyCheck = derive("key-check-v1").toString("hex");
  return {
    keyCheck,
    csrf: (sessionId: string) => createHmac("sha256", csrfKey).update(sessionId).digest("base64url"),
    seal(role: string, id: string, data: unknown): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", dataKey, iv);
      cipher.setAAD(Buffer.from(JSON.stringify([epoch, role, id])));
      const encrypted = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
    },
    open<T>(role: string, id: string, box: string): T {
      const bytes = Buffer.from(box, "base64");
      const decipher = createDecipheriv("aes-256-gcm", dataKey, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      decipher.setAAD(Buffer.from(JSON.stringify([epoch, role, id])));
      return JSON.parse(
        Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"),
      ) as T;
    },
  };
}
