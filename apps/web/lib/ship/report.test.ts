import { expect, test } from "bun:test";
import { AccountError } from "@steed/accounts/protocol";
import { parseReport } from "@steed/sdk/shipment";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { Answer, Signer, WaybillTerms } from "@steed/sdk/waybill-types";
import { Keypair } from "@stellar/stellar-sdk";
import { type Held, NOT_THE_LEDGER } from "./agreed";
import { fakePlay, fakeWorld } from "./fake";
import { perPress, StopFault, type StopSigner } from "./private/stop";
import { pressFault } from "./private/words";
import {
  countFiled,
  deliverBox,
  type Entry,
  fileReport,
  NotTheLedger,
  type OnLedger,
  onLedger,
  signForBox,
  unsavedWords,
} from "./report";
import { ownOf } from "./session";
import { ShipFault } from "./types";

const XLM = 10_000_000n;
async function world() {
  let now = 1800000000;
  const made = await fakeWorld(() => now);
  const play = fakePlay(made, made.id);
  await play.ready;
  const seat = (n: number) => made.seats[n - 1]!;
  const press = async (p: Parameters<ReturnType<typeof play.get>["press"]>[0], position: number) =>
    expect((await play.get().press(p, position)).kind).toBe("ok");
  const wait = (seconds: number) => {
    now += seconds;
  };
  /** What this browser holds of the shipment, as the page's session has it. */
  const session = {
    chain: made.chain,
    waybillId: made.chain.waybillId,
    own: (id: string, shipment: Shipment, trip: Trip) =>
      ownOf(
        {
          shipments: { [made.id]: made.kept.shipment(made.id) as Held },
          runs: made.kept.runs(),
          made: [],
        },
        id,
        shipment,
        trip,
      ),
  };
  /** The trip as the server tells it, beside the ledger's waybill. */
  async function read(position: number, shipment: Shipment): Promise<OnLedger> {
    const found = await onLedger(
      session,
      made.id,
      shipment,
      shipment.trips.find((t) => t.position === position)!,
    );
    if (found.kind !== "ok") throw Error("The fake ledger did not answer.");
    return found.value;
  }
  /** What the sign screen does for one trip, as its receiver. */
  async function sign(
    position: number,
    receiver: number,
    entry: Entry = clean,
    over: Partial<Over> = {},
  ) {
    const me = seat(receiver);
    const api = made.api.as(me.signer.address);
    const ledger = await read(position, await api.get(made.id));
    const signer = over.signer ?? me.signer;
    const file = async () =>
      fileReport({ api, shipmentId: made.id, ledger, signer, expected: 400, entry, time: now });
    return signForBox({
      chainTime: () => made.chain.time(),
      device: over.device ?? now,
      deliver: () => deliverBox(made.chain, ledger, signer),
      file,
    });
  }
  return { made, play, seat, press, wait, read, sign, now: () => now };
}
type Over = { device: number; signer: Signer };
const clean = { how: "intact" as const, counted: 400, note: "" };
const broken = { how: "opened" as const, counted: 380, note: "The seal was broken. 20 vials cracked." };
const [hub, depot, clinic] = [6, 7, 8];
const [carrier2, carrier3] = [3, 4];

async function toTripTwo() {
  const w = await world();
  await w.press("lock", 1);
  await w.press("pickup", 1);
  w.wait(15);
  expect(await w.sign(1, hub)).toMatchObject({ step: "done" });
  await w.press("pickup", 2);
  w.wait(15);
  return w;
}

