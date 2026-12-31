import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  type Act,
  type Answer,
  type Chain,
  type Signer,
  WAYBILL_PIN,
  type Waybill,
  type WaybillTerms,
} from "@steed/sdk/waybill-types";
import { Account, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { decodeReceiptLink } from "../../components/ship/receipt-link";
import { tripWords } from "../../components/ship/trip";
import { fakeChain, fakeSigner, fakeWorld, playWorld, silence } from "./fake";
import { makePlay, type PlayWorld } from "./play";
import { START } from "./sample";
import { fragmentOf, noting, receiptHref } from "./sent";
import { stored } from "./store";
import { STORE_KEY } from "./types";

const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
let held = new Map<string, string>();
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
  if (before) Object.defineProperty(globalThis, "localStorage", before);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

/** One trip alone, up to its delivery, with the box opened. */
async function delivered(over: Partial<PlayWorld> = {}) {
  let now = START;
  const world = await fakeWorld(() => now);
  const tab = () => makePlay({ ...playWorld(world), ...over }, world.id, true);
  const play = tab();
  await play.ready;
  await play.get().press("lock", 1);
  now += 5;
  await play.get().press("pickup", 1);
  now += 5;
  await play.get().press("openBox", 1);
  now += 15;
  await play.get().press("deliver", 1);
  const id = play.get().shipment.trips[0]?.waybillId as string;
  return { world, play, tab, id };
}
const linkOf = (href: string) => decodeReceiptLink(href.slice(href.indexOf("#")));

test("a played trip's receipt link carries the accepted proof and every transaction, refused ones too", async () => {
  const { world, play, id } = await delivered();
  // Before a proof is accepted the link lists the transactions and no proof.
  expect(linkOf(receiptHref(id, false))).toMatchObject({ proof: null });
  expect(linkOf(receiptHref(id, false)).hashes).toHaveLength(3);
  for (const press of ["changeAnswer", "swapReadings"] as const) await play.get().press(press, 1);
  // Both lies are on the ledger now, and neither proof is kept.
  expect(stored().receipts[id]?.hashes).toHaveLength(5);
  expect(stored().receipts[id]?.proof).toBeUndefined();
  await play.get().press("prove", 1);
  expect(play.get().shipment.trips[0]?.status).toBe("warm");

  const href = receiptHref(id, true);
  // The button at the end of the trip opens this same address.
  expect(tripWords(play.get(), 1, true).slip.does).toEqual({ go: href });
  expect(href).toMatch(new RegExp(`^/waybill/${id}#w1\\.[\\w-]{470}\\.[\\w-]{256}$`));
  const accepted = world.chain.sent.findLast((act) => act.kind === "prove");
  if (accepted?.kind !== "prove") throw Error("No proof was sent");
  const { proof, binding, signature } = accepted;
  expect(linkOf(href).proof).toEqual({ proof, binding, signature });
  const { log } = world.chain.dump();
  expect(linkOf(href).hashes).toEqual(log.map((one) => one.hash));
  expect(log.map((one) => [one.act.kind, one.landed])).toEqual([
    ["open", true],
    ["pickup", true],
    ["deliver", true],
    ["prove", false],
    ["prove", false],
    ["prove", true],
  ]);
  // After a reload only the store is left, and the link is the same.
  put({ getItem: (key: string) => (key === STORE_KEY ? held.get(key) : null) });
  expect(receiptHref(id, true)).toBe(href);
});

test("a receipt link holds no key, no salt and no reading", async () => {
  const { world, play, id } = await delivered();
  await play.get().press("prove", 1);
  const digits = Buffer.from(
    receiptHref(id, true).split("#w1.")[1]!.replace(".", ""),
    "base64url",
  ).toString("hex");
  const run = world.kept.run(id)!;
  const secrets = world.kept.shipment("solo")!;
  for (const secret of [run.salt, secrets.key, secrets.box]) {
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(digits).not.toContain(secret);
  }
  expect(Object.keys(stored().receipts[id] ?? {}).sort()).toEqual(["hashes", "proof"]);
});

test("a proof is in the link only once the contract has accepted it", async () => {
  const { world, play, id } = await delivered();
  const { send } = world.chain;
  world.chain.send = async (act, by) =>
    act.kind === "prove" ? { kind: "silent", why: "down" } : send(act, by);
  await play.get().press("prove", 1);
  expect(play.get().shipment.trips[0]?.status).toBe("delivered");
  // The proof is kept from before it was sent, because its answer can be lost.
  expect(stored().receipts[id]?.proof).toBeDefined();
  expect(linkOf(receiptHref(id, false)).proof).toBeNull();
});

test("a browser that holds nothing about a trip links to the plain receipt", () => {
  const id = "ab".repeat(32);
  expect(receiptHref(id, true)).toBe(`/waybill/${id}`);
  expect(fragmentOf(id, true)).toBe("");
  put(undefined);
  expect(receiptHref(id, true)).toBe(`/waybill/${id}`);
});

test("a link keeps the transactions it came with", () => {
  const [id, mine, theirs] = ["ab", "01", "02"].map((two) => two.repeat(32)) as [string, string, string];
  held.set(STORE_KEY, JSON.stringify({ receipts: { [id]: { hashes: [mine] } } }));
  const text = fragmentOf(id, true, [theirs, mine]);
  expect(decodeReceiptLink(text).hashes).toEqual([theirs, mine]);
});

test("a hash is kept when the payer has signed, before the answer comes", async () => {
  const signer = fakeSigner("01".repeat(32));
  const tx = new TransactionBuilder(new Account(signer.address, "1"), {
    fee: "100",
    networkPassphrase: WAYBILL_PIN.passphrase,
    timebounds: { minTime: 0, maxTime: START },
  })
    .addOperation(Operation.bumpSequence({ bumpTo: "2" }))
    .build();
  const id = "cd".repeat(32);
  let answered = false;
  const slow: Pick<Chain, "read" | "send"> = {
    read: async () => ({
      kind: "ok",
      value: [{ id, terms: { carrier: signer.address } } as Waybill],
    }),
    async send(_, { payer }) {
      await payer.transaction(tx.toXDR());
      expect(stored().receipts[id]?.hashes).toEqual([Buffer.from(tx.hash()).toString("hex")]);
      answered = true;
      return { kind: "silent", why: "timeout" };
    },
  };
  const chain = noting(slow, () => id);
  await chain.send({ kind: "pickup", id }, { payer: signer, signers: [] });
  expect(answered).toBe(true);
});

test("a browser that keeps nothing still plays the trip", async () => {
  put({
    getItem: () => null,
    setItem() {
      throw new DOMException("full", "QuotaExceededError");
    },
  });
  const { play, id } = await delivered();
  await play.get().press("prove", 1);
  expect(play.get().shipment.trips[0]?.status).toBe("warm");
  expect(receiptHref(id, true)).toBe(`/waybill/${id}`);
});

test("a waybill named like a method of every object has a receipt link of its own", () => {
  for (const id of ["constructor", "toString", "__proto__"])
    expect(receiptHref(id, true)).toBe(`/waybill/${id}`);
});

/** Two trips of one shipper on one ledger, each with companies of its own. Every signature anybody gives is counted. */
async function twoTrips() {
  const chain = fakeChain(() => START);
  const signed: string[] = [];
  const company = (seed: string): Signer => {
    const real = fakeSigner(seed.repeat(32));
    const count =
      <A extends string[]>(work: (...given: A) => Promise<string>) =>
      (...given: A) => {
        signed.push(real.address);
        return work(...given);
      };
    return {
      address: real.address,
      message: count(real.message),
      authorize: count(real.authorize),
      transaction: count(real.transaction),
    };
  };
  const [sponsor, carrier, giver, receiver, other, stranger] = ["01", "02", "03", "04", "05", "06"].map(
    company,
  ) as [Signer, Signer, Signer, Signer, Signer, Signer];
  chain.fund(sponsor.address, 10n ** 12n);
  const terms = (nonce: string, over: Partial<WaybillTerms> = {}): WaybillTerms => ({
    nonce: nonce.repeat(32),
    sponsor: sponsor.address,
    carrier: carrier.address,
    giver: giver.address,
    receiver: receiver.address,
    logger: "ee".repeat(32),
    pickup_fee: 1n,
    delivery_fee: 1n,
    bonus: 1n,
    pickup_by: BigInt(START + 600),
    deliver_by: BigInt(START + 1200),
    prove_secs: 600,
    ...over,
  });
  const [one, two] = [terms("a1"), terms("a2", { carrier: other.address })];
  for (const each of [one, two])
    await chain.send({ kind: "open", terms: each }, { payer: sponsor, signers: [] });
  signed.length = 0;
  chain.sent.length = 0;
  const id = chain.waybillId(one);
  /** A page's own chain, which has read nothing yet. */
  const page = () => noting(chain, chain.waybillId);
  return { chain, page, id, one, terms, signed, sponsor, carrier, giver, receiver, other, stranger };
}
const filing = { root: "aa", signature: "bb", cold: true, binding: "cc", proof: "dd" };
/** Every way a page can send or sign about a waybill that is on the ledger, as one company. */
const calls: [string, (chain: Chain, id: string, by: Signer) => Promise<Answer<unknown>>][] = [
  ...(["pickup", "deliver", "refund", "prove"] as const).map((kind): (typeof calls)[number] => [
    kind,
    (chain, id, payer) =>
      chain.send(kind === "prove" ? { kind, id, ...filing } : { kind, id }, { payer, signers: [] }),
  ]),
  [
    "a refused proof",
    (chain, id, payer) => chain.recordRefusal({ kind: "prove", id, ...filing }, { payer, limits: "" }),
  ],
  ["half of a pickup", (chain, id, by) => chain.half({ kind: "pickup", id }, by)],
];

for (const [call, make] of calls) {
  test(`${call}: only a company of that very waybill pays or signs`, async () => {
    const all = await twoTrips();
    const { chain, page, id, signed } = all;
    for (const by of [all.stranger, all.other])
      expect(await make(page(), id, by)).toEqual({ kind: "failed", why: "other" });
    // The account that pays a passkey company's fees is no company of the waybill, whatever it may sign.
    const fees = { ...all.stranger, feePayer: async () => all.stranger.address };
    expect(await make(page(), id, fees)).toEqual({ kind: "failed", why: "other" });
    expect(chain.sent).toEqual([]);
    expect(signed).toEqual([]);
    expect(stored().receipts).toEqual({});
    // Each of the four may. What the contract says to them is the contract's own business.
    for (const by of [all.sponsor, all.carrier, all.giver, all.receiver]) {
      const asked = chain.sent.length;
      const answer = await make(page(), id, by);
      expect(answer).not.toEqual({ kind: "failed", why: "other" });
      if (call !== "half of a pickup") expect(chain.sent).toHaveLength(asked + 1);
    }
  });

  test(`${call}: a ledger that does not answer, or has no such waybill, ends it`, async () => {
    const { chain, page, id, signed, carrier } = await twoTrips();
    const own = page();
    silence(1, { why: "busy" });
    expect(await make(own, id, carrier)).toEqual({ kind: "silent", why: "busy" });
    expect(await make(own, "ab".repeat(32), carrier)).toEqual({ kind: "failed", why: "other" });
    expect(chain.sent).toEqual([]);
    expect(signed).toEqual([]);
    expect(stored().receipts).toEqual({});
  });
}

test("a company that signs beside the payer has to be on the waybill too", async () => {
  const { chain, page, id, signed, ...all } = await twoTrips();
  const pickup: Act = { kind: "pickup", id };
  for (const signers of [[all.stranger], [all.giver, all.other]])
    expect(await page().send(pickup, { payer: all.carrier, signers })).toEqual({
      kind: "failed",
      why: "other",
    });
  expect(chain.sent).toEqual([]);
  expect(signed).toEqual([]);
  expect(await page().send(pickup, { payer: all.carrier, signers: [all.giver] })).toMatchObject({
    kind: "ok",
  });
});

test("a lock is paid for and signed by its sponsor alone", async () => {
  const { chain, page, terms, signed, ...all } = await twoTrips();
  const open: Act = { kind: "open", terms: terms("a3") };
  for (const [payer, signers] of [
    [all.stranger, []],
    [all.carrier, [all.sponsor]],
    [all.sponsor, [all.carrier]],
  ] as const)
    expect(await page().send(open, { payer, signers: [...signers] })).toEqual({
      kind: "failed",
      why: "other",
    });
  expect(chain.sent).toEqual([]);
  expect(signed).toEqual([]);
  expect(await page().send(open, { payer: all.sponsor, signers: [] })).toMatchObject({ kind: "ok" });
});

test("the terms are read once: what the page has read before is not asked for again", async () => {
  const { chain, page, id, carrier, giver } = await twoTrips();
  let reads = 0;
  const { read } = chain;
  chain.read = (ids) => {
    reads++;
    return read(ids);
  };
  const own = page();
  expect(await own.read([id])).toMatchObject({ kind: "ok" });
  await own.send({ kind: "pickup", id }, { payer: carrier, signers: [giver] });
  expect(reads).toBe(1);
  // A page that never read it asks once, and then remembers.
  const later = page();
  await later.half({ kind: "pickup", id }, carrier);
  await later.half({ kind: "pickup", id }, giver);
  expect(reads).toBe(2);
});
