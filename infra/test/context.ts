import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const rules = (await Bun.file(resolve(root, ".dockerignore")).text())
  .split("\n")
  .map((v) => v.trim())
  .filter((v) => v && !v.startsWith("#"))
  .map((rule) => ({ include: rule.startsWith("!"), pattern: new Bun.Glob(rule.replace(/^!/, "")) }));
export function included(file: string) {
  const parts = file.split("/");
  const names = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
  let allowed = true;
  for (const { include, pattern } of rules)
    if (names.some((name) => pattern.match(name))) allowed = include;
  return allowed;
}

// Rehearse from the tracked inputs without copying a local dependency tree or environment file.
if (import.meta.main) {
  const dir = resolve(root, "infra/.work", process.argv[2] ?? "host");
  if (!dir.startsWith(`${resolve(root, "infra/.work")}/`)) throw Error("Invalid build path");
  mkdirSync(resolve(root, "infra/.work"), { recursive: true });
  mkdirSync(dir);
  const git = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root });
  if (git.exitCode !== 0) throw Error("Run from a Git worktree");
  const files = git.stdout
    .toString()
    .split("\0")
    .filter((path) => path && included(path));
  for (const file of files) {
    const to = resolve(dir, file);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(resolve(root, file), to);
  }
  console.log("Rehearsal context", dir, files.length, "inputs");
}
