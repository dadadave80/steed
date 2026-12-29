import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  loggerSeed,
  moneyOf,
  parseReport,
  type ReportFields,
  readToken,
  reportText,
  shipmentId,
  tripNonce,
} from "@steed/sdk/shipment";
import type { Trip } from "@steed/sdk/shipment-wire";
import type { Act, Answer, Filing, WaybillTerms } from "@steed/sdk/waybill-types";
import { Keypair } from "@stellar/stellar-sdk";
import { Glob } from "bun";
import { fakeApi, fakeChain, fakePlay, fakeSigner, fakeWorld, silence, storedWorld } from "./fake";
import { EXAMPLE_LINK, FIRST_ROUTE, RELEASE } from "./release";
import {
  DRAFT,
  ENDINGS,
  EXAMPLE,
  ORDER_FILE,
  PLAY,
  SEATS,
  SHIPMENT,
  START,
  STOPS,
  TRIPS,
} from "./sample";
import { ShipFault } from "./types";
import { answerWords, STATE_WORDS, sealWords, statusTone, statusWords, type Tone, xlm } from "./words";

// The protocol's vectors live with the SDK's tests. They are read when the test runs, because the hosted
// build checks this file's types without that folder.
type Vectors = {
  contract: { address: string };
  parties: Record<
    "shipper" | "factory" | "hub" | "depot" | "clinic" | "carrier1" | "carrier2" | "carrier3",
    { seed: string; address: string }
  >;
  shipment: { key: string; box_secret_simulated_logger: string };
  trips: {
    waybill_id: string;
    terms: Record<"nonce" | "sponsor" | "carrier" | "giver" | "receiver" | "logger", string> &
      Record<"pickup_fee" | "delivery_fee" | "bonus", string> &
      Record<"pickup_by" | "deliver_by" | "prove_secs", number>;
  }[];
};
const v: Vectors = await Bun.file(
  `${import.meta.dir}/../../../../packages/sdk/test/fixtures/shipment-vectors.json`,
).json();

const XLM = 10_000_000n;
const party = (name: keyof Vectors["parties"]) => fakeSigner(v.parties[name].seed);
const shipper = party("shipper");
const factory = party("factory");
const hub = party("hub");
const depot = party("depot");
const clinic = party("clinic");
const carrier1 = party("carrier1");
const carrier2 = party("carrier2");
const carrier3 = party("carrier3");
const stranger = fakeSigner("77".repeat(32));

function termsOf(n: number): WaybillTerms {
  const t = v.trips[n]!.terms;
  return {
    ...t,
    pickup_fee: BigInt(t.pickup_fee),
    delivery_fee: BigInt(t.delivery_fee),
    bonus: BigInt(t.bonus),
    pickup_by: BigInt(t.pickup_by),
    deliver_by: BigInt(t.deliver_by),
  };
}
const filing = (cold: boolean, mark = "aa"): Filing => ({
  root: mark.repeat(32),
  signature: mark.repeat(64),
  cold,
  binding: mark.repeat(32),
  proof: mark.repeat(256),
});
function world(contract = v.contract.address) {
  let now = START;
  const chain = fakeChain(() => now, contract);
  chain.fund(shipper.address, 10_000n * XLM);
  const at = (seconds: number) => {
    now = START + seconds;
  };
  return { chain, at };
}
const code = (answer: Answer<unknown>) => (answer.kind === "refused" ? answer.code : answer.kind);
const terms = termsOf(0);
const id = v.trips[0]!.waybill_id;
const open: Act = { kind: "open", terms };
const byShipper = { payer: shipper, signers: [] };
const byPickup = { payer: carrier1, signers: [factory] };
const byHub = { payer: hub, signers: [] };

test("the fake's waybill id is the contract's", () => {
  const { chain } = world();
  for (const trip of v.trips)
    expect(chain.waybillId(termsOf(v.trips.indexOf(trip)))).toBe(trip.waybill_id);
  expect(fakeChain(() => START).waybillId(terms)).not.toBe(id); // another contract, another id
});

test("the fake refuses what the contract refuses", async () => {
  const { chain, at } = world();
  expect(code(await chain.send({ kind: "open", terms: { ...terms, bonus: 0n } }, byShipper))).toBe(301);
  expect(code(await chain.send(open, byShipper))).toBe("ok");
  expect(code(await chain.send(open, byShipper))).toBe(302);
  expect(code(await chain.send({ kind: "pickup", id: "00".repeat(32) }, byPickup))).toBe(303);
  expect(code(await chain.send({ kind: "deliver", id }, byHub))).toBe(304);
  at(600);
  expect(code(await chain.send({ kind: "pickup", id }, byPickup))).toBe(305);
  at(100);
  expect(code(await chain.send({ kind: "pickup", id }, byPickup))).toBe("ok");
  at(114);
  expect(code(await chain.send({ kind: "deliver", id }, byHub))).toBe(306);
  at(115);
  expect(code(await chain.send({ kind: "deliver", id }, byHub))).toBe("ok");
  chain.truth(id, filing(false));
  expect(code(await chain.send({ kind: "prove", id, ...filing(false), cold: true }, byHub))).toBe(307);
  expect(chain.held()).toBe(20n * XLM);
  expect(chain.sent.length).toBe(10);
});

test("every way the terms can be wrong is 301", async () => {
  const { chain } = world();
  const wrong: Partial<WaybillTerms>[] = [
    { delivery_fee: 0n },
    { bonus: 0n },
    { carrier: terms.sponsor },
    { carrier: terms.giver },
    { carrier: terms.receiver },
    { pickup_by: BigInt(START) },
    { deliver_by: terms.pickup_by },
    { deliver_by: BigInt(START + 14 * 86_400 + 1) },
    { deliver_by: terms.pickup_by + 59n },
    { prove_secs: 59 },
    { prove_secs: 86_401 },
  ];
  for (const change of wrong)
    expect(
      code(await chain.send({ kind: "open", terms: { ...terms, ...change } }, byShipper)),
      JSON.stringify(Object.keys(change)),
    ).toBe(301);
  for (const fine of [
    { pickup_fee: 0n },
    { bonus: 1n },
    { deliver_by: terms.pickup_by + 60n },
    { prove_secs: 60 },
  ])
    expect(code(await chain.send({ kind: "open", terms: { ...terms, ...fine } }, byShipper))).toBe("ok");
});

