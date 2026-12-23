import { resolve } from "node:path";
import { type Asset, sha256 } from "../src/artifacts";

export const RELEASE_SHA256 = "fb1f87965f33b72fd6026f5ccc6314f158861c0a6170fda7d681121d800e94a9";
export const root = resolve(import.meta.dir, "../../..");
export const circuits = resolve(root, "circuits");
export const release = resolve(circuits, "release");
export const local = resolve(circuits, "artifacts/local");
export const site = resolve(local, "site");
export const policies = ["mission", "payments"] as const;

export const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
export async function fingerprint(dir: string, file: string): Promise<Asset> {
  const bytes = await Bun.file(resolve(dir, file)).bytes();
  return { file, bytes: bytes.length, sha256: await sha256(bytes) };
}
