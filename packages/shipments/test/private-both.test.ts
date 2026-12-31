// The pretend server of the tests and of the fake build passes every case that the real one passes, with the same
// answers and the same faults. Only the daily counters are the real server's alone.
import { test } from "bun:test";
import type { WaybillTerms } from "@steed/sdk/waybill-types";
import { fakeChain, silence } from "../../../apps/web/lib/ship/fake.ts";
import { fakeWire } from "../../../apps/web/lib/ship/private/fake-wire.ts";
import { START } from "../../../apps/web/lib/ship/sample.ts";
import type { ChainTerms, FakeLedger } from "./ledger.ts";
import { cases } from "./private-cases.ts";
import { type Side, served } from "./private-world.ts";
import { address, world } from "./world.ts";

const wide = (t: ChainTerms): WaybillTerms => ({
  ...t,
  pickup_fee: BigInt(t.pickup_fee),
  delivery_fee: BigInt(t.delivery_fee),
  bonus: BigInt(t.bonus),
  pickup_by: BigInt(t.pickup_by),
  deliver_by: BigInt(t.deliver_by),
});
/** The pretend server, on the pretend chain of the fake build. A case moves waybills on as it does on the other one. */
function pretend(): Side {
  let time = START;
  const chain = fakeChain(() => time);
  const wire = fakeWire(chain);
  const { rows } = chain.dump();
  const stored = new Map<string, ReturnType<FakeLedger["stored"]>>();
  const put = (id: string) => {
    const {
      terms,
      state,
      picked,
      delivered,
      closed,
      root = null,
    } = stored.get(id) as ReturnType<FakeLedger["stored"]>;
    const name = `${state.charAt(0).toUpperCase()}${state.slice(1)}` as "Open";
    rows.set(id, {
      ...{ id, terms: wide(terms), state: name, root },
      ...{ picked_at: picked, delivered_at: delivered, closed_at: closed },
    });
  };
  return {
    wire: (who) => wire.as(address(who)),
    reader: wire.reader,
    chain: {
      idOf: (terms) => chain.waybillId(wide(terms)),
      open(terms) {
        const id = chain.waybillId(wide(terms));
        stored.set(id, { terms, state: "open", picked: 0, delivered: 0, closed: 0 });
        put(id);
        return id;
      },
      set(id, change) {
        stored.set(id, { ...(stored.get(id) as ReturnType<FakeLedger["stored"]>), ...change });
        put(id);
      },
      stored: (id) => stored.get(id) as ReturnType<FakeLedger["stored"]>,
      forget: (id) => stored.delete(id) && rows.delete(id),
      answer: (mode) =>
        silence(mode === "up" ? 0 : Number.POSITIVE_INFINITY, {
          why: mode === "busy" ? "busy" : "down",
        }),
    },
    now: () => time,
    async wait(seconds) {
      time += seconds;
    },
  };
}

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
