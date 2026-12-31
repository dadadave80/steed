import { existsSync } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { assetParts } from "../packages/prover-worker/src/parts";

const input = resolve("circuits/artifacts/local/site"),
  dest = resolve("apps/web/public/proofs");
await mkdir(dest, { recursive: true });
for (const file of [
  "worker.js",
  "manifest.json",
  ...["mission", "payments"].flatMap((name) => [".wasm", ".zkey", ".vk.json"].map((ext) => name + ext)),
]) {
  const asset = Bun.file(resolve(input, file));
  for (const part of assetParts(file, asset.size, process.env.STEED_HOSTED === "1")) {
    await Bun.write(resolve(dest, part.file), asset.slice(part.start, part.start + part.length));
  }
}
if (existsSync("packages/bay-scene/assets")) {
  const src = resolve("packages/bay-scene/assets"),
    out = resolve("apps/web/public/bay");
  for await (const file of new Bun.Glob("**/*").scan({ cwd: src, onlyFiles: true })) {
    await mkdir(resolve(out, file, ".."), { recursive: true });
    await copyFile(resolve(src, file), resolve(out, file));
  }
}
// Only reviewed distribution notices belong in the public directory. Preserve the
// relative links in THIRD_PARTY_NOTICES.md without copying the dependency tree.
const notices = resolve("apps/web/public/licenses");
await mkdir(resolve(notices, "LICENSES"), { recursive: true });
for (const file of [
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
  "LICENSES/Apache-2.0.txt",
  "LICENSES/GPL-3.0-only.txt",
  "LICENSES/DM-Sans.txt",
  "LICENSES/IBM-Plex-Mono.txt",
  "LICENSES/Mona-Sans.txt",
  "LICENSES/Newsreader.txt",
  "LICENSES/Dependencies.txt",
]) {
  await copyFile(resolve(file), resolve(notices, file));
}
console.info("Verified proof release, scene assets and distribution notices staged for Next.js");
