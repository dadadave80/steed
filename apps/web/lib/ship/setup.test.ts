import { afterEach, beforeEach, expect, test } from "bun:test";
import { moneyOf, orderHash, shipmentId } from "@steed/sdk/shipment";
import { heldHalf, readHalf } from "@steed/sdk/waybill";
import type { Held } from "./agreed";
import {
  FAKE_RUNS,
  type FakeChain,
  fakeApi,
  fakeChain,
  fakeLogger,
  fakeSigner,
  fakeWorld,
  pagePlay,
  pageWorld,
  playWorld,
  silence,
  withCompanies,
} from "./fake";
import { type Lock, lockTrips } from "./lock";
import { storeNotes, storeSealed } from "./office";
import { makePlay, storeKept } from "./play";
import { browserShelf } from "./private/book";
import { ON } from "./private/on";
import { makeStop } from "./private/stop";
import { DRAFT, SEATS } from "./sample";
import { type Ground, SetupFault, type SetupRow, setUp, setupWords } from "./setup";
import { change, StoreFault, stored } from "./store";
import { type Seat, ShipFault } from "./types";
import { browserSeats } from "./wallet";

const XLM = 10_000_000n;
let held: Map<string, string>;
const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const put = (value: unknown) =>
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value });
beforeEach(() => {
  held = new Map();
  put({
    getItem: (key: string) => held.get(key) ?? null,
    setItem: (key: string, value: string) => void held.set(key, value),
    removeItem: (key: string) => void held.delete(key),
  });
});
afterEach(() => {
  silence(0);
  if (before) Object.defineProperty(globalThis, "localStorage", before);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

/** Stellar, the faucet and Steed in memory, with a count of what was asked of each. */
function land() {
  const chain: FakeChain = fakeChain(() => 1_800_000_000);
  const api = fakeApi(chain);
  const count = { faucet: 0, api: 0, signIn: 0, created: 0 };
  const signedIn = new Set<string>();
  const ground: Ground = {
    chain: {
      createAccounts(payer, addresses, each) {
        count.created++;
        return chain.createAccounts(payer, addresses, each);
      },
    },
    sign: fakeSigner,
    api(seat) {
      count.api++;
      return api.as(seat.signer.address);
    },
    async signIn(seat) {
      if (signedIn.has(seat.signer.address)) return;
      count.signIn++;
      signedIn.add(seat.signer.address);
    },
    async faucet(address) {
      count.faucet++;
      if (chain.balance(address) > 0n) throw Error("already paid");
      chain.fund(address, 10_000n * XLM);
    },
    exist: async (addresses) => new Set(addresses.filter((a) => chain.balance(a) > 0n)),
    wait: async () => {},
  };
  return { chain, api, count, ground, signedIn };
}
async function all(run: AsyncGenerator<SetupRow, string>) {
  const rows: SetupRow[] = [];
  for (;;) {
    const next = await run.next();
    if (next.done) return { rows, id: next.value };
    rows.push(next.value);
  }
}
async function caught(run: Promise<unknown>) {
  try {
    await run;
  } catch (error) {
    return error;
  }
  throw Error("It did not throw.");
}
const steps = (rows: SetupRow[], step: SetupRow["step"]) =>
  rows
    .filter((r) => r.step === step)
    .map((r) => r.seat)
    .sort();
const shipperOf = () =>
  fakeSigner(stored().companies.find((c) => c.seat === 1)?.secret as string).address;

test("eight companies are made and the shipment is ready to lock", async () => {
  const { chain, api, count, ground } = land();
  const { rows, id } = await all(setUp(false, async () => ground));
  for (const step of ["key", "account", "signed in"] as const)
    expect(steps(rows, step)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  for (const step of ["invited", "accepted"] as const)
    expect(steps(rows, step)).toEqual([2, 3, 4, 5, 6, 7, 8]);
  expect([count.faucet, count.created, count.signIn]).toEqual([1, 1, 8]);
  const shipment = await api.as(shipperOf()).get(id);
  expect(shipment.shipmentId).toMatch(/^[a-f0-9]{64}$/);
  expect(shipment.key).toBe(stored().shipments[id]?.key);
  // The shipment id that every lock's nonce comes from is kept beside the key from the moment it is sealed.
  expect(stored().shipments[id] as Held).toMatchObject({
    sealed: shipment.shipmentId as string,
    stops: 4,
  });
  expect(shipment.trips.map((t) => t.carrier?.name)).toEqual([
    "Brine Line Marine",
    "Kestrel Freight",
    "Swift Wing Air",
  ]);
  expect(shipment.stops.map((s) => s.company?.name)).toEqual(DRAFT.stops.map((s) => s.name));
  expect(moneyOf(shipment.trips).locked).toBe(0n);
  expect(chain.held()).toBe(0n);
  // Nothing of it is locked, so the next press goes on with it.
  expect((await all(setUp(false, async () => ground))).id).toBe(id);
  expect((await api.as(shipperOf()).list()).shipments).toHaveLength(1);
  // Once a trip has its waybill, the next press ships again with the same companies and asks the faucet nothing.
  const started: Ground = {
    ...ground,
    api: (seat) => ({
      ...ground.api(seat),
      get: async (asked) => {
        const shipment = await ground.api(seat).get(asked);
        if (asked !== id) return shipment;
        return { ...shipment, trips: shipment.trips.map((t) => ({ ...t, waybillId: "ab".repeat(32) })) };
      },
    }),
  };
  const again = await all(setUp(false, async () => started));
  expect(again.id).not.toBe(id);
  expect([count.faucet, count.created, count.signIn]).toEqual([1, 1, 8]);
});

test("setup_continues_after_a_reload", async () => {
  const { api, count, ground, signedIn } = land();
  let left = 4;
  const closing: Ground = {
    ...ground,
    async signIn(seat) {
      if (left-- <= 0) throw new ShipFault(0, "NO_ANSWER", "");
      await ground.signIn(seat);
    },
  };
  expect(await caught(all(setUp(false, async () => closing)))).toMatchObject({ code: "NO_ANSWER" });
  expect(signedIn.size).toBe(4);
  const keys = stored().companies;
  Object.assign(count, { faucet: 0, signIn: 0, created: 0 });
  const { id } = await all(setUp(false, async () => ground));
  expect([count.faucet, count.created, count.signIn]).toEqual([0, 0, 4]);
  expect(stored().companies).toEqual(keys);
  expect(Object.keys(stored().shipments)).toEqual([id]);
  expect((await api.as(shipperOf()).list()).shipments).toHaveLength(1);
});

test("setup goes on from every place it can stop", async () => {
  const calls = ["company", "create", "invite", "accept", "get", "seal"] as const;
  for (const name of calls) {
    held.clear();
    const { api, count, ground } = land();
    let armed = true;
    const cut: Ground = {
      ...ground,
      api(seat) {
        const whole = ground.api(seat);
        return {
          ...whole,
          // The change lands and its answer is lost.
          [name]: async (...given: never[]) => {
            const answer = await (whole[name] as (...given: never[]) => Promise<unknown>)(...given);
            if (!armed) return answer;
            armed = false;
            throw new ShipFault(0, "NO_ANSWER", "");
          },
        };
      },
    };
    const first = await caught(all(setUp(false, async () => cut)));
    expect(first).toMatchObject({ code: "NO_ANSWER" });
    const { id } = await all(setUp(false, async () => ground));
    const shipment = await api.as(shipperOf()).get(id);
    expect([name, shipment.shipmentId !== null, shipment.trips.every((t) => t.carrier)]).toEqual([
      name,
      true,
      true,
    ]);
    // Going on leaves no second shipment behind.
    expect((await api.as(shipperOf()).list()).shipments).toHaveLength(1);
    expect(count.faucet).toBe(1);
  }
});

test("two tabs that set up together make one set of companies and one shipment", async () => {
  const { api, ground, chain } = land();
  const runs = await Promise.all([
    all(setUp(false, async () => ground)),
    all(setUp(false, async () => ground)),
  ]);
  expect(runs[0]?.id).toBe(runs[1]?.id as string);
  expect(stored().companies).toHaveLength(8);
  expect((await api.as(shipperOf()).list()).shipments).toHaveLength(1);
  expect(SEATS.length).toBe(9);
  expect(chain.held()).toBe(0n);
});

test("solo_setup_calls_no_api", async () => {
  const { chain, count, ground } = land();
  const real = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = Object.assign(async (url: unknown) => {
    asked.push(String(url));
    return new Response("{}");
  }, real);
  try {
    const { rows, id } = await all(setUp(true, async () => ground));
    expect(id).toBe("solo");
    expect(steps(rows, "account")).toEqual([1, 2, 5, 6]);
    expect(rows.every((r) => r.step === "key" || r.step === "account")).toBe(true);
  } finally {
    globalThis.fetch = real;
  }
  expect(asked).toEqual([]);
  expect([count.api, count.signIn, count.faucet, count.created]).toEqual([0, 0, 1, 1]);
  expect(chain.balance(shipperOf())).toBe(9_850n * XLM);
  expect(stored().shipments.solo?.key).toMatch(/^[a-f0-9]{64}$/);
});

test("starting the single trip again keeps the old trip's key and box", async () => {
  const { ground } = land();
  await all(setUp(true, async () => ground));
  const old = stored().shipments.solo;
  await all(setUp(true, async () => ground));
  const { solo, ...kept } = stored().shipments;
  expect(old && Object.values(kept)).toEqual(old && [old]);
  expect(old?.key).toMatch(/^[a-f0-9]{64}$/);
  expect(solo?.key).not.toBe(old?.key);
  await all(setUp(true, async () => ground));
  expect(new Set(Object.values(stored().shipments).map((s) => s.key)).size).toBe(3);
  // None of them is taken for a shipment the server knows.
  const asked: string[] = [];
  const spy: Ground = {
    ...ground,
    api: (seat) => {
      const api = ground.api(seat);
      return {
        ...api,
        get: (id) => {
          asked.push(id);
          return api.get(id);
        },
      };
    },
  };
  await all(setUp(false, async () => spy));
  expect(asked.filter((id) => id.startsWith("solo"))).toEqual([]);
});

test("a store that stops keeping things after money moved does not say that nothing happened", async () => {
  for (const solo of [true, false]) {
    held.clear();
    let writes = 0;
    put({
      getItem: (key: string) => held.get(key) ?? null,
      setItem(key: string, value: string) {
        if (++writes > 2) throw new DOMException("full", "QuotaExceededError");
        held.set(key, value);
      },
      removeItem: (key: string) => void held.delete(key),
    });
    const { count, ground } = land();
    const error = await caught(all(setUp(solo, async () => ground)));
    expect(error).toBeInstanceOf(StoreFault);
    expect([count.faucet, count.created]).toEqual([1, 1]);
    expect(setupWords(error)).toEqual([
      "This browser stopped keeping what it is given.",
      "This set-up locked no money. Free some space, then try again.",
      "Try again",
    ]);
  }
});

test("a set-up that stops does not speak for money an older shipment has locked", async () => {
  const { ground } = land();
  await all(setUp(false, async () => ground));
  // Every shipment this browser holds has a waybill on each trip.
  const locked: Ground = {
    ...ground,
    api: (seat) => ({
      ...ground.api(seat),
      get: async (asked) => {
        const shipment = await ground.api(seat).get(asked);
        return { ...shipment, trips: shipment.trips.map((t) => ({ ...t, waybillId: "ab".repeat(32) })) };
      },
    }),
  };
  const shipper = shipperOf();
  const said = async (change: Partial<Ground>) =>
    setupWords(await caught(all(setUp(false, async () => ({ ...locked, ...change })))));
  const silent = async () => {
    throw Error("silent");
  };
  const stops = [
    await said({ exist: silent }),
    await said({
      exist: async () => new Set([shipper]),
      chain: { createAccounts: async () => ({ kind: "failed", why: "other" }) },
    }),
    await said({
      signIn: async () => {
        throw new ShipFault(429, "BUSY", "");
      },
    }),
  ];
  // The room test, its undoing and the keys fit. The new shipment does not.
  let writes = 0;
  put({
    getItem: (key: string) => held.get(key) ?? null,
    setItem(key: string, value: string) {
      if (++writes > 3) throw new DOMException("full", "QuotaExceededError");
      held.set(key, value);
    },
    removeItem: (key: string) => void held.delete(key),
  });
  stops.push(await said({}));
  expect(stops.map(([title]) => title)).toEqual([
    "Stellar did not answer. That is not a refusal.",
    "Stellar did not make the accounts.",
    "Busy. Try again in a minute.",
    "This browser stopped keeping what it is given.",
  ]);
  for (const [, more] of stops) {
    expect(more).toStartWith("This set-up locked no money.");
    expect(more).not.toContain("No money is locked");
  }
});

test.each(["trip screen", "plan"] as const)(
  "the shipment that set-up made is locked from the %s, with this browser's own companies and store",
  async (screen) => {
    const { chain, api, ground } = land();
    const { id } = await all(setUp(false, async () => ground));
    const seats = browserSeats(fakeSigner);
    const shipper = seats[0] as Seat;
    if (screen === "plan") {
      const office = {
        me: shipper,
        api: api.as(shipper.signer.address),
        chain,
        held: (at: string) => stored().shipments[at],
        signed: storeNotes,
        sealed: storeSealed,
      };
      const lock = (await lockTrips(office, id, await office.api.get(id))) as Lock;
      expect(lock).toEqual({ answer: { kind: "ok", value: null }, locked: [1, 2, 3], already: [] });
    } else {
      const play = makePlay(
        {
          chain,
          half: { read: readHalf, held: heldHalf },
          seats,
          api: (seat) => api.as(seat.signer.address),
          kept: storeKept,
          logger: fakeLogger,
          waybillId: chain.waybillId,
          clock: () => chain.now() * 1000,
          wait: async () => {},
          alone: async (_, work) => work(),
        },
        id,
      );
      await play.ready;
      expect((await play.get().press("lock", 1)).kind).toBe("ok");
    }
    expect([chain.dump().rows.size, chain.held()]).toEqual([3, 235n * XLM]);
    const shipment = await api.as(shipper.signer.address).get(id);
    expect(stored().shipments[id] as Held).toMatchObject({
      order: DRAFT.orderFile,
      sealed: shipment.shipmentId as string,
      stops: 4,
    });
  },
);

// The shipment's id covers only the two ends. The trip screen shows names, which a server chooses.
test.each([
  ["first stop", "stop", 0],
  ["last stop", "stop", DRAFT.stops.length - 1],
  ["second stop", "stop", 1],
  ["third stop", "stop", 2],
  ["first carrier", "carrier", 1],
  ["second carrier", "carrier", 2],
] as const)("a shipment is sealed only for this browser's own %s", async (_, kind, at) => {
  const { ground } = land();
  let sealed = 0;
  const stranger = fakeSigner("ab".repeat(32)).address;
  const swapped: Ground = {
    ...ground,
    api: (seat) => ({
      ...ground.api(seat),
      get: async (id) => {
        const shipment = await ground.api(seat).get(id);
        return {
          ...shipment,
          stops: shipment.stops.map((s) =>
            kind === "stop" && s.position === at && s.company
              ? { ...s, company: { ...s.company, address: stranger } }
              : s,
          ),
          trips: shipment.trips.map((t) =>
            kind === "carrier" && t.position === at && t.carrier
              ? { ...t, carrier: { ...t.carrier, address: stranger } }
              : t,
          ),
        };
      },
      seal: async (...given) => {
        sealed++;
        return ground.api(seat).seal(...given);
      },
    }),
  };
  expect(await caught(all(setUp(false, async () => swapped)))).toMatchObject({ code: "STALE_REVISION" });
  expect(sealed).toBe(0);
});

test("a shipment is sealed only with the order this browser kept", async () => {
  const { ground } = land();
  let sealed = 0;
  const other = <S extends { orderFile?: string }>(shipment: S): S => ({
    ...shipment,
    orderFile: `${shipment.orderFile} and 40 more`,
  });
  const rewritten: Ground = {
    ...ground,
    api: (seat) => ({
      ...ground.api(seat),
      create: async (...given) => other(await ground.api(seat).create(...given)),
      get: async (id) => other(await ground.api(seat).get(id)),
      seal: async (...given) => {
        sealed++;
        return ground.api(seat).seal(...given);
      },
    }),
  };
  expect(await caught(all(setUp(false, async () => rewritten)))).toMatchObject({
    code: "STALE_REVISION",
  });
  expect(sealed).toBe(0);
  expect(Object.values(stored().shipments).some((held: Held) => held.sealed)).toBe(false);
  // With the order as it was written, the same shipment is sealed and its id is kept.
  const { id } = await all(setUp(false, async () => ground));
  expect((stored().shipments[id] as Held).sealed).toMatch(/^[a-f0-9]{64}$/);
});

test("a server that calls a new shipment sealed, under an id that is not this browser's, stops the set-up", async () => {
  const { ground } = land();
  let sealed = 0;
  const said = <S extends { shipmentId?: string | null }>(shipment: S): S => ({
    ...shipment,
    shipmentId: "ab".repeat(32),
  });
  const lying: Ground = {
    ...ground,
    api: (seat) => ({
      ...ground.api(seat),
      create: async (...given) => said(await ground.api(seat).create(...given)),
      get: async (id) => said(await ground.api(seat).get(id)),
      seal: async (...given) => {
        sealed++;
        return ground.api(seat).seal(...given);
      },
    }),
  };
  expect(await caught(all(setUp(false, async () => lying)))).toMatchObject({ code: "STALE_REVISION" });
  expect(sealed).toBe(0);
  expect(Object.values(stored().shipments).some((held: Held) => held.sealed)).toBe(false);
});

test("a seal whose answer is lost leaves the id kept, and the next press does not seal again", async () => {
  const { api, ground } = land();
  let sealed = 0;
  const deaf: Ground = {
    ...ground,
    api: (seat) => ({
      ...ground.api(seat),
      seal: async (...given) => {
        sealed++;
        await ground.api(seat).seal(...given);
        throw new ShipFault(503, "UNAVAILABLE", "No answer.", true);
      },
    }),
  };
  expect(await caught(all(setUp(false, async () => deaf)))).toMatchObject({ code: "UNAVAILABLE" });
  const [[id, held]] = Object.entries(stored().shipments) as [[string, Held]];
  // The id was kept before the server was asked, so the lost answer changes nothing in this browser.
  expect(held.sealed).toBe((await api.as(shipperOf()).get(id)).shipmentId as string);
  expect(held.sealed).toMatch(/^[a-f0-9]{64}$/);
  expect((await all(setUp(false, async () => deaf))).id).toBe(id);
  expect(sealed).toBe(1);
  expect((stored().shipments[id] as Held).sealed).toBe(held.sealed);
});

test("set-up asks for no seal when this browser kept another number of stops, or does not keep the number", async () => {
  const { api, ground } = land();
  let sealed = 0;
  // The first seal does not reach the server. The id and the sample's four stops are kept by then.
  let down = true;
  const counts: Ground = {
    ...ground,
    api: (seat) => ({
      ...ground.api(seat),
      seal: async (...given) => {
        if (down) throw new ShipFault(503, "UNAVAILABLE", "No answer.", true);
        sealed++;
        return ground.api(seat).seal(...given);
      },
    }),
  };
  expect(await caught(all(setUp(false, async () => counts)))).toMatchObject({ code: "UNAVAILABLE" });
  down = false;
  const [[id, held]] = Object.entries(stored().shipments) as [[string, Held]];
  expect([held.stops, (await api.as(shipperOf()).get(id)).shipmentId]).toEqual([4, null]);
  // Another number is kept for this shipment: it is not the one this browser fixed.
  change((store) => {
    store.shipments[id] = { ...held, stops: 5 } as never;
  });
  expect(await caught(all(setUp(false, async () => counts)))).toMatchObject({
    code: "STALE_REVISION",
  });
  expect([sealed, (stored().shipments[id] as Held).stops]).toEqual([0, 5]);
  change((store) => {
    store.shipments[id] = { ...held, sealed: undefined, stops: undefined } as never;
  });
  // A store that drops the number and does not say so: the text just written reads back whole once, and without the
  // number after that. Set-up reads the number back itself, and nothing is sealed.
  const [get, set] = [localStorage.getItem.bind(localStorage), localStorage.setItem.bind(localStorage)];
  let echo: string | null = null;
  localStorage.setItem = (key, value) => {
    echo = value;
    set(key, value.replace(/,"stops":\d+/, ""));
  };
  localStorage.getItem = (key) => {
    const once = echo;
    echo = null;
    return once ?? get(key);
  };
  expect(await caught(all(setUp(false, async () => counts)))).toBeInstanceOf(StoreFault);
  expect([sealed, (stored().shipments[id] as Held).stops]).toEqual([0, undefined]);
  // With a store that keeps both, the same shipment is sealed once.
  Object.assign(localStorage, { getItem: get, setItem: set });
  expect((await all(setUp(false, async () => counts))).id).toBe(id);
  expect([sealed, stored().shipments[id]]).toEqual([1, expect.objectContaining({ stops: 4 })]);
});

test("a_dead_faucet_says_no_money_has_moved", async () => {
  const { chain, count, ground } = land();
  const dead: Ground = {
    ...ground,
    faucet: async () => {
      throw Error("503");
    },
  };
  const error = await caught(all(setUp(false, async () => dead)));
  expect(error instanceof SetupFault && error.why).toBe("faucet");
  expect(setupWords(error)).toEqual([
    "The Testnet faucet is not answering.",
    "No money has moved.",
    "Try the faucet again",
  ]);
  // The companies sign in while the faucet is asked. No account is made and no money is held.
  expect([count.signIn, count.created, chain.held()]).toEqual([8, 0, 0n]);
  // The keys are kept, so trying the faucet again goes on with the same companies.
  const keys = stored().companies;
  await all(setUp(false, async () => ground));
  expect(stored().companies).toEqual(keys);
});

test("a faucet that answered is not called silent, and accounts that were not made are not called silence", async () => {
  const { ground } = land();
  const late = await caught(all(setUp(true, async () => ({ ...ground, faucet: async () => {} }))));
  expect(setupWords(late)[0]).toBe("Stellar did not answer. That is not a refusal.");
  const failed: Ground = {
    ...ground,
    chain: { createAccounts: async () => ({ kind: "failed", why: "other" }) },
  };
  expect(setupWords(await caught(all(setUp(true, async () => failed))))).toEqual([
    "Stellar did not make the accounts.",
    "This set-up locked no money. This browser kept the companies it made.",
    "Try again",
  ]);
});

test("a_blocked_or_full_local_storage_stops_before_any_money_moves", async () => {
  const quota = () => {
    throw new DOMException("full", "QuotaExceededError");
  };
  const stores = [
    { getItem: () => null, setItem: quota, removeItem() {} },
    { getItem: () => null, setItem() {}, removeItem() {} },
    // Room for the keys, and none for a shipment.
    {
      getItem: (key: string) => held.get(key) ?? null,
      setItem: (key: string, value: string) => (value.length > 4_000 ? quota() : held.set(key, value)),
      removeItem: (key: string) => void held.delete(key),
    },
    undefined,
  ];
  for (const solo of [false, true])
    for (const store of stores) {
      put(store);
      const { count } = land();
      let reached = false;
      const error = await caught(
        all(
          setUp(solo, async () => {
            reached = true;
            throw Error("reached");
          }),
        ),
      );
      expect(error instanceof SetupFault && error.why).toBe("storage");
      expect(setupWords(error)[0]).toBe("This browser cannot keep keys.");
      expect([reached, count.faucet, count.created]).toEqual([false, 0, 0]);
    }
});

test("silence while the accounts are made is looked up, not sent again", async () => {
  const landed = land();
  silence(1, { lands: true });
  await all(setUp(true, async () => landed.ground));
  expect(landed.count.created).toBe(1);

  held.clear();
  const lost = land();
  silence(1);
  const error = await caught(all(setUp(true, async () => lost.ground)));
  expect(error instanceof SetupFault && error.why).toBe("stellar");
  expect(lost.count.created).toBe(1);
});

test("no secret is in anything the server is given", async () => {
  const { ground } = land();
  const given: string[] = [];
  const spy: Ground = {
    ...ground,
    api: (seat: Seat) =>
      new Proxy(ground.api(seat), {
        get(whole, name, self) {
          const call = Reflect.get(whole, name, self);
          return typeof call !== "function"
            ? call
            : (...args: unknown[]) => {
                given.push(JSON.stringify(args));
                return call(...args);
              };
        },
      }),
  };
  const { id } = await all(setUp(false, async () => spy));
  const { companies, shipments } = stored();
  for (const hidden of [...companies.map((c) => c.secret), shipments[id]?.box as string])
    expect(given.some((text) => text.includes(hidden))).toBe(false);
});

test("the fake build plays the companies and the shipment that Home made", async () => {
  const { ground } = land();
  const world = withCompanies(await fakeWorld(() => 1_800_000_000));
  const sample = world.seats.map((seat) => seat.signer.address);
  const { chain } = world;
  const { id } = await all(
    setUp(false, async () => ({
      ...ground,
      chain,
      api: (seat) => world.api.as(seat.signer.address),
      faucet: async (address) => chain.fund(address, 10_000n * XLM),
      exist: async (addresses) => new Set(addresses.filter((a) => chain.balance(a) > 0n)),
    })),
  );
  expect(id).not.toBe(world.id);
  // The eight are this browser's own now. Nobody made a ninth, so the sample's stands in for a new carrier.
  const secrets = stored().companies.map((company) => fakeSigner(company.secret).address);
  expect(world.seats.map((seat) => seat.signer.address)).toEqual([...secrets, sample[8]!]);
  const play = makePlay({ ...playWorld(world), kept: storeKept }, id);
  await play.ready;
  expect(play.get().next).toEqual({ press: "lock", position: 1, seat: 1 });
  expect((await play.get().press("lock", 1)).kind).toBe("ok");
  expect(chain.held()).toBe(235n * XLM);
  // Another tab has another fake ledger. It has never seen these companies, so the sample's play there.
  const other = withCompanies(await fakeWorld(() => 1_800_000_000));
  expect(other.seats.map((seat) => seat.signer.address)).toEqual(sample);
});

test("the fake build's page plays the companies that Home made, also where it was open before, and keeps the notes of its locks in the tab", async () => {
  const tab = new Map<string, string>();
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => tab.get(key) ?? null,
      setItem: (key: string, value: string) => void tab.set(key, value),
    },
  });
  const { NEXT_PUBLIC_STEED_SHIP_FAKE: fake } = process.env;
  // As in that build: the money of an address made for the order is looked up on the page's own ledger.
  process.env.NEXT_PUBLIC_STEED_SHIP_FAKE = "1";
  try {
    const world = await pageWorld();
    const { chain } = world;
    const sample = world.seats.map((seat) => seat.signer.address);
    // The sample's own shipment has its secrets where both screens look for them.
    const held = stored().shipments[world.id];
    expect(held).toMatchObject({ key: world.key, box: world.box, order: world.order, stops: 4 });
    // A private order's text says the stops too.
    expect(JSON.parse(held?.order ?? "")).toMatchObject(JSON.parse(DRAFT.orderFile));
    // The single trip is open before Home has made a company.
    const early = await pagePlay("", true);
    await early.ready;
    expect(early.get().shipment.shipper.address).toBe(sample[0] as string);
    const { ground } = land();
    const { id } = await all(
      setUp(false, async () => ({
        ...ground,
        chain,
        api: (seat) => world.api.as(seat.signer.address, seat),
        faucet: async (address) => chain.fund(address, 10_000n * XLM),
        exist: async (addresses) => new Set(addresses.filter((a) => chain.balance(a) > 0n)),
      })),
    );
    const own = stored().companies.map((company) => fakeSigner(company.secret).address);
    await early.refresh();
    expect(early.get().shipment.shipper.address).toBe(own[0] as string);
    const play = await pagePlay(id);
    await play.ready;
    expect(play.get().me.signer.address).toBe(own[0] as string);
    // Its stops sign with an address made for the order, where this build has them.
    const signs = play.get().shipment.stops.map(({ company }) => company?.address as string);
    expect(signs.map((address) => own.includes(address))).toEqual(signs.map(() => !ON.stops));
    expect((await play.get().press("lock", 1)).kind).toBe("ok");
    expect(chain.held()).toBe(235n * XLM);
    // The fake ledger ends with the tab, and so do the notes of what was locked on it.
    expect(Object.keys(JSON.parse(tab.get(FAKE_RUNS) ?? "{}")).sort()).toEqual(
      [...chain.dump().rows.keys()].sort(),
    );
    expect(stored().runs).toEqual({});
  } finally {
    Reflect.deleteProperty(globalThis, "sessionStorage");
    if (fake === undefined) delete process.env.NEXT_PUBLIC_STEED_SHIP_FAKE;
    else process.env.NEXT_PUBLIC_STEED_SHIP_FAKE = fake;
  }
});

