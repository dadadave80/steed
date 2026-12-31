// Writes .dockerignore from the rules in build-inputs.txt: bun --no-env-file infra/dockerignore.ts
// Vercel's builder skips a whole folder when an exception to "**" reaches it only by a wildcard, so each file that git
// tracks and the rules let in is named.
import { join, resolve } from "node:path";
import { dockerContext } from "./archive/inputs";
import { contextMatcher } from "./test/context";

const root = resolve(import.meta.dir, "..");
export async function dockerignore() {
  const listed = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root });
  if (!listed.success) throw new Error(listed.stderr.toString());
  const included = contextMatcher(await Bun.file(join(import.meta.dir, "build-inputs.txt")).text());
  const files = listed.stdout.toString().split("\0").filter(Boolean).filter(included).sort();
  return `# Written by infra/dockerignore.ts from infra/build-inputs.txt. Change the rules there.\n${dockerContext(files)}`;
}
if (import.meta.main) await Bun.write(join(root, ".dockerignore"), await dockerignore());
