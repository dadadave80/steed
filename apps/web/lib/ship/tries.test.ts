import { expect, test } from "bun:test";
import type { Waybill, WaybillState, WaybillTerms } from "@steed/sdk/waybill-types";
import { nextTry, type Seen, TRIES } from "./agreed";

const nonceOf = (attempt: number) => String(attempt).padStart(64, "0");
const terms = (attempt: number, more: Partial<WaybillTerms> = {}): WaybillTerms => ({
  nonce: nonceOf(attempt),
  sponsor: "shipper",
  carrier: "carrier",
  giver: "giver",
  receiver: "receiver",
  logger: "logger",
  pickup_fee: 100n,
  delivery_fee: 600n,
  bonus: 100n,
  pickup_by: 1600n,
  deliver_by: 2200n,
  prove_secs: 300,
  ...more,
});
const on = (attempt: number, state: WaybillState, id = `waybill ${attempt}`): Waybill => ({
  id,
  terms: terms(attempt),
  state,
  picked_at: 0,
  delivered_at: 0,
  closed_at: 0,
  root: null,
});
const signed = (attempt: number, more: Partial<WaybillTerms> = {}, id = `waybill ${attempt}`) => ({
  id,
  terms: terms(attempt, more),
});
const seen = (more: Partial<Seen> = {}): Seen => ({
  sponsor: "shipper",
  whole: true,
  ledger: [],
  signed: [],
  wanted: [],
  now: 1000,
  ...more,
});
const kind = (asked: number, more: Partial<Seen> = {}) => {
  const next = nextTry(asked, nonceOf, seen(more));
  return next.kind === "stop" ? `stop: ${next.why}` : next.kind;
};

test("a reader looks for tries 0 to 15", () => {
  expect(TRIES).toBe(16);
});

test("a trip nobody has locked starts at try 0, and at no other", () => {
  expect(kind(0)).toBe("open");
  expect(kind(1)).toBe("stop: try");
  expect(kind(1, { wanted: [nonceOf(1)] })).toBe("stop: try");
  expect(kind(-1)).toBe("stop: try");
  expect(kind(0.5)).toBe("stop: try");
});

test("a half-read ledger is not an empty one", () => {
  expect(kind(0, { whole: false })).toBe("stop: half-read ledger");
  expect(kind(0, { whole: false, ledger: [on(0, "Open")] })).toBe("stop: half-read ledger");
});

test("a try the ledger holds is locked, and no number from the server opens another", () => {
  for (const state of ["Open", "Moving", "Delivered", "Cold", "Warm"] as const) {
    const ledger = [on(0, state)];
    expect(nextTry(0, nonceOf, seen({ ledger }))).toEqual({ kind: "locked", waybill: on(0, state) });
    expect(kind(1, { ledger })).toBe("stop: try before");
    expect(kind(1, { ledger, wanted: [nonceOf(1)] })).toBe("stop: try before");
    expect(kind(2, { ledger, wanted: [nonceOf(2)] })).toBe("stop: try");
  }
});

test("a new try needs the one before refunded on the ledger and a press on Replace", () => {
  const ledger = [on(0, "Refunded")];
  expect(kind(0, { ledger })).toBe("stop: refunded try");
  expect(kind(1, { ledger })).toBe("stop: replace");
  expect(kind(1, { ledger, wanted: [nonceOf(2)] })).toBe("stop: replace");
  expect(kind(1, { ledger, wanted: [nonceOf(1)] })).toBe("open");
  expect(kind(2, { ledger, wanted: [nonceOf(1), nonceOf(2)] })).toBe("stop: try");
});

test("the next try is one more than the highest one found", () => {
  const ledger = [on(1, "Open"), null, on(0, "Refunded")];
  const wanted = [0, 1, 2, 3].map(nonceOf);
  expect(kind(0, { ledger, wanted })).toBe("stop: try");
  expect(kind(1, { ledger, wanted })).toBe("locked");
  expect(kind(2, { ledger, wanted })).toBe("stop: try before");
  expect(kind(3, { ledger, wanted })).toBe("stop: try");
  expect(kind(3, { ledger: [on(2, "Refunded")], wanted })).toBe("open");
  expect(kind(2, { ledger: [on(2, "Refunded")], wanted })).toBe("stop: refunded try");
  expect(kind(1, { ledger: [on(2, "Refunded")], wanted })).toBe("stop: try");
  // A try that is not shown is not taken for refunded.
  expect(kind(2, { ledger: [on(0, "Refunded")], wanted })).toBe("stop: try");
});