/** The same land, where Steed's orders are private and a stop can accept with an address made for the order. */
function hidden() {
  const here = land();
  const ref = `p${"5e".repeat(16)}`;
  const { rows, names } = here.api.dump();
  const asked: [string, string | undefined][] = [];
  const paid: { by: string; to: string[]; each: bigint }[] = [];
  const ground: Ground = {
    ...here.ground,
    chain: {
      async createAccounts(payer, addresses, each) {
        paid.push({ by: payer.address, to: [...addresses], each });
        return here.ground.chain.createAccounts(payer, addresses, each);
      },
    },
    api(seat) {
      const api = here.ground.api(seat);
      return {
        ...api,
        async create(...given) {
          const made = await api.create(...given);
          for (const row of rows) if (row.id === made.id) row.id = ref;
          return { ...made, id: ref };
        },
        async accept(token, as) {
          const { id } = await api.accept(token);
          const row = rows.find((r) => r.id === id)!;
          const { slot } = row.invites.find((invite) => invite.token === token)!;
          asked.push([slot, as]);
          const stop = row.stops[Number(slot.slice(5))];
          if (as !== "made" || !stop) return { id };
          const company = seat.signer.address;
          const made = await makeStop(
            { seat, ref: id, slot, round: 1, name: seat.name, secret: "5a".repeat(32), had: null },
            { origin: () => "http://localhost:4310", passkeyFor: () => undefined },
          );
          const { address, kept } = made;
          browserShelf.change((book) => {
            const taken = { company, slot, round: 1, seat: "5a".repeat(32), address, kept, page: null };
            book.taken[id] = [...(book.taken[id] ?? []), taken];
          });
          names.set(address, seat.name);
          stop.company = address;
          return { id };
        },
      };
    },
  };
  return { ...here, ground, ref, rows, asked, paid };
}
const withStops = async (work: () => Promise<void>, stops = true) => {
  const was = { ...ON };
  Object.assign(ON, { stops });
  try {
    await work();
  } finally {
    Object.assign(ON, was);
  }
};