test("a report with Opened verifies and moves no money", async () => {
  const w = await toTripTwo();
  const carrier = w.seat(carrier2).signer.address;
  const before = w.made.chain.balance(carrier);
  expect(await w.sign(2, depot, broken)).toMatchObject({ step: "done" });
  expect(w.made.chain.balance(carrier) - before).toBe(70n * XLM);

  const api = w.made.api.as(w.seat(depot).signer.address);
  const view = await api.get(w.made.id);
  const report = view.reports.find((r) => r.signer.address === w.seat(depot).signer.address)!;
  const fields = parseReport(report.text)!;
  expect(fields).toMatchObject({ condition: "opened", expected: 400, counted: 380, role: "receiver" });
  const signature = Buffer.from(report.signature, "base64");
  expect(Keypair.fromPublicKey(fields.stop).verifyMessage(report.text, signature)).toBeTrue();
  expect(report.note).toBe(broken.note);

  const [held, balance, sent] = [
    w.made.chain.held(),
    w.made.chain.balance(carrier),
    w.made.chain.sent.length,
  ];
  await fileReport({
    api,
    shipmentId: w.made.id,
    ledger: await w.read(2, view),
    signer: w.seat(depot).signer,
    expected: 400,
    entry: { ...broken, counted: 379 },
    time: w.now(),
  });
  expect(w.made.chain.held()).toBe(held);
  expect(w.made.chain.balance(carrier)).toBe(balance);
  expect(w.made.chain.sent.length).toBe(sent);
  expect((await api.get(w.made.id)).trips.find((t) => t.position === 2)!.status).toBe("delivered");
});

test("when the second signature fails, the count is asked for again and nothing is paid twice", async () => {
  const w = await toTripTwo();
  const me = w.seat(depot).signer;
  const closed = {
    ...me,
    message: async () => {
      throw Error("closed");
    },
  };
  expect(await w.sign(2, depot, broken, { signer: closed })).toEqual({
    step: "unsaved",
    words: "The signing prompt was closed. Your count was not signed.",
  });
  const api = w.made.api.as(me.address);
  const trip = (await api.get(w.made.id)).trips.find((t) => t.position === 2)!;
  expect(trip.deliveredAt).not.toBeNull();
  await fileReport({
    api,
    shipmentId: w.made.id,
    ledger: await w.read(2, await api.get(w.made.id)),
    signer: me,
    expected: 400,
    entry: broken,
    time: w.now(),
  });
  expect(w.made.chain.sent.filter((act) => act.kind === "deliver")).toHaveLength(2);
  expect((await api.get(w.made.id)).reports.filter((r) => r.waybillId === trip.waybillId)).toHaveLength(
    1,
  );
});

test("a wrong device clock is caught before signing", async () => {
  const w = await toTripTwo();
  let asked = 0;
  const me = w.seat(depot).signer;
  const signer: Signer = {
    ...me,
    message: (words) => {
      asked++;
      return me.message(words);
    },
  };
  const sent = w.made.chain.sent.length;
  for (const device of [w.now() + 3600, w.now() - 3600])
    expect(await w.sign(2, depot, clean, { signer, device })).toEqual({
      step: "stopped",
      words: "Your clock is more than 10 minutes off. Set it, then sign the count again.",
    });
  expect(asked).toBe(0);
  expect(w.made.chain.sent.length).toBe(sent);
});

test("refused at the clinic: the carrier keeps 5 and 35 comes back after the deadline", async () => {
  const w = await toTripTwo();
  expect(await w.sign(2, depot)).toMatchObject({ step: "done" });
  await w.press("pickup", 3);
  w.wait(15);
  const me = w.seat(clinic).signer;
  const api = w.made.api.as(me.address);
  const carrier = w.seat(carrier3).signer.address;
  const shipper = w.seat(1).signer.address;
  const held = w.made.chain.held();
  await fileReport({
    api,
    shipmentId: w.made.id,
    ledger: await w.read(3, await api.get(w.made.id)),
    signer: me,
    expected: 400,
    entry: { how: "refused", counted: 0, note: "" },
    time: w.now(),
  });
  expect(w.made.chain.held()).toBe(held);
  const before = w.made.chain.balance(shipper);
  w.wait(3000);
  await w.press("refund", 3);
  expect(w.made.chain.balance(carrier)).toBe(5n * XLM);
  expect(w.made.chain.balance(shipper) - before).toBe(35n * XLM);
});