test("the fake pays each step as the contract does", async () => {
  const { chain, at } = world();
  const landed = await chain.send(open, byShipper);
  expect(
    landed.kind === "ok" && /^[a-f0-9]{64}$/.test(landed.value.hash) && landed.value.at === START,
  ).toBe(true);
  expect([chain.held(), chain.balance(shipper.address)]).toEqual([80n * XLM, 9_920n * XLM]);
  expect(await chain.read([id, "11".repeat(32)])).toEqual({
    kind: "ok",
    value: [{ id, terms, state: "Open", picked_at: 0, delivered_at: 0, closed_at: 0, root: null }, null],
  });
  expect(await chain.opened(shipper.address)).toEqual({
    kind: "ok",
    value: { ids: [id], complete: true },
  });
  at(250);
  await chain.send({ kind: "pickup", id }, byPickup);
  expect([chain.held(), chain.balance(carrier1.address)]).toEqual([70n * XLM, 10n * XLM]);
  at(395);
  await chain.send({ kind: "deliver", id }, byHub);
  expect([chain.held(), chain.balance(carrier1.address)]).toEqual([20n * XLM, 60n * XLM]);
  // Two lies, then the truth. A lie leaves the last 20 where it is.
  const truth = filing(false);
  chain.truth(id, truth);
  const asked = await chain.ask({ kind: "prove", id, ...truth });
  expect(asked.kind).toBe("ok");
  const limits = asked.kind === "ok" ? asked.value.limits : "";
  expect(code(await chain.ask({ kind: "prove", id, ...truth, cold: true }))).toBe(307);
  expect(
    (await chain.recordRefusal({ kind: "prove", id, ...truth, cold: true }, { payer: carrier1, limits }))
      .kind,
  ).toBe("ok");
  expect(code(await chain.send({ kind: "prove", id, ...truth, proof: "bb".repeat(256) }, byHub))).toBe(
    307,
  );
  expect(await chain.send({ kind: "prove", id, ...filing(true, "cc") }, byHub)).toEqual({
    kind: "failed",
    why: "signature",
  });
  expect(chain.held()).toBe(20n * XLM);
  at(410);
  expect(code(await chain.send({ kind: "prove", id, ...truth }, byHub))).toBe("ok");
  expect([chain.held(), chain.balance(carrier1.address), chain.balance(shipper.address)]).toEqual([
    0n,
    60n * XLM,
    9_940n * XLM,
  ]);
  const read = await chain.read([id]);
  expect(read.kind === "ok" && read.value[0]).toMatchObject({
    state: "Warm",
    picked_at: START + 250,
    delivered_at: START + 395,
    closed_at: START + 410,
    root: truth.root,
  });
  expect(code(await chain.send({ kind: "refund", id }, byShipper))).toBe(304);
});

test("a refund follows the contract's three deadlines", async () => {
  const { chain, at } = world();
  const [a, b, c] = [0, 1, 2].map(termsOf) as [WaybillTerms, WaybillTerms, WaybillTerms];
  const [ida, idb, idc] = [0, 1, 2].map((n) => v.trips[n]!.waybill_id) as [string, string, string];
  for (const t of [a, b, c]) await chain.send({ kind: "open", terms: t }, byShipper);
  expect(chain.held()).toBe(235n * XLM);
  // Open, before the deadline: only the shipper may withdraw.
  expect(await chain.send({ kind: "refund", id: idc }, { payer: stranger, signers: [] })).toEqual({
    kind: "failed",
    why: "signature",
  });
  expect(code(await chain.send({ kind: "refund", id: idc }, byShipper))).toBe("ok");
  at(100);
  await chain.send({ kind: "pickup", id: ida }, byPickup);
  await chain.send({ kind: "pickup", id: idb }, { payer: carrier2, signers: [hub] });
  expect(code(await chain.send({ kind: "refund", id: ida }, byShipper))).toBe(306);
  at(200);
  await chain.send({ kind: "deliver", id: ida }, byHub);
  at(499);
  expect(code(await chain.ask({ kind: "refund", id: ida }))).toBe(306);
  at(500);
  expect(code(await chain.send({ kind: "prove", id: ida, ...filing(true) }, byHub))).toBe(305);
  expect(code(await chain.send({ kind: "refund", id: ida }, { payer: stranger, signers: [] }))).toBe(
    "ok",
  );
  at(2100);
  expect(code(await chain.send({ kind: "deliver", id: idb }, { payer: depot, signers: [] }))).toBe(305);
  expect(code(await chain.send({ kind: "refund", id: idb }, { payer: stranger, signers: [] }))).toBe(
    "ok",
  );
  expect(chain.held()).toBe(0n);
  expect([carrier1, carrier2, carrier3].map((c) => chain.balance(c.address))).toEqual([
    60n * XLM,
    15n * XLM,
    0n,
  ]);
  expect(chain.balance(shipper.address)).toBe(10_000n * XLM - 75n * XLM);
  const trips = (await chain.read([ida, idb, idc])) as Extract<Answer<unknown>, { kind: "ok" }> & {
    value: { closed_at: number }[];
  };
  expect(trips.value.map((w) => w.closed_at - START)).toEqual([500, 2100, 0]);
});

test("a missing signer, a closed wallet or an empty account fails, and nothing lands", async () => {
  const { chain, at } = world();
  expect(await chain.send(open, { payer: stranger, signers: [] })).toEqual({
    kind: "failed",
    why: "signature",
  });
  const closed = { ...shipper, transaction: () => Promise.reject(Error("The user closed the wallet")) };
  expect(await chain.send(open, { payer: closed, signers: [] })).toEqual({
    kind: "failed",
    why: "wallet",
  });
  const poor = { kind: "open", terms: { ...terms, sponsor: stranger.address } } as const;
  expect(await chain.send(poor, { payer: stranger, signers: [] })).toEqual({
    kind: "failed",
    why: "funds",
  });
  expect(await chain.read([id])).toEqual({ kind: "ok", value: [null] });
  await chain.send(open, byShipper);
  at(10);
  expect(await chain.send({ kind: "pickup", id }, { payer: carrier1, signers: [] })).toEqual({
    kind: "failed",
    why: "signature",
  });
  expect(
    await chain.send({ kind: "pickup", id }, { payer: factory, signers: [carrier1] }),
  ).toMatchObject({ kind: "ok" });
  at(30);
  expect(await chain.send({ kind: "deliver", id }, { payer: carrier1, signers: [] })).toEqual({
    kind: "failed",
    why: "signature",
  });
  expect(chain.held()).toBe(70n * XLM);
  expect(code(await chain.createAccounts(shipper, [hub.address, depot.address], 5n * XLM))).toBe("ok");
  expect([chain.balance(hub.address), chain.balance(shipper.address)]).toEqual([5n * XLM, 9_910n * XLM]);
  expect(await chain.createAccounts(stranger, [clinic.address], 5n * XLM)).toEqual({
    kind: "failed",
    why: "funds",
  });
});

