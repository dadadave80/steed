// The shape of what the server answers about a private order. It says nothing about whether the answer is true. It only
// keeps a broken or changed answer from reaching a page or this browser's book.
import { isRef } from "@steed/sdk/private";
import type {
  FullFacts,
  InviteFacts,
  MySeat,
  OrderFacts,
  ReportFacts,
  SeatFacts,
  TripFacts,
} from "@steed/sdk/private-wire";
import type { Ledger } from "@steed/sdk/shipment-wire";
import { StrKey } from "@stellar/stellar-sdk";

const STATES = ["open", "moving", "delivered", "cold", "warm", "refunded"];
const isWhole = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
const isTime = (value: unknown) => value === null || isWhole(value);
const isText = (value: unknown) => value === null || typeof value === "string";
const isHex = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const isAmount = (value: unknown) => typeof value === "string" && /^\d{1,30}$/.test(value);
const isAddress = (value: unknown) =>
  typeof value === "string" && (StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value));
const isSlot = (value: unknown) =>
  typeof value === "string" && /^(carrier:[1-6]|stop:[0-6])$/.test(value);
const orNone = (value: unknown, check: (value: unknown) => boolean) => value === null || check(value);

const isTrip = (t: TripFacts) =>
  [t.position, t.attempt, t.registeredAt].every(isWhole) &&
  isHex(t.waybillId) &&
  [t.carrier, t.giver, t.receiver].every(isAddress) &&
  orNone(t.state, (state) => STATES.includes(String(state))) &&
  (t.terms === null ||
    ([t.terms.pickupFee, t.terms.deliveryFee, t.terms.bonus].every(isAmount) &&
      [t.terms.pickupBy, t.terms.deliverBy, t.terms.proveSecs].every(isWhole))) &&
  orNone(t.logger, isHex) &&
  orNone(t.root, isHex) &&
  [t.pickedAt, t.deliveredAt, t.closedAt, t.seenLedger, t.seenAt].every(isTime);
const isReport = (r: ReportFacts) =>
  isHex(r.id) &&
  isHex(r.waybillId) &&
  [r.position, r.attempt, r.createdAt].every(isWhole) &&
  isAddress(r.signer) &&
  typeof r.box === "string";
const isSeat = (s: SeatFacts) =>
  isSlot(s.slot) &&
  [s.round, s.expiresAt, s.pageRevision].every(isWhole) &&
  [s.company, s.signs].every((address) => orNone(address, isAddress)) &&
  isText(s.reply) &&
  [s.acceptedAt, s.removedAt].every(isTime);
const isPlace = (m: MySeat) =>
  isSlot(m.slot) &&
  [m.round, m.pageRevision, m.acceptedAt].every(isWhole) &&
  orNone(m.signs, isAddress) &&
  [m.page, m.reply, m.kept].every(isText);
const isLedger = (l: Ledger) =>
  [l.ledger, l.at].every(isTime) && typeof l.stale === "boolean" && isText(l.reason);
const isOrder = (f: OrderFacts) =>
  isRef(f.ref) &&
  ["shipper", "member"].includes(f.role) &&
  isAddress(f.shipper) &&
  [f.revision, f.createdAt, f.updatedAt, f.expiresAt, f.fullRevision ?? 0].every(isWhole) &&
  isLedger(f.ledger) &&
  f.trips.every(isTrip) &&
  f.mine.every(isPlace) &&
  (f.seats ?? []).every(isSeat) &&
  (f.reports ?? []).every(isReport);
const isFull = (f: FullFacts) =>
  isRef(f.ref) &&
  typeof f.box === "string" &&
  isLedger(f.ledger) &&
  f.trips.every(isTrip) &&
  f.reports.every(isReport);
const isInvite = (i: InviteFacts) =>
  i.accepted === true ||
  (i.accepted === false &&
    isRef(i.ref) &&
    isSlot(i.slot) &&
    [i.round, i.expiresAt].every(isWhole) &&
    isAddress(i.shipper) &&
    typeof i.box === "string");

/** Whether an answer has its shape. A field that is not there at all counts as a wrong one. */
const has =
  <T>(check: (value: T) => boolean) =>
  (value: T): boolean => {
    try {
      return check(value);
    } catch {
      return false;
    }
  };
export const HAS = {
  order: has(isOrder),
  full: has(isFull),
  invite: has(isInvite),
  place: has(isPlace),
  report: has(isReport),
  time: isWhole,
};