test("what the server says about a report is said in words", () => {
  const say = (status: number) => unsavedWords(new ShipFault(status, "X", ""), "count");
  expect(say(422)).toBe("The count did not check, so it was not saved. Sign it again.");
  expect(unsavedWords(new ShipFault(422, "X", ""), "report")).toBe(
    "The report did not check, so it was not saved. Nothing else changed.",
  );
  expect(say(429)).toBe("You have filed 4 reports on this trip. That is the limit.");
  expect(say(403)).toBe("Only the two stops on this trip can report on it.");
  expect(unsavedWords(new TypeError("fetch"), "count")).toBe("Needs a connection");
  // The server's own words for these two are about the earlier demos.
  expect(unsavedWords(new ShipFault(409, "SOURCE_MISMATCH", "Use the evidence source."), "count")).toBe(
    "This trip changed. Load the page again. Nothing was saved.",
  );
  expect(unsavedWords(new ShipFault(503, "PENDING_CHAIN", "Checking."), "report")).toBe(
    "Stellar did not answer, so nothing was saved. Try again.",
  );
});

test("a wallet that did not sign says why", async () => {
  const w = await toTripTwo();
  const me = w.seat(depot).signer;
  const api = w.made.api.as(me.address);
  const ledger = await w.read(2, await api.get(w.made.id));
  const said = async (cause: Error, what: "count" | "report") => {
    const signer = { ...me, message: () => Promise.reject(cause) };
    const error = await fileReport({
      api,
      shipmentId: w.made.id,
      ledger,
      signer,
      expected: 400,
      entry: clean,
      time: w.now(),
    }).catch((e: unknown) => e);
    return unsavedWords(error, what);
  };
  expect(await said(new AccountError("ACCOUNT_CHANGED"), "report")).toBe(
    "Your wallet is on another account. Choose the account you connected, or connect again. Nothing was sent.",
  );
  // The delivery was sent before the count, so the words are only about the count.
  expect(await said(new AccountError("ACCOUNT_CHANGED"), "count")).toBe(
    "Your wallet is on another account. Choose the account you connected, or connect again. Your count was not signed.",
  );
  expect(await said(new AccountError("WRONG_NETWORK"), "count")).toBe(
    "Your wallet is on another network. Switch it to Stellar Testnet. Your count was not signed.",
  );
  // These words name nothing that was sent or signed, so the count is added.
  expect(await said(new AccountError("WALLET_UNAVAILABLE"), "count")).toBe(
    "No Stellar wallet was found in this browser. Install one, or start without a wallet. Your count was not signed.",
  );
  for (const cause of [new AccountError("CANCELLED"), Error("x")]) {
    expect(await said(cause, "count")).toBe("The signing prompt was closed. Your count was not signed.");
    expect(await said(cause, "report")).toBe("The signing prompt was closed. Nothing was signed.");
  }
});

test("only the receiver's key signs for a box, and only for a box on its way", async () => {
  const w = await toTripTwo();
  const { chain, api, id } = w.made;
  const sent = chain.sent.length;
  const view = await api.as(w.seat(depot).signer.address).get(id);
  const giver = deliverBox(chain, await w.read(2, view), w.seat(hub).signer);
  expect(await giver.catch((e: unknown) => e)).toBeInstanceOf(NotTheLedger);
  // Trip 3 is locked and nobody has picked it up.
  const open = await w.read(3, view);
  expect(open.w.state).toBe("Open");
  expect(await deliverBox(chain, open, w.seat(clinic).signer)).toEqual({ kind: "failed", why: "other" });
  expect(chain.sent.length).toBe(sent);
});

test("only a count filed after the delivery is the stop's count", async () => {
  const w = await toTripTwo();
  const me = w.seat(depot).signer;
  const api = w.made.api.as(me.address);
  const view = async () => {
    const shipment = await api.get(w.made.id);
    return { shipment, trip: shipment.trips.find((t) => t.position === 2)! };
  };
  const file = async (entry: Entry) =>
    fileReport({
      api,
      shipmentId: w.made.id,
      ledger: await w.read(2, (await view()).shipment),
      signer: me,
      expected: 400,
      entry,
      time: w.now(),
    });
  const mine = async () => {
    const { shipment, trip } = await view();
    return countFiled(shipment.reports, trip, me.address);
  };
  await file({ how: "damaged", counted: 400, note: "Filed while the box was on the road." });
  expect(await mine()).toBeUndefined();
  w.wait(5);
  await w.press("deliver", 2);
  expect(await mine()).toBeUndefined();
  await file({ how: "refused", counted: 0, note: "" });
  expect(await mine()).toBeUndefined();
  await file(broken);
  expect((await mine())?.text).toContain("Condition opened");
});