test("silence answers silent, never refused, and says whether it was sent", async () => {
  const { chain } = world();
  silence(3);
  expect(await chain.time()).toEqual({ kind: "silent", why: "down" });
  expect(await chain.read([id])).toEqual({ kind: "silent", why: "down" });
  expect(await chain.send(open, byShipper)).toEqual({ kind: "silent", why: "down" });
  expect(await chain.time()).toEqual({
    kind: "ok",
    value: { ledger: Math.floor(START / 5), at: START },
  });
  expect(await chain.read([id])).toEqual({ kind: "ok", value: [null] });
  // Sent, and the answer never came. It may have landed, so the caller reads before sending again.
  silence(1, { why: "timeout", lands: true });
  const lost = await chain.send(open, byShipper);
  expect(lost).toMatchObject({ kind: "silent", why: "timeout" });
  expect(lost.kind === "silent" && /^[a-f0-9]{64}$/.test(lost.hash ?? "")).toBe(true);
  expect(chain.held()).toBe(80n * XLM);
  expect(code(await chain.send(open, byShipper))).toBe(302);
  silence(1, { why: "busy" });
  expect(await chain.ask({ kind: "refund", id })).toEqual({ kind: "silent", why: "busy" });
});

test("two calls started in one tick land once, as on the ledger", async () => {
  const { chain, at } = world();
  const opens = await Promise.all([chain.send(open, byShipper), chain.send(open, byShipper)]);
  expect(opens.map(code)).toEqual(["ok", 302]);
  expect([chain.held(), chain.balance(shipper.address)]).toEqual([80n * XLM, 9_920n * XLM]);
  at(100);
  const pickups = await Promise.all([
    chain.send({ kind: "pickup", id }, byPickup),
    chain.send({ kind: "pickup", id }, byPickup),
  ]);
  expect(pickups.map(code)).toEqual(["ok", 304]);
  expect([chain.held(), chain.balance(carrier1.address)]).toEqual([70n * XLM, 10n * XLM]);
  at(200);
  const delivers = await Promise.all([
    chain.send({ kind: "deliver", id }, byHub),
    chain.send({ kind: "deliver", id }, byHub),
  ]);
  expect(delivers.map(code)).toEqual(["ok", 304]);
  expect([chain.held(), chain.balance(carrier1.address)]).toEqual([20n * XLM, 60n * XLM]);
  // A refusal that only shows after signing is still put on the ledger when it is to be recorded.
  chain.truth(id, filing(true));
  const proofs = await Promise.all([
    chain.send({ kind: "prove", id, ...filing(true) }, byHub),
    chain.recordRefusal({ kind: "prove", id, ...filing(true) }, { payer: carrier1, limits: "" }),
  ]);
  expect(proofs.map(code)).toEqual(["ok", "ok"]);
  expect([chain.held(), chain.balance(carrier1.address)]).toEqual([0n, 80n * XLM]);
  const poor = fakeSigner("78".repeat(32));
  chain.fund(poor.address, 5n * XLM);
  const made = await Promise.all([
    chain.createAccounts(poor, [hub.address], 5n * XLM),
    chain.createAccounts(poor, [depot.address], 5n * XLM),
  ]);
  expect(made.map(code)).toEqual(["ok", "failed"]);
  expect([
    chain.balance(poor.address),
    chain.balance(hub.address),
    chain.balance(depot.address),
  ]).toEqual([0n, 5n * XLM, 0n]);
});

test("a silenced call answers silent even when the contract would refuse it", async () => {
  const { chain } = world();
  silence(2, { lands: true });
  expect(await chain.send({ kind: "pickup", id }, byPickup)).toEqual({ kind: "silent", why: "down" });
  expect(await chain.send(open, { payer: stranger, signers: [] })).toEqual({
    kind: "silent",
    why: "down",
  });
  expect(code(await chain.send({ kind: "pickup", id }, byPickup))).toBe(303);
  // The refusal shows only after signing: the first call lands, the second is silenced.
  silence(1, { why: "busy", lands: true });
  const [lost, late] = await Promise.all([chain.send(open, byShipper), chain.send(open, byShipper)]);
  expect(lost.kind === "silent" && /^[a-f0-9]{64}$/.test(lost.hash ?? "")).toBe(true);
  expect(code(late)).toBe(302);
  expect(chain.held()).toBe(80n * XLM);
  silence(1, { why: "busy", lands: true });
  const [first, second] = await Promise.all([
    chain.send({ kind: "refund", id }, byShipper),
    chain.send({ kind: "refund", id }, byShipper),
  ]);
  expect(first).toMatchObject({ kind: "silent", why: "busy" });
  expect(code(second)).toBe(304);
  expect(chain.held()).toBe(0n);
});

async function sealed() {
  const { chain, at } = world();
  const api = fakeApi(chain);
  const mine = api.as(shipper.address);
  const made = await mine.create(DRAFT, "request-1");
  const places = [
    ["stop:0", factory],
    ["stop:1", hub],
    ["stop:2", depot],
    ["stop:3", clinic],
    ["carrier:1", carrier1],
    ["carrier:2", carrier2],
    ["carrier:3", carrier3],
  ] as const;
  const invites = await mine.invite(
    made.id,
    places.map(([slot]) => ({ slot, label: slot })),
  );
  for (const [slot, company] of places)
    await api.as(company.address).accept(invites.find((i) => i.slot === slot)!.token);
  const key = v.shipment.key;
  const sid = shipmentId({
    key,
    sponsor: shipper.address,
    origin: factory.address,
    destination: clinic.address,
    orderHash: orderDigest,
  });
  return { chain, at, api, mine, made, invites, key, sid, row: made.id };
}
const orderDigest = new Bun.CryptoHasher("sha256").update(ORDER_FILE).digest("hex");
const fault = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    if (error instanceof ShipFault) return `${error.status} ${error.code}`;
    throw error;
  }
  return "no fault";
};
function lockTerms(s: Awaited<ReturnType<typeof sealed>>, position: number, attempt = 0): WaybillTerms {
  const plan = DRAFT.trips[position - 1]!;
  const [giver, receiver] = [
    [factory, hub, depot, clinic][position - 1]!,
    [factory, hub, depot, clinic][position]!,
  ];
  const seed = loggerSeed(v.shipment.box_secret_simulated_logger, position, attempt);
  return {
    nonce: tripNonce(s.key, s.sid, position, attempt),
    sponsor: shipper.address,
    carrier: [carrier1, carrier2, carrier3][position - 1]!.address,
    giver: giver.address,
    receiver: receiver.address,
    logger: Buffer.from(Keypair.fromRawEd25519Seed(Buffer.from(seed, "hex")).rawPublicKey()).toString(
      "hex",
    ),
    pickup_fee: BigInt(plan.pickupFee),
    delivery_fee: BigInt(plan.deliveryFee),
    bonus: BigInt(plan.bonus),
    pickup_by: BigInt(START + plan.pickupBy),
    deliver_by: BigInt(START + plan.deliverBy),
    prove_secs: plan.proveSecs,
  };
}

