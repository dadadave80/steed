import { existsSync } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";

const input = resolve("circuits/artifacts/local/site"),
  dest = resolve("apps/web/public/proofs");
await mkdir(dest, { recursive: true });
for (const file of [
  "worker.js",
  "manifest.json",
  ...["mission", "payments"].flatMap((name) => [".wasm", ".zkey", ".vk.json"].map((ext) => name + ext)),
]) {
  await copyFile(resolve(input, file), resolve(dest, file));
}
if (existsSync("packages/bay-scene/assets")) {
  const src = resolve("packages/bay-scene/assets"),
    out = resolve("apps/web/public/bay");
  for await (const file of new Bun.Glob("**/*").scan({ cwd: src, onlyFiles: true })) {
    await mkdir(resolve(out, file, ".."), { recursive: true });
    await copyFile(resolve(src, file), resolve(out, file));
  }
}
console.info("Verified proof release and available scene assets staged for Next.js");