/** What signForBox did, in order, against a delivery and a ledger clock that answer as told. */
async function order(delivered: Answer<null>, time: Answer<{ ledger: number; at: number }>) {
  const calls: string[] = [];
  const signed = await signForBox({
    chainTime: async () => {
      calls.push("time");
      return time;
    },
    device: 1800000000,
    deliver: async () => {
      await Promise.resolve();
      calls.push("delivered");
      return delivered;
    },
    file: async () => {
      calls.push("file");
    },
  });
  return { calls, step: signed.step };
}
test("a key that a device has to open is asked for once in a press, after every check", async () => {
  const w = await toTripTwo();
  const { signer } = w.seat(depot);
  const own = { asked: 0 };
  const never = () => Promise.reject(Error("The key is locked."));
  const locked = (open: () => Promise<Signer>): StopSigner => ({
    address: signer.address,
    message: never,
    authorize: never,
    transaction: never,
    async open() {
      own.asked++;
      return open();
    },
  });
  const press = (kind: StopFault["kind"] | null) =>
    w.sign(2, depot, clean, {
      signer: perPress(
        locked(async () => {
          if (kind) throw new StopFault(kind);
          return signer;
        }),
      ),
    });
  expect(await press("closed")).toEqual({ step: "stopped", words: pressFault.closed.join(" ") });
  const shipment = await w.made.api.as(signer.address).get(w.made.id);
  expect((await w.read(2, shipment)).w.delivered_at).toBe(0);
  expect(own.asked).toBe(1);
  // The clock is wrong, so nobody is asked.
  expect(
    await w.sign(2, depot, clean, { signer: perPress(locked(async () => signer)), device: 1 }),
  ).toMatchObject({ step: "stopped" });
  expect(own.asked).toBe(1);
  expect(await press(null)).toEqual({ step: "done" });
  expect(own.asked).toBe(2);
});
const ledger = { kind: "ok", value: { ledger: 1, at: 1800000000 }, hash: "" } as const;
const landed = { kind: "ok", value: null, hash: "" } as const;

test("the delivery lands before the count is signed", async () => {
  expect(await order(landed, ledger)).toEqual({ calls: ["time", "delivered", "file"], step: "done" });
});

test("a delivery that is refused, silent or failed signs no count", async () => {
  for (const answer of [
    { kind: "refused", code: 306 },
    { kind: "silent", why: "timeout", hash: "ab" },
    { kind: "failed", why: "wallet" },
  ] as Answer<null>[])
    expect(await order(answer, ledger)).toEqual({
      calls: ["time", "delivered"],
      step: "undelivered",
    });
});

test("with no ledger time nothing is signed", async () => {
  expect(await order(landed, { kind: "silent", why: "down" })).toEqual({
    calls: ["time"],
    step: "stopped",
  });
});

/** Trip 2 on the road, a server that tells it wrong, and a key that counts what it is asked to sign. */
async function lied(lie: (shipment: Shipment, w: Awaited<ReturnType<typeof toTripTwo>>) => unknown) {
  const w = await toTripTwo();
  const { api: as, chain, id } = w.made;
  const me = w.seat(depot).signer;
  let asked = 0;
  const count =
    <T extends unknown[], R>(sign: (...given: T) => R) =>
    (...given: T) => {
      asked++;
      return sign(...given);
    };
  const signer: Signer = {
    address: me.address,
    message: count(me.message),
    authorize: count(me.authorize),
    transaction: count(me.transaction),
  };
  const shipment = structuredClone(await as.as(me.address).get(id));
  await lie(shipment, w);
  const before = [chain.sent.length, chain.held()];
  let filed = 0;
  const api = {
    ...as.as(me.address),
    report: async () => {
      filed++;
      throw Error("Nothing may be filed.");
    },
  };
  const words: string[] = [];
  const file = async () =>
    fileReport({
      api,
      shipmentId: id,
      ledger: await w.read(2, shipment),
      signer,
      expected: 400,
      entry: clean,
      time: w.now(),
    });
  const signed = await signForBox({
    chainTime: () => chain.time(),
    device: w.now(),
    deliver: async () => deliverBox(chain, await w.read(2, shipment), signer),
    file,
  });
  if (signed.step !== "done") words.push(signed.words);
  await file().catch((error: unknown) => words.push(unsavedWords(error, "report")));
  return { words, asked, filed, moved: [chain.sent.length, chain.held()].join() !== before.join() };
}
const nothing = { words: [NOT_THE_LEDGER, NOT_THE_LEDGER], asked: 0, filed: 0, moved: false };
const second = (shipment: Shipment) => shipment.trips.find((t) => t.position === 2)!;