test("the fake api gives each company only its own trips", async () => {
  const s = await sealed();
  expect(s.made).toMatchObject({
    me: shipper.address,
    role: "shipper",
    number: "204",
    tripCount: 3,
    shipmentId: null,
  });
  expect(await fault(s.mine.seal(s.row, s.key, "00".repeat(32)))).toBe("409 SOURCE_MISMATCH");
  const whole = await s.mine.seal(s.row, s.key, s.sid);
  expect(whole.shipmentId).toBe(s.sid);
  expect([whole.trips.length, whole.stops.length, whole.key, whole.orderFile]).toEqual([
    3,
    4,
    s.key,
    ORDER_FILE,
  ]);
  expect(whole.invites?.length).toBe(7);
  const boat = await s.api.as(carrier1.address).get(s.row);
  expect(boat).toMatchObject({ me: carrier1.address, role: "member", tripCount: 3 });
  expect(boat.trips.map((t) => t.position)).toEqual([1]);
  expect(boat.stops.map((p) => p.position)).toEqual([0, 1]);
  for (const hidden of ["key", "orderFile", "invites", "log"] as const)
    expect(boat[hidden]).toBeUndefined();
  expect((await s.api.as(hub.address).get(s.row)).trips.map((t) => t.position)).toEqual([1, 2]);
  expect((await s.api.as(clinic.address).get(s.row)).trips.map((t) => t.position)).toEqual([3]);
  // Not yours and not there are one answer.
  const notYours = await fault(s.api.as(stranger.address).get(s.row));
  expect(notYours).toBe("404 NOT_FOUND");
  expect(await fault(s.mine.get("no-such-shipment"))).toBe(notYours);
  for (const work of [
    s.api.as(carrier1.address).seal(s.row, s.key, s.sid),
    s.api.as(hub.address).remove(s.row),
    s.api.as(hub.address).invite(s.row, [{ slot: "carrier:1", label: "x" }]),
    s.api.as(carrier2.address).savePlan(s.row, whole.revision, DRAFT),
  ])
    expect(await fault(work)).toBe("404 NOT_FOUND");
  expect((await s.mine.list()).shipments.map((x) => [x.id, x.role])).toEqual([[s.row, "shipper"]]);
  expect((await s.api.as(depot.address).list()).shipments.map((x) => x.trips.length)).toEqual([2]);
  expect((await s.api.as(stranger.address).list()).shipments).toEqual([]);
  // A link reader has the key, so it sees every trip and the order.
  const shared = await s.api.as("").shared(s.sid, readToken(s.key));
  expect([shared.trips.length, shared.orderFile, shared.number]).toEqual([3, ORDER_FILE, "204"]);
  expect(await fault(s.api.as("").shared(s.sid, readToken("4c".repeat(32))))).toBe("404 NOT_FOUND");
  // Sealed: the deadlines may still be written, the order may not change.
  const other = { ...DRAFT, orderFile: ORDER_FILE.replace("204", "205") };
  expect(await fault(s.mine.savePlan(s.row, whole.revision, other))).toBe("409 ALREADY_APPLIED");
  expect((await s.mine.savePlan(s.row, whole.revision, DRAFT)).revision).toBe(whole.revision + 1);
});

test("an invitation works once, and never puts a carrier at its own stop", async () => {
  const { chain } = world();
  const api = fakeApi(chain);
  const mine = api.as(shipper.address);
  const made = await mine.create(DRAFT, "request-1");
  expect((await mine.create(DRAFT, "request-1")).id).toBe(made.id);
  expect(
    await fault(mine.create({ ...DRAFT, orderFile: ORDER_FILE.replace("204", "205") }, "request-1")),
  ).toBe("409 IDEMPOTENCY_CONFLICT");
  expect(await fault(mine.create({ ...DRAFT, stops: DRAFT.stops.slice(1) }, "request-2"))).toBe(
    "400 BAD_REQUEST",
  );
  const [stop, carrier] = await mine.invite(made.id, [
    { slot: "stop:1", label: "Pier 9 Cold Store" },
    { slot: "carrier:1", label: "Brine Line Marine" },
  ]);
  expect(await api.as("").preview(carrier!.token)).toMatchObject({
    shipper: { address: shipper.address },
    label: "Brine Line Marine",
    role: "carrier",
    position: 1,
    tripCount: 3,
    from: DRAFT.stops[0],
    to: DRAFT.stops[1],
    terms: { bonus: "200000000" },
  });
  expect((await api.as("").preview(stop!.token)).terms).toBeNull();
  expect(await fault(api.as("").preview("nope"))).toBe("404 NOT_FOUND");
  expect(await api.as(hub.address).accept(stop!.token)).toEqual({ id: made.id });
  expect(await api.as(hub.address).accept(stop!.token)).toEqual({ id: made.id });
  expect(await fault(api.as(depot.address).accept(stop!.token))).toBe("404 NOT_FOUND");
  expect(await fault(api.as(hub.address).accept(carrier!.token))).toBe("400 BAD_REQUEST");
  expect(await fault(api.as(shipper.address).accept(carrier!.token))).toBe("400 BAD_REQUEST");
  await api.as(carrier1.address).accept(carrier!.token);
  expect(await fault(mine.invite(made.id, [{ slot: "carrier:1", label: "x" }]))).toBe(
    "409 ALREADY_APPLIED",
  );
  expect(await fault(mine.seal(made.id, v.shipment.key, "00".repeat(32)))).toBe("400 BAD_REQUEST");
  const plan = await mine.get(made.id);
  expect(plan.trips[0]).toMatchObject({
    status: "planned",
    carrier: { address: carrier1.address },
    giver: null,
    receiver: { address: hub.address },
  });
  expect((await mine.removeInvite(made.id, "carrier:1")).trips[0]!.carrier).toBeNull();
  expect(await fault(api.as(carrier1.address).get(made.id))).toBe("404 NOT_FOUND");
  expect(await fault(mine.savePlan(made.id, plan.revision, DRAFT))).toBe("409 STALE_REVISION");
  await api.as(hub.address).nameCompany("Pier 9 Cold Store");
  expect(await api.as(hub.address).company()).toEqual({
    address: hub.address,
    name: "Pier 9 Cold Store",
  });
  expect((await mine.get(made.id)).stops[1]!.company).toEqual({
    address: hub.address,
    name: "Pier 9 Cold Store",
  });
  await mine.remove(made.id);
  expect(await fault(mine.get(made.id))).toBe("404 NOT_FOUND");
});

