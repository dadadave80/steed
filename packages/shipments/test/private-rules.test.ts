import { test } from "bun:test";
import { cases } from "./private-cases.ts";
import { served } from "./private-world.ts";
import { world } from "./world.ts";

for (const [name, run] of cases)
  test(`the server: ${name}`, async () => {
    await using w = await world();
    await run(served(w));
  });
