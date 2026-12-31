import { expect, test } from "bun:test";
import { tokenDigest, tokenOf } from "@steed/sdk/private";
import { outcomeOf } from "../src/private/rows.ts";
import {
  accept,
  facts,
  invite,
  lock,
  locked,
  type Order,
  random,
  type Side,
  served,
  type Tried,
  whole,
} from "./private-world.ts";
import { sql, world } from "./world.ts";

type State = "open" | "moving" | "delivered" | "cold" | "warm" | "refunded";
/** position, attempt, state, whether it was picked up, whether it was delivered. */
type Row = [number, number, State | null, boolean, boolean];
const cold = (position: number, attempt = 0): Row => [position, attempt, "cold", true, true];
const outcomes: [string, number, Row[], string][] = [
  ["nothing is locked", 3, [], "open"],
  ["one trip is missing in the middle", 3, [cold(1), cold(3)], "open"],
  ["the last trip is missing", 3, [cold(1), cold(2)], "open"],
  ["a registered try was never seen on the ledger", 2, [cold(1), [2, 0, null, false, false]], "open"],
  ["one is waiting for its pickup", 2, [cold(1), [2, 0, "open", false, false]], "open"],
  ["one is under way", 2, [cold(1), [2, 0, "moving", true, false]], "open"],
  ["it arrived and its proof is not there yet", 2, [cold(1), [2, 0, "delivered", true, true]], "open"],
  [
    "the second try of a finished trip is under way",
    2,
    [[1, 0, "refunded", false, false], [1, 1, "moving", true, false], cold(2)],
    "open",
  ],
  ["all are cold", 3, [cold(1), cold(2), cold(3)], "proven"],
  ["one trip, cold", 1, [cold(1)], "proven"],
  [
    "a try that nobody picked up was refunded first",
    2,
    [[1, 0, "refunded", false, false], cold(1, 1), cold(2)],
    "proven",
  ],
  ["one is warm", 3, [cold(1), [2, 0, "warm", true, true], cold(3)], "not-proven"],
  ["the last one is warm", 2, [cold(1), [2, 0, "warm", true, true]], "not-proven"],
  [
    "one was refunded because no proof came",
    3,
    [cold(1), [2, 0, "refunded", true, true], cold(3)],
    "not-proven",
  ],
  [
    "the last one was refunded because no proof came",
    2,
    [cold(1), [2, 0, "refunded", true, true]],
    "not-proven",
  ],
  [
    "the box was picked up, refunded and sent on with a second try that is cold",
    2,
    [[1, 0, "refunded", true, false], cold(1, 1), cold(2)],
    "not-proven",
  ],
  ["the same on the last trip", 2, [cold(1), [2, 0, "refunded", true, false], cold(2, 1)], "not-proven"],
  ["the last stop refused it", 2, [cold(1), [2, 0, "refunded", true, false]], "not-arrived"],
  [
    "everything was refunded before a pickup",
    2,
    [
      [1, 0, "refunded", false, false],
      [2, 0, "refunded", false, false],
    ],
    "not-arrived",
  ],
  [
    "it was lost on the way and the last trip never began",
    2,
    [
      [1, 0, "refunded", true, false],
      [2, 0, "refunded", false, false],
    ],
    "not-arrived",
  ],
  // A link that says too few trips cannot hide one.
  [
    "the page says two trips and the third is under way",
    2,
    [cold(1), cold(2), [3, 0, "moving", true, false]],
    "open",
  ],
  [
    "the order of the rows does not matter",
    2,
    [cold(2), cold(1, 1), [1, 0, "refunded", true, false]],
    "not-proven",
  ],
];
for (const [name, trips, rows, want] of outcomes)
  test(`the result is ${want} when ${name}`, () => {
    const tries = rows.map(([position, attempt, state, picked, delivered]) => ({
      position,
      attempt,
      state,
      pickedAt: picked ? 5 : null,
      deliveredAt: delivered ? 9 : null,
    }));
    expect(outcomeOf(trips, tries)).toBe(want as ReturnType<typeof outcomeOf>);
  });

async function shared(side: Side, o: Order, trips = 3) {
  const secret = random();
  const box = await locked("result", 2);
  await side.wire("shipper").result(o.ref, { digest: tokenDigest(secret), box, trips });
  return { box, header: { "steed-read": tokenOf(secret) } };
}

test("a result link's raw answer has two fields, and no id, address, number or time beside its box", async () => {
  await using w = await world();
  const side = served(w);
  const o = await whole(side, ["stop:1"]);
  const { box, header } = await shared(side, o);
  const states: [Tried, State][] = [
    [{ position: 1, attempt: 0 }, "cold"],
    [{ position: 2, attempt: 0 }, "warm"],
    [{ position: 3, attempt: 0 }, "cold"],
  ];
  const seen: string[] = [];
  const read = async () => {
    const r = await w.read("private/result", header);
    expect(r.status).toBe(200);
    expect(Object.keys(r.data).sort()).toEqual(["box", "outcome"]);
    expect(r.data.box).toBe(box);
    const rest = r.text.replace(box, "");
    expect(rest).toBe(`{"box":"","outcome":"${r.data.outcome}"}`);
    expect(rest).not.toMatch(/\d/);
    expect(r.cookies).toEqual([]);
    seen.push(r.data.outcome);
  };
  await read();
  for (const [at, state] of states)
    await lock(side, o, at, {
      state,
      picked: side.now(),
      delivered: side.now() + 60,
      closed: side.now() + 90,
    });
  // The read follows the ledger itself. Nobody else has looked since.
  await side.wait(3);
  await read();
  expect(seen).toEqual(["open", "not-proven"]);
});

test("a second try after a pickup never lets the order count as proven", async () => {
  await using w = await world();
  const side = served(w);
  const o = await whole(side);
  const { header } = await shared(side, o);
  const outcome = async () => {
    await side.wait(3);
    return (await w.read("private/result", header)).data.outcome;
  };
  const done = { state: "cold", picked: 5, delivered: 6, closed: 7 } as const;
  await lock(side, o, { position: 1, attempt: 0 }, { state: "refunded", picked: 5, closed: 7 });
  await lock(side, o, { position: 2, attempt: 0 }, done);
  await lock(side, o, { position: 3, attempt: 0 }, done);
  expect(await outcome()).toBe("not-proven");
  await invite(side, o, ["carrier:1"], 2);
  await accept(side, o, "carrier:1", "carrier2b", { round: 2 });
  await lock(side, o, { position: 1, attempt: 1 }, done);
  expect(await outcome()).toBe("not-proven");
});

test("a silent ledger never makes a result better, and an order that ended has no result", async () => {
  await using w = await world();
  const side = served(w);
  const o = await whole(side);
  const { header } = await shared(side, o, 1);
  const id = await lock(side, o, { position: 1, attempt: 0 }, { state: "moving", picked: side.now() });
  await side.wait(3);
  await facts(side, o);
  w.chain.set(id, { state: "cold", delivered: side.now(), closed: side.now() });
  w.chain.answer("down");
  await side.wait(3);
  expect((await w.read("private/result", header)).data.outcome).toBe("open");
  w.chain.answer("up");
  await side.wait(3);
  expect((await w.read("private/result", header)).data.outcome).toBe("proven");
  await w.query(sql`UPDATE steed_private_order SET expires_at = ${side.now()} WHERE scope = ${w.scope}`);
  expect((await w.read("private/result", header)).status).toBe(404);
});
