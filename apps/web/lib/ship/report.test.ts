import { expect, test } from "bun:test";
import { parseReport } from "@steed/sdk/shipment";
import type { Answer, Signer } from "@steed/sdk/waybill-types";
import { Keypair } from "@stellar/stellar-sdk";
import { fakePlay, fakeWorld } from "./fake";
import { countFiled, type Entry, fileReport, signForBox, unsavedWords } from "./report";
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
  /** What the sign screen does for one trip, as its receiver. */
  async function sign(
    position: number,
    receiver: number,
    entry: Entry = clean,
    over: Partial<Over> = {},
  ) {
    const me = seat(receiver);
    const api = made.api.as(me.signer.address);
    const view = () => api.get(made.id);
    const trip = (await view()).trips.find((t) => t.position === position)!;
    const signer = over.signer ?? me.signer;
    const file = async () =>
      fileReport({ api, shipmentId: made.id, trip, signer, expected: 400, entry, time: now });
    return signForBox({
      chainTime: () => made.chain.time(),
      device: over.device ?? now,
      deliver: () => play.get().press("deliver", position),
      file,
    });
  }
  return { made, play, seat, press, wait, sign, now: () => now };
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
  const trip = view.trips.find((t) => t.position === 2)!;
  await fileReport({
    api,
    shipmentId: w.made.id,
    trip,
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
    words: "You closed the wallet. Your count was not signed.",
  });
  const api = w.made.api.as(me.address);
  const trip = (await api.get(w.made.id)).trips.find((t) => t.position === 2)!;
  expect(trip.deliveredAt).not.toBeNull();
  await fileReport({
    api,
    shipmentId: w.made.id,
    trip,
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
  const trip = (await api.get(w.made.id)).trips.find((t) => t.position === 3)!;
  const carrier = w.seat(carrier3).signer.address;
  const shipper = w.seat(1).signer.address;
  const held = w.made.chain.held();
  await fileReport({
    api,
    shipmentId: w.made.id,
    trip,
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
      trip: (await view()).trip,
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