test("a trip's status is the ledger's, and a waybill for another trip is dropped", async () => {
  const s = await sealed();
  await s.mine.seal(s.row, s.key, s.sid);
  const first = lockTerms(s, 1);
  const wid = s.chain.waybillId(first);
  expect((await s.mine.link(s.row, 1, 0, wid)).trips[0]).toMatchObject({
    status: "waiting",
    waybillId: wid,
  });
  await s.chain.send({ kind: "open", terms: first }, byShipper);
  const locked = await s.mine.get(s.row);
  expect(locked.trips[0]).toMatchObject({
    status: "open",
    logger: first.logger,
    terms: { pickupBy: START + 600, deliverBy: START + 1200 },
  });
  expect(locked.ledger).toEqual({
    stale: false,
    reason: null,
    ledger: Math.floor(START / 5),
    at: START,
  });
  expect(moneyOf(locked.trips)).toEqual({
    toLock: 155n * XLM,
    locked: 80n * XLM,
    carriers: 0n,
    back: 0n,
  });
  // Stellar is silent: the last known state stays, marked stale. Nothing reads as failed.
  silence(2);
  const stale = await s.mine.get(s.row);
  expect(stale.ledger).toMatchObject({ stale: true, reason: "down" });
  expect(stale.trips[0]!.status).toBe("open");
  // The right nonce for trip 2 on trip 3's place, and a waybill with cheaper terms than planned.
  const second = lockTerms(s, 2);
  await s.chain.send({ kind: "open", terms: second }, byShipper);
  await s.mine.link(s.row, 3, 0, s.chain.waybillId(second));
  expect((await s.mine.get(s.row)).trips[2]).toMatchObject({ status: "planned", waybillId: null });
  const cheaper = { ...lockTerms(s, 3), delivery_fee: (150n * XLM) / 10n };
  await s.chain.send({ kind: "open", terms: cheaper }, byShipper);
  const third = (await s.mine.link(s.row, 3, 0, s.chain.waybillId(cheaper))).trips[2]!;
  expect([third.status, third.terms.deliveryFee, third.planned?.deliveryFee]).toEqual([
    "open",
    "150000000",
    "250000000",
  ]);
  expect(await fault(s.mine.link(s.row, 3, 0, wid))).toBe("409 ALREADY_APPLIED");
  expect(await fault(s.mine.savePlan(s.row, (await s.mine.get(s.row)).revision, DRAFT))).toBe(
    "409 ALREADY_APPLIED",
  );
  expect(await fault(s.mine.removeInvite(s.row, "carrier:1"))).toBe("409 ALREADY_APPLIED");
  // Trip 1 is withdrawn, then tried again with a new carrier.
  silence(1);
  const again = { attempt: 1, terms: DRAFT.trips[0]!, newCarrier: true, giver: "stop" } as const;
  expect(await fault(s.mine.saveTrip(s.row, 1, again))).toBe("503 PENDING_CHAIN");
  expect(await fault(s.mine.saveTrip(s.row, 1, again))).toBe("409 ALREADY_APPLIED");
  await s.chain.send({ kind: "refund", id: wid }, byShipper);
  const retried = await s.mine.saveTrip(s.row, 1, again);
  expect(
    retried.trips
      .filter((t) => t.position === 1)
      .map((t) => [t.attempt, t.live, t.status, t.carrier?.address ?? null]),
  ).toEqual([
    [0, false, "refunded", carrier1.address],
    [1, true, "planned", null],
  ]);
  expect((await s.api.as(carrier1.address).get(s.row)).trips.map((t) => t.attempt)).toEqual([0]);
});

test("a sealed shipment cannot be deleted", async () => {
  const s = await sealed();
  await s.mine.seal(s.row, s.key, s.sid);
  expect(await fault(s.mine.remove(s.row))).toBe("409 ALREADY_APPLIED");
  const first = lockTerms(s, 1);
  await s.mine.link(s.row, 1, 0, s.chain.waybillId(first));
  await s.chain.send({ kind: "open", terms: first }, byShipper);
  expect(await fault(s.mine.remove(s.row))).toBe("409 ALREADY_APPLIED");
  expect([s.chain.held(), (await s.mine.get(s.row)).trips[0]!.status]).toEqual([80n * XLM, "open"]);
  // A draft that was never sealed goes when its shipper says so, and only then.
  const draft = await s.mine.create(DRAFT, "request-2");
  expect(await fault(s.api.as(hub.address).remove(draft.id))).toBe("404 NOT_FOUND");
  await s.mine.remove(draft.id);
  expect(await fault(s.mine.get(draft.id))).toBe("404 NOT_FOUND");
});

test("a stop's report is checked byte for byte", async () => {
  const s = await sealed();
  await s.mine.seal(s.row, s.key, s.sid);
  const first = lockTerms(s, 1);
  const wid = s.chain.waybillId(first);
  await s.mine.link(s.row, 1, 0, wid);
  await s.chain.send({ kind: "open", terms: first }, byShipper);
  const note = "The seal was broken. 20 vials cracked.";
  const fields: ReportFields = {
    waybill: wid,
    stop: hub.address,
    role: "receiver",
    expected: 400,
    counted: 380,
    condition: "opened",
    note: new Bun.CryptoHasher("sha256").update(note).digest("hex"),
    time: START + 30,
  };
  const text = reportText(fields);
  const signature = await hub.message(text);
  const theirs = s.api.as(hub.address);
  const filed = await theirs.report(s.row, { text, signature, note });
  expect(filed).toMatchObject({
    waybillId: wid,
    signer: { address: hub.address },
    text,
    signature,
    note,
    createdAt: START,
  });
  expect((await theirs.report(s.row, { text, signature, note })).id).toBe(filed.id);
  expect((await s.mine.get(s.row)).reports.length).toBe(1);
  expect((await s.api.as(carrier2.address).get(s.row)).reports).toEqual([]);
  const sign = async (change: Partial<typeof fields>, by = hub) => {
    const changed = reportText({ ...fields, ...change });
    return { text: changed, signature: await by.message(changed), note };
  };
  expect(await fault(theirs.report(s.row, { text: text.replace("380", "400"), signature, note }))).toBe(
    "422 INVALID_PROOF",
  );
  expect(await fault(theirs.report(s.row, { text, signature: await depot.message(text), note }))).toBe(
    "422 INVALID_PROOF",
  );
  for (const broken of ["not base64!", "", signature.slice(0, -4)])
    expect(await fault(theirs.report(s.row, { text, signature: broken, note }))).toBe(
      "422 INVALID_PROOF",
    );
  expect(await fault(theirs.report(s.row, { text, signature, note: "Another note" }))).toBe(
    "422 INVALID_PROOF",
  );
  expect(await fault(theirs.report(s.row, await sign({ role: "giver" })))).toBe("422 INVALID_PROOF");
  expect(await fault(theirs.report(s.row, await sign({ time: START + 601 })))).toBe("422 INVALID_PROOF");
  expect(await fault(theirs.report(s.row, await sign({ waybill: v.trips[1]!.waybill_id })))).toBe(
    "409 SOURCE_MISMATCH",
  );
  expect(await fault(s.api.as(factory.address).report(s.row, { text, signature, note }))).toBe(
    "403 NOT_AUTHORIZED",
  );
  expect(await fault(s.api.as(stranger.address).report(s.row, { text, signature, note }))).toBe(
    "404 NOT_FOUND",
  );
  const given = await sign(
    { stop: factory.address, role: "giver", counted: 400, condition: "intact" },
    factory,
  );
  expect((await s.api.as(factory.address).report(s.row, given)).signer.address).toBe(factory.address);
});

