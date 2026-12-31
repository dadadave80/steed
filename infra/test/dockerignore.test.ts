import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { dockerignore } from "../dockerignore";
import { contextMatcher } from "./context";

test("the committed .dockerignore names what the rules let in, and no secret", async () => {
  const kept = await Bun.file(join(resolve(import.meta.dir, "../.."), ".dockerignore")).text();
  // Not the same? Run: bun --no-env-file infra/dockerignore.ts
  expect(kept === (await dockerignore())).toBe(true);
  // Vercel's builder turns each line into a regular expression, where a bare bracket is no bracket.
  expect(kept.replace(/\[[[()]\]/g, "")).not.toMatch(/[()[]/);
  const included = contextMatcher(kept);
  expect(included("apps/web/app/(ship)/layout.tsx")).toBe(true);
  for (const path of [
    "packages/sdk/package.json",
    "apps/api/src/index.ts",
    "infra/Dockerfile",
    "bun.lock",
  ])
    expect([path, included(path)]).toEqual([path, true]);
  for (const path of [
    ".env",
    "apps/web/.env.local",
    ".git/config",
    "node_modules/x/index.js",
    "apps/api/src/a.key",
  ])
    expect([path, included(path)]).toEqual([path, false]);
});