test("the companies of the demo accept their stops with addresses made for the order, and the shipper opens them", () =>
  withStops(async () => {
    const { chain, ground, ref, rows, asked, paid } = hidden();
    const { id, rows: told } = await all(setUp(false, async () => ground));
    expect(id).toBe(ref);
    expect(steps(told, "accepted")).toEqual([2, 3, 4, 5, 6, 7, 8]);
    expect(asked.sort()).toEqual([
      ["carrier:1", "usual"],
      ["carrier:2", "usual"],
      ["carrier:3", "usual"],
      ["stop:0", "made"],
      ["stop:1", "made"],
      ["stop:2", "made"],
      ["stop:3", "made"],
    ]);
    const row = rows.find((r) => r.id === ref)!;
    const stops = row.stops.map(({ company }) => company as string);
    const eight = browserSeats(fakeSigner).map(({ signer }) => signer.address);
    expect(stops.some((address) => eight.includes(address))).toBe(false);
    // One transaction for the seven companies, and one for the four made addresses.
    expect(paid.map(({ by, to, each }) => [by, to.length, each])).toEqual([
      [shipperOf(), 7, 50n * XLM],
      [shipperOf(), 4, 2n * XLM],
    ]);
    expect(paid[1]?.to.sort()).toEqual([...stops].sort());
    expect(stops.map((address) => chain.balance(address))).toEqual(stops.map(() => 2n * XLM));
    // The id is made of the addresses that sign.
    const { key, order, sealed } = stored().shipments[ref] as Held & { sealed: string };
    const text = new TextEncoder().encode(order);
    const ends = { origin: stops[0] as string, destination: stops[3] as string };
    expect(sealed).toBe(shipmentId({ key, sponsor: shipperOf(), ...ends, orderHash: orderHash(text) }));
    expect(row.shipmentId).toBe(sealed);
    // A second press goes on with the same order and pays nobody again.
    expect((await all(setUp(false, async () => ground))).id).toBe(ref);
    expect(paid).toHaveLength(2);
  }));