test("a server that lies about a trip gets no delivery and no signed count", async () => {
  // The same companies, fees and times. Only the nonce of this browser's key tells the two apart.
  const swapWaybill = async (s: Shipment, w: Awaited<ReturnType<typeof toTripTwo>>) => {
    const { chain } = w.made;
    const read = await chain.read([second(s).waybillId!]);
    const real = read.kind === "ok" ? read.value[0]!.terms : null;
    const terms: WaybillTerms = {
      ...real!,
      nonce: "77".repeat(32),
      pickup_by: BigInt(w.now() + 600),
      deliver_by: BigInt(w.now() + 1200),
    };
    const sent = await chain.send({ kind: "open", terms }, { payer: w.seat(1).signer, signers: [] });
    expect(sent.kind).toBe("ok");
    second(s).waybillId = chain.waybillId(terms);
  };
  const lies: Record<string, Parameters<typeof lied>[0]> = {
    "another carrier address": (s, w) => {
      second(s).carrier!.address = w.seat(carrier3).signer.address;
    },
    "a higher fee": (s) => {
      second(s).terms.deliveryFee = String(700n * XLM);
    },
    "a swapped stop": (s) => {
      const trip = second(s);
      [trip.giver, trip.receiver] = [trip.receiver, trip.giver];
    },
    "a changed order": (s) => {
      s.goods[0]!.quantity = 40;
    },
    "another shipper": (s, w) => {
      s.shipper.address = w.seat(clinic).signer.address;
    },
    "another trip's waybill": async (s, w) => {
      const whole = await w.made.api.as(w.seat(1).signer.address).get(w.made.id);
      second(s).waybillId = whole.trips[0]!.waybillId;
    },
    "a waybill that is not there": (s) => {
      second(s).waybillId = "ab".repeat(32);
    },
    "a waybill id of another real shipment": swapWaybill,
    // The id in the answer must not choose which of this browser's keys the waybill is held against.
    "another shipment id together with the waybill id": async (s, w) => {
      await swapWaybill(s, w);
      s.id = "another";
    },
  };
  for (const [name, lie] of Object.entries(lies))
    expect([name, await lied(lie)]).toEqual([name, nothing]);
});

test("an honest server gets both", async () => {
  // The same path with no lie: the delivery lands, and only the stand-in server turns the count away.
  expect(await lied(() => {})).toMatchObject({ moved: true, filed: 2 });
});

test("a delivery that lands and loses its answer is looked up, and a second press sends nothing", async () => {
  const w = await toTripTwo();
  const me = w.seat(depot).signer;
  const api = w.made.api.as(me.address);
  const { chain } = w.made;
  const before = await w.read(2, await api.get(w.made.id));
  const lost = {
    ...chain,
    send: async (...given: Parameters<typeof chain.send>) => {
      await chain.send(...given);
      return { kind: "silent", why: "timeout", hash: "ab" } as const;
    },
  };
  expect((await deliverBox(lost, before, me)).kind).toBe("ok");
  const sent = chain.sent.length;
  expect((await deliverBox(chain, await w.read(2, await api.get(w.made.id)), me)).kind).toBe("ok");
  expect(chain.sent.length).toBe(sent);
});

test("a delivery with no answer that did not land is still no refusal", async () => {
  const w = await toTripTwo();
  const me = w.seat(depot).signer;
  const { chain } = w.made;
  const silent = { kind: "silent", why: "down" } as const;
  const ledger = await w.read(2, await w.made.api.as(me.address).get(w.made.id));
  expect(await deliverBox({ ...chain, send: async () => silent }, ledger, me)).toEqual(silent);
});