test("the fake play runs the sample to its end", async () => {
  let now = START;
  const w = await fakeWorld(() => now);
  expect(w.seats.map((s) => s.signer.address)).toEqual(SEATS.map((s) => s.address));
  const play = fakePlay(w, "an id the world does not know");
  await play.ready;
  expect(play.get().shipment.id).toBe(w.id);
  const step = async (
    press: Parameters<ReturnType<typeof play.get>["press"]>[0],
    position: number,
    after = 0,
  ) => {
    now += after;
    return code(await play.get().press(press, position));
  };
  const line = () => {
    const m = play.get().money;
    return [m.toLock, m.back, m.locked, m.carriers].map((n) => Number(n / XLM));
  };
  expect(play.get().shipment.trips.map((t) => t.status)).toEqual(["planned", "planned", "planned"]);
  expect([play.get().next, play.get().me.n, line()]).toEqual([
    { press: "lock", position: 1, seat: 1 },
    1,
    [235, 0, 0, 0],
  ]);
  expect(await step("lock", 1)).toBe("ok");
  expect(w.chain.sent.filter((a) => a.kind === "open").length).toBe(3);
  expect([w.chain.held(), line()]).toEqual([2_350_000_000n, [0, 0, 235, 0]]);
  expect([play.get().next, play.get().me.name]).toEqual([
    { press: "pickup", position: 1, seat: 5 },
    "Sorrel Biologics",
  ]);
  expect(await step("pickup", 1, 5)).toBe("ok");
  expect(await step("deliver", 1, 14)).toBe(306);
  expect(await step("deliver", 1, 1)).toBe("ok");
  expect(line()).toEqual([0, 0, 175, 60]);
  expect(await step("changeAnswer", 1)).toBe(307);
  expect(await step("swapReadings", 1)).toBe(307);
  expect(line()).toEqual([0, 0, 175, 60]);
  expect(await step("prove", 1, 5)).toBe("ok");
  expect(play.get().shipment.trips[0]!.status).toBe("cold");
  expect(await step("pickup", 2, 5)).toBe("ok");
  expect(await step("openBox", 2, 5)).toBe("ok");
  expect(await step("deliver", 2, 15)).toBe("ok");
  expect(await step("changeAnswer", 2)).toBe(307);
  expect(await step("prove", 2, 5)).toBe("ok");
  expect(play.get().shipment.trips[1]!.status).toBe("warm");
  expect(play.get().next).toEqual({ press: "pickup", position: 3, seat: 7 });
  silence(1);
  expect(await step("pickup", 3, 5)).toBe("silent");
  expect(await step("pickup", 3)).toBe("ok");
  expect(await step("deliver", 3, 20)).toBe("ok");
  expect(await step("prove", 3, 5)).toBe("ok");
  expect([play.get().next, line(), w.chain.held()]).toEqual([null, [0, 30, 0, 205], 0n]);
  expect(line()).toEqual(
    [EXAMPLE.money.toLock, EXAMPLE.money.back, EXAMPLE.money.locked, EXAMPLE.money.carriers].map(Number),
  );
  expect(play.get().done).toBeTruthy();
});

test("two presses in one tick send once", async () => {
  let now = START;
  const w = await fakeWorld(() => now);
  const play = fakePlay(w, w.id);
  await play.ready;
  const locks = await Promise.all([play.get().press("lock", 1), play.get().press("lock", 1)]);
  expect(locks.map(code)).toEqual(["ok", "failed"]);
  expect(w.chain.sent.filter((a) => a.kind === "open").length).toBe(3);
  expect(w.chain.held()).toBe(235n * XLM);
  expect(play.get().done).toBe("The money is locked.");
  now += 5;
  const pickups = await Promise.all([play.get().press("pickup", 1), play.get().press("pickup", 1)]);
  expect(pickups.map(code)).toEqual(["ok", "failed"]);
  expect(w.chain.sent.filter((a) => a.kind === "pickup").length).toBe(1);
  expect(w.chain.balance(w.seats[1]!.signer.address)).toBe(10n * XLM);
  expect([w.chain.held(), play.get().busy]).toEqual([225n * XLM, null]);
});

test("a refund before its time says when the money can come back", async () => {
  let now = START;
  const w = await fakeWorld(() => now);
  const play = fakePlay(w, w.id);
  await play.ready;
  await play.get().press("lock", 1);
  now += 5;
  await play.get().press("pickup", 1);
  // Moving, 1,195 seconds before the delivery deadline.
  for (const press of ["refund", "withdraw"] as const) {
    expect(code(await play.get().press(press, 1))).toBe(306);
    expect(play.get().done).toBe(
      "The contract answered Early. This money cannot come back before 08:20.",
    );
  }
  now += 15;
  await play.get().press("deliver", 1);
  expect(code(await play.get().press("refund", 1))).toBe(306);
  expect(play.get().done).toBe("The contract answered Early. This money cannot come back before 08:05.");
  // A delivery that is too soon keeps its own words.
  now += 5;
  await play.get().press("prove", 1);
  await play.get().press("pickup", 2);
  expect(code(await play.get().press("deliver", 2))).toBe(306);
  expect(play.get().done).toBe("The contract answered Early. A few more seconds.");
  expect(w.chain.held()).toBe(140n * XLM);
});

