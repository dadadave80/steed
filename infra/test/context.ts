import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
export function contextMatcher(text: string) {
  const rules = text
    .split("\n")
    .map((v) => v.trim())
    .filter((v) => v && !v.startsWith("#"))
    .map((rule) => ({ include: rule.startsWith("!"), pattern: new Bun.Glob(rule.replace(/^!/, "")) }));
  return (file: string) => {
    const parts = file.split("/");
    const names = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
    let allowed = true;
    for (const { include, pattern } of rules)
      if (names.some((name) => pattern.match(name))) allowed = include;
    return allowed;
  };
}
export const included = contextMatcher(await Bun.file(resolve(root, "infra/build-inputs.txt")).text());