test("without made addresses the demo's stops accept with their usual ones", () =>
  withStops(async () => {
    const { ground, asked, paid } = hidden();
    await all(setUp(false, async () => ground));
    expect(new Set(asked.map(([, as]) => as))).toEqual(new Set(["usual"]));
    expect(paid).toHaveLength(1);
  }, false));

test("a server that puts another address at a stop, and calls it ours, stops the set-up before the seal", () =>
  withStops(async () => {
    const { ground, rows, ref } = hidden();
    const lying: Ground = {
      ...ground,
      api: (seat) => ({
        ...ground.api(seat),
        async get(id) {
          const shipment = await ground.api(seat).get(id);
          const hub = shipment.stops[1];
          const usual = browserSeats(fakeSigner).find(({ n }) => n === 6)?.signer.address;
          if (hub?.company)
            hub.company = { address: fakeSigner("ee".repeat(32)).address, name: "", usual };
          return shipment;
        },
      }),
    };
    const fault = await caught(all(setUp(false, async () => lying)));
    expect((fault as ShipFault).code).toBe("STALE_REVISION");
    expect(rows.find((row) => row.id === ref)?.shipmentId).toBeNull();
    expect(stored().shipments[ref]).not.toHaveProperty("sealed");
  }));

test("made addresses that nobody could open do not stop the set-up: the lock looks at their money again", () =>
  withStops(async () => {
    const { ground, ref, paid } = hidden();
    const poor: Ground = {
      ...ground,
      chain: {
        createAccounts: (payer, addresses, each) =>
          paid.length
            ? Promise.resolve({ kind: "failed", why: "other" })
            : ground.chain.createAccounts(payer, addresses, each),
      },
    };
    expect((await all(setUp(false, async () => poor))).id).toBe(ref);
  }));