test("the fake play runs one trip with no server", async () => {
  let now = START;
  const w = await fakeWorld(() => now);
  const play = fakePlay(w, "", true);
  await play.ready;
  expect(play.get().shipment.trips.length).toBe(1);
  expect((await play.get().press("lock", 1)).kind).toBe("ok");
  expect(w.chain.held()).toBe(80n * XLM);
  now += 5;
  await play.get().press("pickup", 1);
  now += 20;
  await play.get().press("deliver", 1);
  expect(play.get().next).toEqual({ press: "prove", position: 1, seat: 2 });
  const seen = () => {
    const trip = play.get().shipment.trips[0]!;
    return [trip.seenAt, trip.seenLedger, statusWords(trip, trip.seenAt ?? 0)];
  };
  expect(seen()).toEqual([now, Math.floor(now / 5), "Signed for at 08:00. Proof due by 08:05."]);
  now += 301;
  await play.refresh();
  expect(play.get().next).toEqual({ press: "refund", position: 1, seat: 1 });
  expect(seen()).toEqual([now, Math.floor(now / 5), "No proof filed. Refund waiting."]);
  expect((await play.get().press("refund", 1)).kind).toBe("ok");
  expect(play.get().money).toEqual({ toLock: 0n, locked: 0n, carriers: 60n * XLM, back: 20n * XLM });
});

test("the fake world survives a hard reload", async () => {
  let now = START;
  const kept = new Map<string, string>();
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
  };
  const before = await storedWorld(storage, () => now);
  const one = fakePlay(before, "", true);
  await one.ready;
  await one.get().press("lock", 1);
  const play = fakePlay(before, before.id);
  await play.ready;
  await play.get().press("lock", 1);
  now += 5;
  await play.get().press("pickup", 1);
  await play.get().press("openBox", 1);
  expect(before.chain.held()).toBe(305n * XLM);

  // A hard reload leaves nothing but the storage.
  const after = await storedWorld(storage, () => now);
  expect(after).not.toBe(before);
  expect([after.id, after.key, after.box]).toEqual([before.id, before.key, before.box]);
  expect(after.chain.held()).toBe(305n * XLM);
  expect(after.chain.sent).toEqual(before.chain.sent);
  expect(after.chain.balance(after.seats[1]!.signer.address)).toBe(10n * XLM);
  const again = fakePlay(after, after.id);
  await again.ready;
  expect(again.get().shipment.trips.map((t) => t.status)).toEqual(["moving", "open", "open"]);
  expect(again.get().shipment).toEqual(play.get().shipment);
  now += 15;
  expect(code(await again.get().press("deliver", 1))).toBe("ok");
  expect(code(await again.get().press("prove", 1))).toBe("ok");
  // The box opened before the reload is still an opened box.
  expect(again.get().shipment.trips[0]!.status).toBe("warm");
  const alone = fakePlay(after, "", true);
  await alone.ready;
  expect(alone.get().shipment.trips[0]!.status).toBe("open");
  expect(after.chain.sent.filter((a) => a.kind === "open").length).toBe(4);

  // A second reload carries what the first one did.
  const third = await storedWorld(storage, () => now);
  expect(third.chain.held()).toBe(after.chain.held());
  // Storage that cannot be read starts a new world and does not throw.
  kept.set([...kept.keys()][0]!, "{ not json");
  const fresh = await storedWorld(storage, () => now);
  expect(fresh.chain.held()).toBe(0n);
  const blocked = await storedWorld(
    {
      getItem: () => {
        throw Error("blocked");
      },
      setItem: () => {
        throw Error("blocked");
      },
    },
    () => now,
  );
  expect(blocked.chain.held()).toBe(0n);
});

const pages = [
  ["page.tsx", false],
  ["waybill/page.tsx", false],
  ["waybill/[id]/page.tsx", false],
  ["start/page.tsx", true],
  ["invite/page.tsx", true],
  ["board/page.tsx", true],
  ["orders/new/page.tsx", true],
  ["work/page.tsx", true],
  ["arrivals/page.tsx", true],
  ["shipments/[id]/page.tsx", true],
  ["shipments/[id]/plan/page.tsx", true],
  ["shipments/[id]/trips/[n]/page.tsx", true],
  ["shipments/[id]/trips/[n]/sign/page.tsx", true],
  ["shipments/[id]/trips/[n]/report/page.tsx", true],
  ["shipment/[shipmentId]/page.tsx", true],
] as const;
const ship = `${import.meta.dir}/../../app/(ship)`;