test("there is no try after the last one a reader looks for", () => {
  const ledger = [on(TRIES - 1, "Refunded")];
  expect(kind(TRIES, { ledger, wanted: [nonceOf(TRIES)] })).toBe("stop: try");
  expect(kind(TRIES - 1, { ledger: [on(TRIES - 2, "Refunded")], wanted: [nonceOf(TRIES - 1)] })).toBe(
    "open",
  );
});

test("a lock this browser signed counts where the ledger does not show it", () => {
  const mine = signed(0);
  expect(nextTry(0, nonceOf, seen({ signed: [mine] }))).toEqual({ kind: "again", signed: mine });
  expect(kind(1, { signed: [mine], wanted: [nonceOf(1)] })).toBe("stop: try before");
  // Shown by the ledger too, it is one waybill.
  expect(kind(0, { signed: [mine], ledger: [on(0, "Open")] })).toBe("locked");
  expect(kind(1, { signed: [mine], ledger: [on(0, "Refunded")], wanted: [nonceOf(1)] })).toBe("open");
});

test("signed terms whose pickup time has passed can never land, so the try is free again", () => {
  const late = signed(0, { pickup_by: 1000n });
  expect(kind(0, { signed: [late] })).toBe("open");
  expect(kind(0, { signed: [late], now: 999 })).toBe("again");
  // The number still counts: the server cannot go back, and cannot go on without a refund.
  expect(kind(1, { signed: [late], wanted: [nonceOf(1)] })).toBe("stop: try before");
  const after = signed(1, { pickup_by: 1000n });
  const refunded = { ledger: [on(0, "Refunded")], signed: [after] };
  expect(kind(0, refunded)).toBe("stop: try");
  expect(kind(1, refunded)).toBe("stop: replace");
  expect(kind(1, { ...refunded, wanted: [nonceOf(1)] })).toBe("open");
});

test("a lock the ledger once showed holds its try, even when the ledger no longer returns it", () => {
  const old = { ...signed(0, { pickup_by: 1000n }), landed: true };
  expect(kind(0, { signed: [old] })).toBe("stop: lost waybill");
  expect(kind(0, { signed: [old], now: 5_000_000 })).toBe("stop: lost waybill");
  expect(kind(1, { signed: [old], wanted: [nonceOf(1)] })).toBe("stop: try before");
  // While the ledger returns it, it is that waybill, in whatever state it is.
  expect(kind(0, { signed: [old], ledger: [on(0, "Cold")] })).toBe("locked");
  expect(kind(1, { signed: [old], ledger: [on(0, "Refunded")], wanted: [nonceOf(1)] })).toBe("open");
});

test("two waybills under one nonce stop the lock", () => {
  expect(kind(0, { ledger: [on(0, "Open"), on(0, "Refunded", "a twin")] })).toBe("stop: twin");
  expect(kind(1, { ledger: [on(0, "Refunded"), on(0, "Refunded", "a twin")] })).toBe("stop: try before");
  const two = [signed(0), signed(0, { deliver_by: 2300n }, "other terms")];
  expect(kind(0, { signed: two })).toBe("stop: twin");
  // The same waybill read twice is one waybill.
  expect(kind(0, { ledger: [on(0, "Open"), on(0, "Open")] })).toBe("locked");
});

test("another shipper's waybill is not this trip's try", () => {
  const theirs = { ...on(0, "Open"), terms: terms(0, { sponsor: "somebody" }) };
  expect(kind(0, { ledger: [theirs] })).toBe("open");
  expect(kind(0, { signed: [signed(0, { sponsor: "somebody" })] })).toBe("open");
});
