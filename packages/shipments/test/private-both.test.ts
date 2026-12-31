// The pretend server of the tests and of the fake build passes every case that the real one passes, with the same
// answers and the same faults. Only the daily counters are the real server's alone.
import { test } from "bun:test";
import { silence } from "../../../apps/web/lib/ship/fake.ts";
import { cases } from "./private-cases.ts";
import { pretend, served } from "./private-world.ts";
import { world } from "./world.ts";

for (const [name, run] of cases) {
  test(`the server: ${name}`, async () => {
    await using w = await world();
    await run(served(w));
  });
  test(`the pretend server: ${name}`, async () => {
    try {
      await run(pretend());
    } finally {
      silence(0);
    }
  });
}
