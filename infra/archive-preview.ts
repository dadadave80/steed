import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { preparePacket, previewFiles, verifyLock } from "./archive/inputs";
import { isolatedBuild } from "./test/build";

const args = Bun.argv.slice(2);
assert(
  args[0] === "--offline" &&
    (args.length === 1 || (args.length === 3 && args[1] === "--output" && args[2])),
  "Usage: bun --no-env-file --no-install infra/archive-preview.ts --offline [--output NEW_DIRECTORY]",
);
const destination = args[2] ? resolve(args[2]) : undefined;
if (destination) {
  assert(!existsSync(destination), "Choose a new directory");
  let parent = realpathSync(dirname(destination));
  while (true) {
    assert(!existsSync(join(parent, ".git")), "Export only outside a Git working tree");
    if (parent === dirname(parent)) break;
    parent = dirname(parent);
  }
}

await isolatedBuild(true, ({ dir, ref, read, extract, run, install }) => {
  const packet = join(dir, "packet");
  const build = join(dir, "source");
  const env = { STEED_ARCHIVE_ONLY: "1" };
  console.info(`Preparing the archive-only web service from ${ref.slice(0, 12)}`);
  extract(previewFiles, packet);
  const expected = preparePacket(packet);
  install(packet, ["--lockfile-only", "--ignore-scripts"]);
  verifyLock(read("bun.lock"), readFileSync(join(packet, "bun.lock"), "utf8"));
  const actual = readdirSync(packet, { recursive: true, withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return [];
    assert(entry.isFile(), "Regular files only");
    return [join(entry.parentPath, entry.name).slice(packet.length + 1)];
  });
  assert.deepEqual(actual.sort(), expected);
  cpSync(packet, build, { recursive: true });
  install(build, ["--frozen-lockfile", "--ignore-scripts"]);
  run(["bun", "--no-install", "infra/archive/stage.ts"], build, env);
  run(["bun", "run", "build"], join(build, "apps/web"), env);
  extract(
    [
      "infra/runtime.ts",
      "infra/sample-files.ts",
      "infra/test/web-smoke.ts",
      "infra/test/archive-smoke.ts",
      "infra/test/runtime-smoke.ts",
    ],
    dir,
  );
  run(["bun", "--no-install", "--no-env-file", "infra/test/web-smoke.ts", build, "--archive"], dir, {
    ...env,
    NODE_ENV: "production",
  });
  if (destination) {
    mkdirSync(destination, { mode: 0o700 });
    for (const entry of readdirSync(packet)) {
      cpSync(join(packet, entry), join(destination, entry), {
        recursive: true,
        errorOnExist: true,
        force: false,
      });
    }
    console.info(`Archive preview ready in ${destination} (${actual.length} inputs)`);
  }
});
