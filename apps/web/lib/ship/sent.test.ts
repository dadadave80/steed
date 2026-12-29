import { afterEach, beforeEach, expect, test } from "bun:test";
import { type Chain, WAYBILL_PIN } from "@steed/sdk/waybill-types";
import { Account, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { decodeReceiptLink } from "../../components/ship/receipt-link";
import { tripWords } from "../../components/ship/trip";
import { fakeSigner, fakeWorld, playWorld } from "./fake";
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
  const slow = {
    async send(_, { payer }) {
      await payer.transaction(tx.toXDR());
      expect(stored().receipts[id]?.hashes).toEqual([Buffer.from(tx.hash()).toString("hex")]);
      answered = true;
      return { kind: "silent", why: "timeout" };
    },
  } as Pick<Chain, "send" | "recordRefusal"> as Chain;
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