test("the single trip hides the shipment routes", () => {
  for (const [file, hidden] of pages) {
    const source = readFileSync(`${ship}/${file}`, "utf8");
    const gated = /\n {2}if \(RELEASE === "trip"\) notFound\(\);\n/.test(source);
    expect(gated, file).toBe(hidden);
    if (hidden)
      expect(source.indexOf('if (RELEASE === "trip")'), file).toBeLessThan(source.indexOf("return <"));
  }
  const found = [...new Glob("**/page.tsx").scanSync(ship)].sort();
  expect(found).toEqual(pages.map(([file]) => file).sort());
  expect(["shipments", "trip"]).toContain(RELEASE);
  expect(["hands", "brief"]).toContain(FIRST_ROUTE);
  expect(EXAMPLE_LINK === null || /#s1\.[A-Za-z0-9_-]+$/.test(EXAMPLE_LINK)).toBe(true);
});

test("the sample is the mockups' shipment", () => {
  expect(SEATS.map((s) => s.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  expect(SEATS.map((s) => s.name)).toContain("Marlow Haulage");
  for (const [key, who] of Object.entries(v.parties)) {
    const seat = SEATS.find((s) => s.key === key);
    if (seat) expect(seat.address, key).toBe(who.address);
  }
  expect(JSON.parse(ORDER_FILE)).toMatchObject({
    v: 1,
    number: "204",
    goods: [{ quantity: 400, unit: "doses" }],
  });
  expect(STOPS.map((s) => s.name)).toEqual([
    "Sorrel Biologics",
    "Pier 9 Cold Store",
    "Bayline Depot",
    "Harbor Street Clinic",
  ]);
  expect(TRIPS.map((t) => [t.mode, t.pickupBy, t.deliverBy, t.proveSecs])).toEqual([
    ["boat", 600, 1200, 300],
    ["truck", 1500, 2100, 300],
    ["drone", 2400, 3000, 300],
  ]);
  expect(TRIPS.map((t) => t.waybillId)).toEqual(v.trips.slice(0, 3).map((t) => t.waybill_id));
  expect(DRAFT).toEqual({
    orderFile: ORDER_FILE,
    stops: STOPS.map(({ name, place }) => ({ name, place })),
    trips: DRAFT.trips,
  });
  expect(moneyOf(SHIPMENT.trips)).toEqual({ toLock: 235n * XLM, locked: 0n, carriers: 0n, back: 0n });
  expect(SHIPMENT.stops.map((s) => s.company?.name)).toEqual(STOPS.map((s) => s.name));
  expect([ENDINGS.length, EXAMPLE.trips.map((t) => t.end)]).toEqual([8, ["cold", "warm", "cold"]]);
  expect(EXAMPLE.headline).toBe("Order 204 arrived. Trip 2 was proven opened or out of range.");
  for (const route of [PLAY.shut, PLAY.trip1Warm, PLAY.pagePlaysTrip1])
    for (const step of route) {
      const m = step.money;
      expect(Number(m.toLock) + Number(m.locked) + Number(m.carriers) + Number(m.back), step.at).toBe(
        Number(m.total),
      );
    }
  const opened = EXAMPLE.reports[1]!;
  expect([parseReport(opened.text)?.condition, opened.note]).toEqual([
    "opened",
    "The seal was broken. 20 vials cracked.",
  ]);
  for (const report of EXAMPLE.reports)
    expect(
      Keypair.fromPublicKey(parseReport(report.text)!.stop).verifyMessage(
        report.text,
        Buffer.from(report.signature, "base64"),
      ),
    ).toBe(true);
});

test("one state line for a trip", () => {
  const base = SHIPMENT.trips[0]!;
  const at = (status: Trip["status"], change: Partial<Trip> = {}): Trip => ({
    ...base,
    status,
    terms: { ...base.terms, pickupBy: START + 600, deliverBy: START + 1200 },
    ...change,
  });
  const picked = { pickedAt: START + 250 };
  const delivered = { ...picked, deliveredAt: START + 395 };
  const lines: [Trip, number, string, Tone][] = [
    [base, START, "Planned. Not locked.", "outline"],
    [{ ...base, status: "waiting" }, START, "Locking. Waiting for the ledger.", "outline"],
    [at("open"), START + 599, "Locked. Pick up by 08:10.", "lime"],
    [at("open"), START + 600, "Expired. Refund waiting.", "orange"],
    [at("moving", picked), START + 1199, "With Brine Line Marine since 08:04. Due by 08:20.", "lime"],
    [at("moving", picked), START + 1200, "Not delivered. Refund waiting.", "orange"],
    [at("delivered", delivered), START + 694, "Signed for at 08:06. Proof due by 08:11.", "lime"],
    [at("delivered", delivered), START + 695, "No proof filed. Refund waiting.", "orange"],
    [at("cold", delivered), START + 9999, "Proven sealed and cold.", "lime"],
    [at("warm", delivered), START + 9999, "Proven opened or out of range.", "orange"],
    [at("refunded", delivered), START + 9999, "No proof filed.", "grey"],
    [at("refunded", picked), START + 9999, "Not delivered.", "orange"],
    [at("refunded", { closedAt: START + 599 }), START + 9999, "Withdrawn.", "grey"],
    [at("refunded", { closedAt: START + 600 }), START + 9999, "Expired.", "grey"],
    [
      at("open", { position: 2, attempt: 1 }),
      START,
      "Trip 2, second try. Locked. Pick up by 08:10.",
      "lime",
    ],
    [
      at("cold", { position: 3, attempt: 2 }),
      START,
      "Trip 3, third try. Proven sealed and cold.",
      "lime",
    ],
  ];
  for (const [trip, now, words, tone] of lines) {
    expect(statusWords(trip, now)).toBe(words);
    expect(statusTone(trip, now), words).toBe(tone);
  }
  expect(
    statusWords(
      at("moving", { ...picked, carrier: { address: base.carrier!.address, name: null } }),
      START + 300,
    ),
  ).toBe("With GCAT…I55U since 08:04. Due by 08:20.");
  expect(STATE_WORDS).toEqual({
    cold: "Proven sealed and cold",
    warm: "Proven opened or out of range",
    noProof: "No proof filed",
  });
  expect([sealWords(false), sealWords(true)]).toEqual(["Seal closed", "Seal opened"]);
  expect([0n, 1n, 2_350_000_000n, 700_000_001n, 15_000_000n].map(xlm)).toEqual([
    "0",
    "0.0000001",
    "235",
    "70.0000001",
    "1.5",
  ]);
});

test("only a refusal says refused", () => {
  const quiet: Answer<null>[] = [
    { kind: "failed", why: "wallet" },
    { kind: "failed", why: "signature" },
    { kind: "failed", why: "funds" },
    { kind: "failed", why: "other" },
    { kind: "silent", why: "busy" },
    { kind: "silent", why: "down" },
    { kind: "silent", why: "timeout" },
    { kind: "silent", why: "busy", hash: "ab".repeat(32) },
    { kind: "silent", why: "down", hash: "ab".repeat(32) },
    { kind: "silent", why: "timeout", hash: "ab".repeat(32) },
  ];
  const said = quiet.map(answerWords);
  expect(new Set(said).size).toBe(quiet.length);
  for (const words of said) {
    expect(words).not.toMatch(/refused|—/i);
    expect(words.length).toBeGreaterThan(20);
  }
  expect(answerWords({ kind: "failed", why: "wallet" })).toBe(
    "You closed the wallet. Nothing was signed.",
  );
  expect(answerWords({ kind: "silent", why: "down" })).toBe(
    "Stellar did not answer. That is not a refusal. Nothing moved. Send it again.",
  );
  for (const words of said.slice(4, 7))
    expect(words).toEndWith("That is not a refusal. Nothing moved. Send it again.");
  for (const words of said.slice(7)) expect(words).not.toContain("Nothing moved");
  expect(answerWords({ kind: "refused", code: 306 })).toBe(
    "The contract answered Early. A few more seconds.",
  );
  // A refund before its time is Early too, and a few seconds would not be true there.
  expect(answerWords({ kind: "refused", code: 306 }, START + 1200)).toBe(
    "The contract answered Early. This money cannot come back before 08:20.",
  );
  for (const refusal of [301, 302, 303, 304, 305, 307] as const)
    for (const words of [
      answerWords({ kind: "refused", code: refusal }),
      answerWords({ kind: "refused", code: refusal }, START + 1200),
    ])
      expect(words).toMatch(/^The contract refused\. It answered [A-Z][a-z]+, code 30\d\.$/);
  expect(answerWords({ kind: "silent", why: "down" }, START)).toBe(
    answerWords({ kind: "silent", why: "down" }),
  );
  expect(answerWords({ kind: "ok", value: null })).toBe("");
});
