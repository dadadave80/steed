"use client";

import { refOf } from "@steed/sdk/private";
import {
  decodeLink,
  shipmentId as idOf,
  moneyOf,
  orderHash,
  parseReport,
  type ReportFields,
  readToken,
  type ShipmentLink,
} from "@steed/sdk/shipment";
import { checkShipment, type ShipmentCheck, type Verdict } from "@steed/sdk/shipment-check";
import type { Mode, SharedShipment, Trip } from "@steed/sdk/shipment-wire";
import type { Waybill } from "@steed/sdk/waybill-types";
import { Keypair } from "@stellar/stellar-sdk";
import Link from "next/link";
import { type ReactNode, useEffect, useState } from "react";
import { shortAddress } from "../../lib/ship/board";
import { type Vouched as Tie, vouch as tie } from "../../lib/ship/private/vouch";
import { beforePickup, FULL } from "../../lib/ship/private/words";
import { EXAMPLE_LINK } from "../../lib/ship/release";
import { receiptHref } from "../../lib/ship/sent";
import { type ShipApi, ShipFault } from "../../lib/ship/types";
import { hours, NOT_INSIDE, num, SIMULATED, statusTone, statusWords, xlm } from "../../lib/ship/words";
import { type Coin, Coins, wayOf } from "./coins";
import { goodsWords, noteLine } from "./order-text";
import {
  type Claim,
  Claims,
  CopyLink,
  count,
  ledger,
  type Mark,
  onDay,
  PaperEnd,
  type Reader,
  sameDay,
  TryAgain,
  upper,
  within,
} from "./paper";
import { putPlace } from "./shipment-place";
import { Unbroken, Whole } from "./whole";

type Fault = "missing" | "version" | "damaged" | "contract" | "address";
/** The link after its own checks. Nothing has been asked of anybody yet. */
export function openLink(
  shipmentId: string,
  fragment: string,
  contract?: string,
): ShipmentLink | { fault: Fault } {
  const link = decodeLink(fragment, contract);
  if ("fault" in link) return link;
  return idOf(link) === shipmentId ? link : { fault: "address" };
}

/** Asks Steed's server for its copy: names, the order text and the reports. No cookie goes with it. */
export const fetchShared: ShipApi["shared"] = async (shipmentId, token) => {
  const answer = await fetch(`/api/v1/public/shipments/${shipmentId}`, {
    headers: { "Steed-Read": token },
    credentials: "omit",
    cache: "no-store",
    referrerPolicy: "no-referrer",
  });
  if (!answer.ok) throw new ShipFault(answer.status, "SHARED", "Steed did not send its copy.");
  return (await answer.json()) as SharedShipment;
};
async function shared(shipmentId: string, token: string) {
  if (process.env.NEXT_PUBLIC_STEED_SHIP_FAKE === "1")
    return (await (await import("../../lib/ship/fake")).pageWorld()).api
      .as("")
      .shared(shipmentId, token);
  return fetchShared(shipmentId, token);
}
/** Steed's copy for this link. A private order's key is never sent: what opens its page is worked out from it. */
export async function copyFor(shipmentId: string, link: ShipmentLink): Promise<SharedShipment> {
  if (link.private) return (await import("../../lib/ship/client")).publicApi.full(link);
  return shared(shipmentId, readToken(link.key));
}

/** What a fault of copyFor says about the copy. One that says nothing is thrown again. */
export function whyAbsent(fault: unknown): "none" | "closed" {
  if (fault instanceof ShipFault && fault.status === 404) return "none";
  if (fault instanceof ShipFault && fault.code === "DAMAGED") return "closed";
  throw fault;
}

/** One trip as Stellar has it. mode is Steed's word and only a word. */
export type PaperTrip = { index: number; attempt: number; waybill: Waybill; trip: Trip };
export type PaperReport = { fields: ReportFields; note: string; index: number; passkey: boolean };
type SentReport = { text: string; signature: string; note: string };
/**
 * What the signatures of companies with a passkey are worth, by the words and the signature. bad: no passkey signed
 * these words. yes and no: whether the passkey that did owns the company now. silent: Stellar did not say.
 */
export type Vouched = ReadonlyMap<string, "bad" | "yes" | "no" | "silent">;
const signedAs = ({ text, signature }: SentReport) => `${signature}\n${text}`;
/** Steed's copy after the browser has checked what can be checked in it. */
export type Copy = {
  names: Map<string, string>;
  /** By a stop's position and its company, since one company may stand at two stops, and two at one. */
  places: Map<string, string>;
  /** Of a private order, by the same: the name that the shipper wrote for the stop. Not where Stellar has two there. */
  stopNames: Map<string, string>;
  /** The companies whose name in names is one that the shipper wrote. */
  wrote: Set<string>;
  /** The stops where Steed's copy has another company than Stellar does. They get no name. */
  untied: Set<number>;
  /**
   * By position and company: the usual address of a company whose address on Stellar was made for this order, as it
   * claims. checked is what the answer about it is kept under.
   */
  usual: Map<string, { address: string; name: string | null; checked: string }>;
  modes: Map<string, Mode>;
  trips: number;
  /** null: the text is not the order these waybills were opened for, so nothing of it is kept. */
  order: { number: string; goods: SharedShipment["goods"]; note: string } | null;
  reports: PaperReport[];
  /** Reports that did not check. They are counted and not shown. */
  refused: number;
  /** Signed reports about a waybill this page has not read. That is no fault of the report. */
  unplaced: number;
  /** Signed well, with a passkey that does not own the company now. */
  disowned: number;
  /** Signed well with a passkey, and nobody has said yet whose it is. asked: Stellar was asked and did not answer. */
  open: { asked: number; waiting: number };
};
export type Found = { check: ShipmentCheck; now: number };

/**
 * Who stood at each stop of a private order, as far as the link's two ends and the checked waybills say: every stop but
 * the first as the receiver of the trip that ends there, every one but the last as the giver of the first try of the
 * trip that leaves it. Steed's list of stops has no say in it. A stop with two companies here is nobody's.
 */
function stoodAt(link: ShipmentLink, last: number, tries: ShipmentCheck["tries"]) {
  const at = Array.from({ length: last + 1 }, () => new Set<string>());
  at[0]?.add(link.origin);
  at[last]?.add(link.destination);
  for (const { index, attempt, waybill } of tries) {
    at[index]?.add(waybill.terms.receiver);
    if (attempt === 0) at[index - 1]?.add(waybill.terms.giver);
  }
  return at;
}

/** Looks at everything Steed sent. A name is only a claim. The order and each report either check or are dropped. */
export function readCopy(
  sent: SharedShipment,
  link: ShipmentLink,
  tries: ShipmentCheck["tries"],
  vouched?: Vouched,
): Copy {
  let order: Copy["order"] = null;
  /** Of a private order: its stops as the shipper wrote them. */
  let written: { name: string; place: string }[] = [];
  if (orderHash(new TextEncoder().encode(sent.orderFile)) === link.orderHash) {
    const { number, goods, note, stops } = JSON.parse(sent.orderFile) as Record<string, unknown>;
    if (!Array.isArray(goods)) throw Error("The order has no goods");
    if (link.private) {
      if (!Array.isArray(stops)) throw Error("The order has no stops");
      written = stops.map((s) => ({ name: String(s.name), place: String(s.place) }));
    }
    order = {
      number: String(number),
      goods: goods.map((g) => ({
        name: String(g.name),
        quantity: Number(g.quantity),
        unit: String(g.unit),
      })),
      note: typeof note === "string" ? note : "",
    };
  }

  const names: Copy["names"] = new Map();
  const wrote: Copy["wrote"] = new Set();
  const stopNames: Copy["stopNames"] = new Map();
  const places: Copy["places"] = new Map();
  const carriers = new Set(tries.map((t) => t.waybill.terms.carrier));
  // At a later try the last carrier may hand the box over, which puts it at no stop.
  const atStops = new Set([
    ...[link.origin, link.destination],
    ...tries.flatMap(({ attempt, waybill: { terms } }) =>
      attempt ? [terms.receiver] : [terms.giver, terms.receiver],
    ),
  ]);
  /**
   * The one way to a name. In a private order the shipper's text names the stops. A carrier and the shipper have their
   * own word for themselves, where Stellar and the link say that they are it and they stand at no stop. No other name
   * that Steed sends counts, whatever list it comes in.
   */
  const put = (address: string, name: unknown, from: "text" | "carrier" | "shipper" | "elsewhere") => {
    const own =
      from === "carrier" ? carriers.has(address) : from === "shipper" && address === link.sponsor;
    if (link.private && from !== "text" && (!own || atStops.has(address))) return;
    if (typeof name !== "string" || !name || names.has(address)) return;
    names.set(address, name);
    if (from === "text") wrote.add(address);
  };

  const stood = order && link.private ? stoodAt(link, written.length - 1, tries) : [];
  // Steed may say nothing of a stop. It may not say another company than Stellar does.
  const untied = new Set(
    sent.stops.flatMap(({ position, company }) =>
      company && stood[position]?.size && !stood[position].has(company.address) ? [position] : [],
    ),
  );
  stood.forEach((companies, position) => {
    const stop = written[position];
    if (!stop || untied.has(position)) return;
    for (const address of companies) {
      places.set(`${position} ${address}`, stop.place);
      if (companies.size > 1) continue;
      stopNames.set(`${position} ${address}`, stop.name);
      put(address, stop.name, "text");
    }
  });
  for (const { position, company, name, place } of sent.stops) {
    if (!link.private) places.set(`${position} ${company?.address}`, place);
    if (company) put(company.address, company.name || name, "elsewhere");
  }
  for (const { carrier, giver, receiver } of sent.trips) {
    if (carrier) put(carrier.address, carrier.name, "carrier");
    for (const company of [giver, receiver])
      if (company) put(company.address, company.name, "elsewhere");
  }
  put(sent.shipper.address, sent.shipper.name, "shipper");

  const reports: PaperReport[] = [];
  const dropped = { refused: 0, unplaced: 0, disowned: 0, asked: 0, waiting: 0 };
  for (const report of sent.reports) {
    const checked = checkReport(report, tries, vouched);
    if (typeof checked === "string") dropped[checked]++;
    else reports.push(checked);
  }
  // A private order's copy counts the reports that did not open. They do not check either.
  for (const { count, unread } of sent.badReports ?? []) {
    dropped.refused += count;
    dropped.asked += unread;
  }
  const { refused, unplaced, disowned, ...open } = dropped;
  reports.sort((a, b) => a.index - b.index || a.fields.time - b.fields.time);
  return {
    names,
    places,
    stopNames,
    wrote,
    untied,
    usual: new Map(
      sent.stops.flatMap(({ position, company }) =>
        company?.usual && stood[position]?.has(company.address) && !untied.has(position)
          ? [
              [
                `${position} ${company.address}`,
                { address: company.usual, name: company.name, checked: checkedAs(position, company) },
              ] as const,
            ]
          : [],
      ),
    ),
    modes: new Map(sent.trips.flatMap((t) => (t.waybillId ? [[t.waybillId, t.mode] as const] : []))),
    trips: stood.length ? stood.length - 1 : Math.max(0, ...sent.trips.map((t) => t.position)),
    order,
    reports,
    refused,
    unplaced,
    disowned,
    open,
  };
}
/**
 * "refused" unless the stop it names signed exactly these words, in the role it had on that trip. "unplaced" when the
 * signature is good and the trip is not among the ones this page has read. The rest is about a passkey: "waiting" until
 * its signature has been looked at, "disowned" and "asked" as Stellar answered.
 */
export function checkReport(
  report: SentReport,
  tries: ShipmentCheck["tries"],
  vouched?: Vouched,
): PaperReport | "refused" | "unplaced" | "disowned" | "asked" | "waiting" {
  const fields = parseReport(report.text);
  if (!fields) return "refused";
  const note = report.note ? orderHash(new TextEncoder().encode(report.note)) : "0".repeat(64);
  if (note !== fields.note) return "refused";
  const passkey = fields.stop.startsWith("C");
  const said = vouched?.get(signedAs(report));
  if (passkey && !said) return "waiting";
  if (passkey ? said === "bad" : !signedByKey(fields.stop, report)) return "refused";
  const about = tries.find((t) => t.waybill.id === fields.waybill);
  if (!about) return "unplaced";
  if (about.waybill.terms[fields.role] !== fields.stop) return "refused";
  if (passkey && said !== "yes") return said === "no" ? "disowned" : "asked";
  return { fields, note: report.note, index: about.index, passkey };
}
function signedByKey(stop: string, { text, signature }: SentReport): boolean {
  try {
    const bytes = Uint8Array.from(atob(signature), (c) => c.charCodeAt(0));
    return Keypair.fromPublicKey(stop).verifyMessage(text, bytes);
  } catch {
    return false;
  }
}

/**
 * Looks at every report that a company with a passkey signed: the signature here, and then its owner on Stellar. What
 * known already says is not asked again, except where Stellar was silent.
 */
export async function vouch(
  { reports }: Pick<SharedShipment, "reports">,
  known: Vouched = new Map(),
  owns: typeof import("@steed/accounts/owned").ownsNow = async (owner) =>
    (await import("@steed/accounts/owned")).ownsNow(owner),
): Promise<Vouched> {
  const byPasskey = reports.filter((r) => parseReport(r.text)?.stop.startsWith("C"));
  if (!byPasskey.length) return known;
  const { readStatement } = await import("@steed/sdk/statement");
  const asked = new Map<string, ReturnType<typeof owns>>();
  const answers = byPasskey.map(async (report) => {
    const key = signedAs(report);
    const before = known.get(key);
    if (before && before !== "silent") return [key, before] as const;
    const proof = await readStatement(report.text, report.signature);
    if (!proof) return [key, "bad"] as const;
    const owner = { ...proof, address: parseReport(report.text)?.stop ?? "" };
    // One company files several reports with one passkey. Stellar is asked once.
    const who = JSON.stringify(owner);
    const answer = asked.get(who) ?? owns(owner);
    asked.set(who, answer);
    return [key, await answer.catch(() => "silent" as const)] as const;
  });
  return new Map(await Promise.all(answers));
}

/** Why Steed's copy is not here, once it was asked for. */
const absent = {
  down: "Steed is not answering.",
  none: "Steed has no copy for this link.",
  closed: "Steed's copy does not open with this link.",
} as const;
type Absent = keyof typeof absent;

/** checking: Stellar has not answered yet. kept: the last answer, still shown while Stellar is silent. */
export type PublicView = {
  shipmentId: string;
  link: ShipmentLink | { fault: Fault } | null;
  found: Found | null;
  stale?: boolean;
  /** Steed's copy as sent, or why there is none. closed: it came, and this link does not open it. */
  sent: SharedShipment | "waiting" | Absent;
  /** What is known of the reports in sent that a passkey signed. */
  vouched?: Vouched;
  /** By checkedAs: whether the made address at a stop is tied to the company it claims. */
  made?: ReadonlyMap<string, Tie["kind"]>;
};

type Checked = Map<string, Tie["kind"]>;
type Place = NonNullable<SharedShipment["stops"][number]["company"]>;
/**
 * An answer about a made address is kept under everything that was checked. With one of these changed, the page has no
 * answer until it has checked again.
 */
export const checkedAs = (position: number, { address, usual, name, statement }: Place) =>
  JSON.stringify([position, address, usual, name, statement]);
/** Asks once about each made address, and again where Stellar was silent. */
export async function tieStops(
  sent: Pick<SharedShipment, "stops">,
  ref: string,
  made: Checked,
  put: (made: Checked) => void,
  ask: typeof tie = tie,
) {
  // One stop at a time.
  for (const { position, company } of sent.stops) {
    if (!company?.usual) continue;
    const here = checkedAs(position, company);
    const before = made.get(here);
    if (before && before !== "silent") continue;
    const said = await ask(ref, [{ slot: `stop:${position}`, company }]).catch(() => null);
    made.set(here, said?.kind ?? "silent");
    put(new Map(made));
  }
}

const short = (address: string) => `Company ${address.slice(0, 4)}…${address.slice(-4)}`;
const paidIn = (t: PaperTrip) => moneyOf([t.trip]);
const total = (w: Waybill) => w.terms.pickup_fee + w.terms.delivery_fee + w.terms.bonus;

function asTrip(
  t: ShipmentCheck["tries"][number],
  now: number,
  who: (a: string) => string,
  mode?: Mode,
): Trip {
  const { waybill: w, index, attempt } = t;
  const company = (address: string) => ({ address, name: who(address) });
  return {
    position: index,
    attempt,
    live: true,
    mode: mode ?? "other",
    carrier: company(w.terms.carrier),
    giver: company(w.terms.giver),
    receiver: company(w.terms.receiver),
    terms: {
      pickupFee: String(w.terms.pickup_fee),
      deliveryFee: String(w.terms.delivery_fee),
      bonus: String(w.terms.bonus),
      pickupBy: Number(w.terms.pickup_by),
      deliverBy: Number(w.terms.deliver_by),
      proveSecs: w.terms.prove_secs,
    },
    logger: w.terms.logger,
    waybillId: w.id,
    status: w.state.toLowerCase() as Trip["status"],
    pickedAt: w.picked_at || null,
    deliveredAt: w.delivered_at || null,
    closedAt: w.closed_at || null,
    root: w.root,
    hashes: {},
    seenLedger: null,
    seenAt: now,
  };
}

/** Everything the page says, worked out once from what the ledger answered and what checked in Steed's copy. */
export function shipmentPaper(view: PublicView) {
  const { link, found, sent } = view;
  const open = link && !("fault" in link) ? link : null;
  const check = found?.check ?? null;
  const now = found?.now ?? 0;
  let copy: Copy | null = null;
  let state: "waiting" | Absent | "here" = typeof sent === "string" ? sent : "here";
  if (open && typeof sent !== "string")
    try {
      copy = readCopy(sent, open, check?.tries ?? [], view.vouched);
    } catch {
      // What came back is not a shipment. That is the same as no answer.
      state = "down";
    }
  const who = (address: string) => copy?.names.get(address) ?? short(address);
  const trips: PaperTrip[] = (check?.tries ?? []).map((t) => ({
    ...t,
    trip: asTrip(t, now, who, copy?.modes.get(t.waybill.id)),
  }));
  const order = copy?.order ? `Order ${copy.order.number}` : "This shipment";
  return { view, open, check, now, copy, state, who, trips, order };
}
type Paper = ReturnType<typeof shipmentPaper>;

const moved = (t: PaperTrip) => t.waybill.picked_at > 0;
const list = (parts: (string | number)[]) =>
  parts.length < 2 ? String(parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
const ABSENT = "Not on the ledger";
const OTHER_CONTRACT = "The contract is not the one this reader knows";
/** Why no waybill of the link could be read. Null when one was, or when one was read and does not belong. */
function blankOf({ check, trips }: Pick<Paper, "check" | "trips">): "absent" | "contract" | null {
  if (!check || trips.length) return null;
  if (check.faults.includes(OTHER_CONTRACT)) return "contract";
  return check.dropped.length && check.dropped.every((d) => d.why === ABSENT) ? "absent" : null;
}
const CAREFUL = "Not every trip is proven sealed and cold. Check the goods before anyone uses them.";

const faults: Record<Fault, [string, string]> = {
  missing: [
    "This link is not complete.",
    "The part after the # is missing. Ask the sender for the whole link.",
  ],
  damaged: [
    "This link is not complete.",
    "The part after the # was changed or cut short. Ask the sender for the whole link.",
  ],
  version: [
    "This page cannot read this link.",
    "It was made for another version of Steed. Nothing was checked.",
  ],
  contract: ["This link points at a different contract.", "Nothing was checked."],
  address: ["This link does not fit its own address.", "Do not rely on it."],
};

/** Where the box is, in the words of the company that signed for it last. */
function whereabouts({ check, trips, copy, who, now, order }: Paper): string {
  const last = trips
    .filter(moved)
    .sort((a, b) => a.waybill.picked_at - b.waybill.picked_at)
    .at(-1);
  const box = check?.box;
  if (!last || !box) return `${order} has not started.`;
  const since = `since ${moment(box.since, now)}`;
  const { waybill: w, index } = last;
  if (w.delivered_at) return `The box is at ${who(box.with)} ${since}.`;
  if (w.closed_at || now >= Number(w.terms.deliver_by))
    return `The box is with ${who(box.with)} ${since}. It was never signed for.`;
  const of = copy && copy.trips >= index ? ` of ${copy.trips}` : "";
  return `The box is on trip ${index}${of}, with ${who(box.with)} ${since}.`;
}
/** Hours and minutes, with the day when it is not the ledger's own. */
const moment = (time: number, now: number) =>
  sameDay(time, now) ? hours(time) : `${hours(time)} on ${onDay(time)}`;

function headline(paper: Paper): { title: string; line: string | null; warning?: boolean } {
  const { view, open, check, trips, order } = paper;
  if (view.link && "fault" in view.link) {
    const [title, line] = faults[view.link.fault];
    return { title, line };
  }
  if (!open || !check)
    return {
      title: `Reading ${order === "This shipment" ? "this shipment" : order} from Stellar.`,
      line: "The amounts stay blank until the contract answers.",
    };
  if (check.state === "unread")
    return {
      title: "Stellar is not answering. Nothing here is confirmed.",
      line: "That does not make this shipment false.",
    };
  // Every waybill gone is what a shipment looks like once Stellar has put it away. It is no proof of a false link.
  const blank = blankOf(paper);
  if (blank === "absent")
    return {
      title: "Stellar does not have these waybills now. This page cannot read them.",
      line: "They were never opened, or their storage has run out. Nothing here is confirmed.",
    };
  if (blank === "contract")
    return {
      title: "This page cannot read the contract now. Nothing here is confirmed.",
      line: "Stellar answered, but its contract is not the one this page knows. That does not make this shipment false.",
    };
  if (!trips.length && check.dropped.length)
    return {
      title: "None of these waybills belongs to this shipment.",
      line: "Do not rely on this link.",
    };
  // A try that never moved a box says nothing about the goods.
  const short = trips.filter((t) => moved(t) && t.waybill.state !== "Cold");
  if (check.state === "fails" || check.rows.money === "does-not-hold")
    return {
      title: "This shipment does not check. Do not rely on it.",
      line: "At least one answer below does not hold.",
      warning: true,
    };
  if (check.state === "so-far") return { title: whereabouts(paper), line: null };
  // With one of the checks failed, the good sentence would say more than this page knows.
  if (!short.length)
    return Object.values(check.rows).includes("does-not-hold")
      ? { title: `${order} arrived.`, line: null }
      : { title: `${order} arrived. Every trip is proven sealed and cold.`, line: null };
  if (short.some((t) => t.waybill.state !== "Warm"))
    return { title: `${order} arrived.`, line: CAREFUL, warning: true };
  const which = [...new Set(short.map((t) => t.index))];
  return {
    title: `${order} arrived. ${which.length > 1 ? `Trips ${list(which)} were` : `Trip ${which[0]} was`} proven opened or out of range.`,
    line: CAREFUL,
    warning: true,
  };
}

const ends = { yes: "Holds", no: "Does not hold", later: "Cannot check now" } as const;
const marked: Record<Verdict, Mark> = {
  holds: ends.yes,
  "does-not-hold": ends.no,
  "cannot-check": ends.later,
};
const ordinal = ["first", "second", "third", "fourth", "fifth"];
const attempt = (n: number) => `${ordinal[n] ?? `number ${n + 1}`} try`;
const over = (t: PaperTrip) => t.waybill.closed_at > 0;

function moneyWords({ trips }: Paper) {
  const m = moneyOf(trips.map((t) => t.trip));
  const carriers = new Set(trips.filter((t) => paidIn(t).carriers).map((t) => t.waybill.terms.carrier));
  const sum = [
    m.carriers
      ? `${xlm(m.carriers)} to ${count(carriers.size)} ${carriers.size === 1 ? "carrier" : "carriers"}`
      : "",
    m.back ? `${xlm(m.back)} back to the shipper` : "",
    m.locked ? `${xlm(m.locked)} still locked` : "",
  ].filter(Boolean);
  return { line: `${sum.join(" + ")} = ${xlm(m.carriers + m.back + m.locked)} XLM.`, locked: m.locked };
}

/** One sentence of the check in this page's words: companies for addresses, clock times for seconds. */
function plain(words: string, { who, trips, now }: Paper): string {
  const gap =
    /^Gap before Trip (\d+), try \d+: the box was with ([CG]\w{55}), but ([CG]\w{55}) handed it over$/.exec(
      words,
    );
  if (gap) {
    const [, index, holder = "", giver = ""] = gap;
    const by = who(giver) === short(giver) ? "another company" : who(giver);
    return `The box was with ${who(holder)}. Trip ${index} was handed over by ${by}.`;
  }
  const twin = /^Two waybills claim to be trip (\d+), try (\d+)$/.exec(words);
  if (twin) {
    const [index, nth] = [Number(twin[1]), Number(twin[2]) - 1];
    const picked = trips.filter((t) => t.index === index && t.attempt === nth && moved(t)).length;
    if (picked > 1)
      return `Two waybills claim to be trip ${index}, ${attempt(nth)}, and a box was picked up on both.`;
    return `Trip ${index} was opened twice. The box ${picked ? "moved on one of them" : "has not moved on either"}.`;
  }
  return `${words
    .replace(/\b[CG][A-Z2-7]{55}\b/g, (address) => who(address))
    .replace(/, try (\d+)/g, (_, nth) => `, ${attempt(Number(nth) - 1)},`)
    .replace(/\b\d{10}\b/g, (time) => moment(Number(time), now))
    .replace(/,?$/, "")}.`;
}
// What the check says about the walk from stop to stop. Its other faults are about which waybills belong.
const WALK = /^Gap before|^Two trips were live| is out of order| came after trip /;

/** The ten questions. The verdicts on the first six, and on what is hidden, are the check's own. */
export function shipmentClaims(paper: Paper): Claim[] {
  const { check, trips, who, open, copy, state } = paper;
  const unread = !check || check.state === "unread";
  const waiting = !check;
  const wait = waiting ? "Waiting for Stellar." : "Stellar did not answer. Try again in a moment.";
  const blank = blankOf(paper);
  const row = (claim: string, key: keyof ShipmentCheck["rows"], why: () => ReactNode): Claim => {
    if (unread) return { claim, verdict: waiting ? "" : ends.later, why: wait };
    if (blank && key !== "onLedger")
      return { claim, verdict: ends.later, why: "This needs the waybills from Stellar first." };
    return { claim, verdict: marked[check.rows[key]], why: why() };
  };
  const no = (key: keyof ShipmentCheck["rows"]) => check?.rows[key] === "does-not-hold";
  const said = (walk: boolean) =>
    (check?.faults ?? [])
      .filter((words) => WALK.test(words) === walk)
      .map((words) => plain(words, paper))
      .join(" ");
  const n = trips.length;
  const numbers = [...new Set(trips.map((t) => t.index))];
  const foreign = leftOut(paper);

  // A box that is still on its way does not make the claim wrong. It can still arrive.
  const early = !!check && check.rows.destination !== "holds" && check.state === "so-far";
  const rows = [
    {
      ...row("Is every trip on Stellar?", "onLedger", () =>
        blank === "contract"
          ? "Stellar answered, but its contract is not the one this page knows. No waybill was read."
          : no("onLedger")
            ? foreign || said(false)
            : `The contract holds ${n} ${n === 1 ? "waybill. Its id fits its" : "waybills. Each id fits its"} own terms.${foreign ? ` ${foreign}` : ""}`,
      ),
      ...(blank === "contract" ? { verdict: ends.later } : {}),
    },
    row("Are they one shipment?", "oneShipment", () => {
      if (!n) return "None of these waybills belongs to this shipment.";
      if (no("oneShipment")) return said(false);
      return n === 1
        ? `It was opened by the shipper for this order, as trip ${numbers[0]}.`
        : `${n === 2 ? "Both" : `All ${count(n)}`} were opened by one shipper for this order, as ${numbers.length > 1 ? "trips" : "tries of trip"} ${list(numbers)}.`;
    }),
    row("Did the box change hands with no gap?", "custody", () => {
      if (!n) return "There is no waybill to follow.";
      if (no("custody")) return said(true);
      return trips.some(moved)
        ? "Each handoff was signed by the company that held the box, in order."
        : "Nobody has picked up the box yet.";
    }),
    {
      ...row("Did it reach the last stop the shipper named?", "destination", () => {
        if (check?.rows.destination === "holds" && open)
          return (
            <>
              The last signature is {who(open.destination)}
              {!(open.private ? copy?.wrote : copy?.names)?.has(open.destination)
                ? "'s."
                : `'s. ${open.private ? FULL.wroteName : "The name is Steed's word."}`}{" "}
              The address is in the shipment id.
            </>
          );
        return `Not by what is shown here. ${whereabouts(paper)}`;
      }),
      ...(early ? { verdict: ends.later } : {}),
    },
    row("Does the money add up?", "money", () => {
      if (!n) return "There is no waybill to add up.";
      if (no("money"))
        return "The times, the state and the amounts of a waybill do not fit the contract's own rules.";
      const { line, locked } = moneyWords(paper);
      return `${line}${locked ? "" : " The contract holds nothing more for these waybills."}`;
    }),
    row("Is each trip's result the contract's own?", "results", () => {
      return n
        ? trips
            .map(
              (t) =>
                `Trip ${t.index}${t.attempt || trips.some((o) => o !== t && o.index === t.index) ? `, ${attempt(t.attempt)}` : ""}: ${over(t) ? result(t, paper.now) : "Not over yet."}`,
            )
            .join(" ")
        : "There is no trip to read a result from.";
    }),
  ];
  const steed = (claim: string, words: string): Claim => ({
    claim,
    verdict: state === "waiting" ? "" : ends.later,
    why: state === "waiting" ? "Waiting for Steed's copy." : words,
  });
  const missing = state in absent ? absent[state as Absent] : "";
  rows.push(
    unread
      ? {
          claim: "Is this the order they were opened for?",
          verdict: waiting ? "" : ends.later,
          why: wait,
        }
      : !copy
        ? steed("Is this the order they were opened for?", missing)
        : {
            claim: "Is this the order they were opened for?",
            verdict: copy.order ? ends.yes : ends.no,
            why: copy.order
              ? "The order text has the fingerprint in this link."
              : "The order Steed sent is not the one these waybills were opened for. It is not shown.",
          },
  );
  const reports = "Did the stops sign these reports?";
  if (unread) rows.push({ claim: reports, verdict: waiting ? "" : ends.later, why: wait });
  else if (!copy) rows.push(steed(reports, missing));
  else {
    const { reports: shown, refused, unplaced, disowned, open: undecided } = copy;
    const good = shown.length
      ? `${shown.length === 1 ? "1 report. It" : `${shown.length} reports. Each`} was signed by the stop it names, about the trip it names. A report is one company's statement.`
      : "";
    const far = unplaced
      ? `${unplaced === 1 ? "One report is about a trip" : `${upper(count(unplaced))} reports are about trips`} this page has not read. ${unplaced === 1 ? "It is" : "They are"} not shown.`
      : "";
    const not = (n: number) => `${n === 1 ? "It is" : "They are"} not shown.`;
    const bad = [
      refused
        ? `${refused === 1 ? "One report does" : `${refused} reports do`} not check. ${not(refused)}`
        : "",
      disowned
        ? `${disowned === 1 ? "One report was" : `${disowned} reports were`} signed with a passkey that does not own this company now. ${not(disowned)}`
        : "",
    ].filter(Boolean);
    const { asked, waiting: early } = undecided;
    const silent = asked
      ? `Stellar did not answer, so ${asked === 1 ? "this report" : `${asked} reports`} could not be checked yet.`
      : early
        ? "Waiting for Stellar."
        : "";
    rows.push(
      bad.length
        ? { claim: reports, verdict: ends.no, why: [...bad, far, silent].filter(Boolean).join(" ") }
        : good || far || silent
          ? {
              claim: reports,
              verdict: far || asked ? ends.later : early ? "" : ends.yes,
              why: [good, far, silent].filter(Boolean).join(" "),
            }
          : { claim: reports, verdict: ends.later, why: "Steed has no report from a stop yet." },
    );
  }
  rows.push(
    waiting
      ? { claim: "Is anything hidden?", verdict: "", why: "Searching the last 7 days." }
      : row("Is anything hidden?", "hidden", () => {
          const extra = trips.filter((t) => !open?.waybillIds.includes(t.waybill.id));
          const more = extra.length
            ? `This link does not list ${extra.length === 1 ? "a waybill" : `${extra.length} waybills`} of trip ${list([...new Set(extra.map((t) => t.index))])}. The search found ${extra.length === 1 ? "it, and it is" : "them, and they are"} shown here. `
            : "";
          if (check?.rows.hidden === "holds")
            return extra.length
              ? `${more}Searched the last 7 days.`
              : "No other waybill of this shipper belongs to this shipment. Searched the last 7 days.";
          if (no("hidden")) return more ? `${more}Ask the sender for a fresh link.` : said(false);
          // The oldest signature counts: a shipment that began before the servers' memory stays out of reach.
          const began = Math.min(
            paper.now,
            ...trips.map((t) => t.waybill.picked_at || t.waybill.closed_at || paper.now),
          );
          return paper.now - began < 7 * 86_400
            ? `${more}The search did not finish. Try again in a moment.`
            : `${more}Public servers keep about seven days of events. After that this page cannot prove that nothing is hidden.`;
        }),
    {
      claim: "Did the loggers tell the truth?",
      verdict: "Cannot be checked",
      why: "A proof covers the record, not the box. And no record covers a box while it sits at a stop.",
    },
  );
  return rows;
}

/** The link's waybills that take no part, and why. */
function leftOut({ check }: Paper) {
  const dropped = check?.dropped ?? [];
  const absent = dropped.filter((d) => d.why === ABSENT).length;
  const other = dropped.length - absent;
  const say = (n: number, one: string, more: string) =>
    n ? (n === 1 ? one : `${upper(count(n))} ${more}`) : "";
  return [
    say(
      other,
      "One waybill in this link is not part of this shipment. It is left out.",
      "waybills in this link are not part of this shipment. They are left out.",
    ),
    say(
      absent,
      "One waybill in this link is not on Stellar now. It was never opened, or its storage has run out.",
      "waybills in this link are not on Stellar now. They were never opened, or their storage has run out.",
    ),
  ]
    .filter(Boolean)
    .join(" ");
}
const result = (t: PaperTrip, now: number) => statusWords({ ...t.trip, attempt: 0 }, now);

function notesOf(paper: Paper): string[] {
  const { check, trips, copy, open, who } = paper;
  // The link's own gaps and an address with two roles have their own words, above and below.
  const notes = (check?.notes ?? [])
    .filter((words) => !/^The link did not list|^One address has/.test(words))
    .map((words) => plain(words, paper));
  const { sponsor } = open ?? { sponsor: "" };
  const stops = new Set(trips.flatMap((t) => [t.waybill.terms.giver, t.waybill.terms.receiver]));
  const carriers = new Set(trips.map((t) => t.waybill.terms.carrier));
  if (stops.has(sponsor)) notes.push(FULL.shipperStop);
  if (carriers.has(sponsor)) notes.push("The shipper is also a carrier here.");
  if ([...carriers].some((address) => stops.has(address))) notes.push(FULL.carrierStop);
  // The same of a company behind a made address, once that address is tied to it.
  const tied = [...(copy?.usual.values() ?? [])].flatMap(({ address, checked }) =>
    paper.view.made?.get(checked) === "ok" ? [address] : [],
  );
  if (tied.includes(sponsor) && !stops.has(sponsor)) notes.push(FULL.shipperStop);
  if (tied.some((address) => carriers.has(address))) notes.push(FULL.carrierStop);
  const reports = copy?.reports ?? [];
  const said = new Set<string>();
  for (const { fields, index } of reports) {
    const twin = reports.some(
      ({ fields: f }) =>
        f !== fields &&
        f.waybill === fields.waybill &&
        f.stop === fields.stop &&
        f.role === fields.role &&
        (f.counted !== fields.counted || f.condition !== fields.condition),
    );
    if (twin)
      said.add(`${who(fields.stop)} signed two reports about trip ${index}. They say different things.`);
    if (
      fields.condition === "opened" &&
      trips.some((t) => t.waybill.id === fields.waybill && t.waybill.state === "Cold")
    )
      said.add(
        `The proof and ${who(fields.stop)} do not agree about trip ${index}. One of the two is wrong.`,
      );
  }
  return [...notes, ...said];
}

const modes: Record<Mode, string> = { boat: "Boat", truck: "Truck", drone: "Drone", other: "" };
/** What the address on Stellar has to do with a company, said only as far as its statement checks. */
function Made({ own, kind }: { own: { address: string; name: string | null }; kind: Tie["kind"] }) {
  const [copied, setCopied] = useState(false);
  if (kind !== "ok") return <span className="doc-made"> {FULL[kind]}</span>;
  return (
    <span className="doc-made">
      {" "}
      {beforePickup.ok(shortAddress(own.address), own.name)} <Whole address={own.address} />{" "}
      <button
        type="button"
        className="link"
        onClick={() =>
          void navigator.clipboard?.writeText(own.address).then(
            () => setCopied(true),
            () => setCopied(false),
          )
        }
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </span>
  );
}
function Stop(props: { at: number; address: string; paper: Paper; last?: boolean }) {
  const { at, address, paper, last } = props;
  const here = `${at} ${address}`;
  const place = paper.copy?.places.get(here);
  const own = paper.copy?.usual.get(here);
  const made = own && paper.view.made?.get(own.checked);
  const untied = !!paper.copy?.untied.has(at);
  return (
    <p className={last ? "doc-stop is-last" : "doc-stop"}>
      <b>{untied ? short(address) : (paper.copy?.stopNames.get(here) ?? paper.who(address))}</b>
      {place && <span> {place}</span>}
      {untied && <span className="doc-made"> {FULL.bad}</span>}
      {own && made && <Made key={own.checked} own={own} kind={made} />}
    </p>
  );
}
function Ticket({ t, earlier, paper }: { t: PaperTrip; earlier: PaperTrip[]; paper: Paper }) {
  const { waybill: w } = t;
  const { terms } = w;
  const mode = modes[t.trip.mode];
  const coin = (key: string, amount: bigint, paid: boolean, words: string): Coin => ({
    key,
    amount,
    is: paid ? "paid" : w.closed_at ? "back" : "due",
    words: paid ? words : w.closed_at ? "back to the shipper" : "still locked",
  });
  return (
    <div className="doc-ticket">
      <h2>
        Trip {t.index}
        {mode && ` · ${mode}`} · {paper.who(terms.carrier)}
      </h2>
      <p className="now" data-tone={statusTone(t.trip, paper.now)}>
        {statusWords(t.trip, paper.now)}
      </p>
      <Coins
        coins={[
          coin("pickup", terms.pickup_fee, w.picked_at > 0, "at pickup"),
          coin("delivery", terms.delivery_fee, w.delivered_at > 0, "at delivery"),
          coin("bonus", terms.bonus, w.state === "Cold", "for the proof"),
        ]}
      />
      <p>
        Paid {xlm(paidIn(t).carriers)} of {xlm(total(w))}.{" "}
        <Link className="link" prefetch={false} href={receiptHref(w.id, w.root !== null)}>
          Receipt of trip {t.index}
        </Link>
      </p>
      {earlier.map((e) => (
        <p key={e.waybill.id}>
          Trip {e.index}, {attempt(e.attempt)}: {result(e, paper.now)}{" "}
          {moved(e)
            ? `The box was picked up on it by ${paper.who(e.waybill.terms.carrier)}.`
            : "The box never moved on it."}{" "}
          <Link
            className="link"
            prefetch={false}
            href={receiptHref(e.waybill.id, e.waybill.root !== null)}
          >
            Receipt
          </Link>
        </p>
      ))}
    </div>
  );
}

function length(seconds: number) {
  const [d, h, m, s] = [
    Math.floor(seconds / 86_400),
    Math.floor(seconds / 3600) % 24,
    Math.floor(seconds / 60) % 60,
    seconds % 60,
  ];
  if (d) return h ? `${d} d ${h} h` : `${d} d`;
  if (h) return m ? `${h} h ${m} min` : `${h} h`;
  return m ? `${m} min${s ? ` ${s} s` : ""}` : `${s} s`;
}
function Held({ paper }: { paper: Paper }) {
  const { trips, who, state, open, copy } = paper;
  const walk = trips.filter(moved).sort((a, b) => a.waybill.picked_at - b.waybill.picked_at);
  const first = walk[0]?.waybill.picked_at ?? 0;
  const last = walk.at(-1)?.waybill;
  const oneDay = sameDay(first, last ? last.delivered_at || last.picked_at : first);
  const at = (time: number) => (oneDay ? hours(time) : `${onDay(time)}, ${hours(time)}`);
  return (
    <section>
      <h2>Who held the box</h2>
      <p className="doc-sub">
        Times are the ledger's, in UTC{walk.length && oneDay ? `, on ${onDay(first)}` : ""}.{" "}
        {state === "here"
          ? !open?.private
            ? "Names are Steed's copy."
            : copy?.order
              ? FULL.names
              : ""
          : state === "waiting"
            ? ""
            : "Steed's names are not here, so companies read as addresses."}
      </p>
      {walk.length > 0 ? (
        <ol className={oneDay ? "doc-list" : "doc-list has-days"}>
          {walk.flatMap((t, n) => {
            const { terms, picked_at, delivered_at, id } = t.waybill;
            const next = walk[n + 1]?.waybill;
            const rows = [
              <li key={`${id}.pickup`}>
                <time>{at(picked_at)}</time>
                <p>
                  <b>{who(terms.giver)}</b> handed the box to <b>{who(terms.carrier)}</b>.
                  <small>Both signed.</small>
                </p>
              </li>,
            ];
            if (delivered_at)
              rows.push(
                <li key={`${id}.delivery`}>
                  <time>{at(delivered_at)}</time>
                  <p>
                    <b>{who(terms.receiver)}</b> signed for it.
                  </p>
                </li>,
              );
            if (
              delivered_at &&
              next &&
              next.terms.giver === terms.receiver &&
              next.picked_at >= delivered_at
            )
              rows.push(
                <li key={`${id}.stop`} className="is-gap">
                  <span />
                  <p>
                    At {who(terms.receiver)} for {length(next.picked_at - delivered_at)}. No seal and no
                    record covers this time.
                  </p>
                </li>,
              );
            return rows;
          })}
        </ol>
      ) : (
        <p className="doc-note">
          {paper.check && paper.check.state !== "unread" && !blankOf(paper)
            ? "Nobody has picked up the box yet."
            : "Not read yet."}
        </p>
      )}
    </section>
  );
}

const conditions: Record<ReportFields["condition"], string> = {
  intact: "intact",
  opened: "opened",
  damaged: "damaged",
  missing: "some missing",
  refused: "refused the box",
};
function Goods({ paper }: { paper: Paper }) {
  const { copy, who, state } = paper;
  return (
    <section>
      <h2>Goods and counts</h2>
      {copy?.order ? (
        <p className="doc-sub">
          Order {copy.order.number}: {goodsWords(copy.order.goods)}. {noteLine(copy.order.note)}{" "}
          <span className="doc-tag">{paper.open?.private ? FULL.tag : "Steed's copy"}</span>
        </p>
      ) : (
        <p className="doc-sub">
          {copy
            ? "The order Steed sent does not fit this link. It is not shown."
            : state === "waiting"
              ? "Waiting for Steed's copy."
              : state !== "here" && absent[state]}
        </p>
      )}
      {copy && copy.reports.length > 0 && (
        <ol className="doc-list">
          {copy.reports.map(({ fields: f, note, index, passkey }) => (
            <li key={`${f.waybill}.${f.stop}.${f.role}.${f.time}.${f.counted}.${f.condition}.${f.note}`}>
              <time>{moment(f.time, paper.now)}</time>
              <p>
                <b>{who(f.stop)}</b> counted {num(f.counted)} of {num(f.expected)},{" "}
                {conditions[f.condition]}.{note && ` "${note}"`}
                <small>
                  {f.role === "receiver" ? "After" : "Before"} trip {index}. The time is the stop's own.
                </small>
                <span className="doc-tags">
                  <span className="doc-tag">
                    Signed by {who(f.stop)}
                    {passkey && " with a passkey"}
                  </span>
                  <span className="doc-tag">Steed's copy</span>
                </span>
              </p>
            </li>
          ))}
        </ol>
      )}
      {copy?.reports.some((r) => r.passkey) && (
        <p className="doc-note">A passkey signed this. It owns the company's account today.</p>
      )}
    </section>
  );
}

const faultyLink = ({ link }: PublicView) => link !== null && "fault" in link;
/** What the last stop counted, where goods are missing or the box was not whole. Its report has checked. */
function shortOf({ copy, check, who }: Paper) {
  if (!copy || !check || check.state === "so-far" || check.state === "unread") return null;
  const last = copy.reports.filter((r) => r.fields.role === "receiver").at(-1)?.fields;
  if (!last || (last.condition === "intact" && last.counted >= last.expected)) return null;
  const how =
    last.condition === "intact" || last.condition === "missing" ? "" : `, ${conditions[last.condition]}`;
  return `${num(last.counted)} of ${num(last.expected)} counted at ${who(last.stop)}${how}.`;
}

/** The shipment page as it stands. It draws only what it is given. */
export function ShipmentPaper({ view, again }: { view: PublicView; again?: () => void }) {
  const paper = shipmentPaper(view);
  const { check, trips, open, state } = paper;
  const { title, line, warning } = headline(paper);
  const claims = faultyLink(view) ? [] : shipmentClaims(paper);
  const failed = claims.filter((c) => c.verdict === ends.no).length;
  const counted = shortOf(paper);
  const faulty = faultyLink(view);
  const unread = check?.state === "unread";
  const blank = blankOf(paper);
  const numbers = [...new Set(trips.map((t) => t.index))];
  const rail = numbers.map((n) => trips.filter((t) => t.index === n));
  const blanks = !trips.length && (!check || unread) ? (open?.waybillIds.length ?? 3) : 0;
  const notes = check && !unread ? notesOf(paper) : [];
  const money = trips.length ? moneyWords(paper) : null;
  // The id is a hash over the link's key, so only a link that opens can carry our sample's id.
  const ours = !!open && !!EXAMPLE_LINK?.startsWith(`/shipment/${view.shipmentId}#`);
  return (
    <div className="on-paper doc" aria-busy={!faulty && !check}>
      <header className="doc-head">
        <h1 className="doc-title">
          <Unbroken>{title}</Unbroken>
        </h1>
        {!faulty && (
          <div className="doc-act">
            {(unread || blank || view.stale) && again ? <TryAgain onPress={again} /> : <CopyLink />}
          </div>
        )}
        {line && <p className={warning ? "doc-story is-warning" : "doc-story"}>{line}</p>}
        {counted && <p className="doc-story is-warning">{counted}</p>}
        {failed > 0 && (
          <p className="doc-story is-warning">
            {failed === 1
              ? "One check on this page does not hold."
              : `${upper(count(failed))} checks on this page do not hold.`}{" "}
            {/* No place on the page is linked to: the part of the address after the # is the key. */}
            <button
              type="button"
              className="link"
              onClick={() => {
                const checks = document.getElementById("checks");
                checks?.scrollIntoView();
                checks?.focus({ preventScroll: true });
              }}
            >
              See which
            </button>
          </p>
        )}
        {ours && (
          <p className="doc-notice">
            This is Steed's own sample shipment. One script of ours held every company's key. The money
            is test money, and the trips, seals and loggers are simulated.
          </p>
        )}
        {view.stale && (
          <p className="doc-notice" role="status">
            Stellar is slow to answer. This is what we saw at {hours(paper.now)} UTC.
          </p>
        )}
        {check && !unread && state !== "waiting" && state !== "here" && (
          <p className="doc-notice" role="status">
            {absent[state]}
            {!blank && " The trips, the money and the proofs below still check."}
          </p>
        )}
      </header>
      {!faulty && (
        <>
          {rail.length + blanks > 0 && (
            <ol
              className="doc-chain"
              style={{ "--across": Math.min(3, rail.length + blanks) } as React.CSSProperties}
              aria-label="The trips of this shipment, with the stop before and after each"
            >
              {rail.map((tries, n) => {
                const t = tries.at(-1) as PaperTrip;
                // At a later try the shipper or the last carrier may hand the box over. The stop is the first try's.
                const from = (tries[0] ?? t).waybill.terms.giver;
                return (
                  <li key={t.index} data-way={wayOf(t.trip)}>
                    <Stop at={t.index - 1} address={from} paper={paper} />
                    <Ticket t={t} earlier={tries.slice(0, -1)} paper={paper} />
                    {n === rail.length - 1 && (
                      <Stop at={t.index} address={t.waybill.terms.receiver} paper={paper} last />
                    )}
                  </li>
                );
              })}
              {Array.from({ length: blanks }, (_, n) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: equal blank tickets that never move
                <li key={n} data-way="plan">
                  <p className="doc-ticket is-unread">Not read yet</p>
                </li>
              ))}
            </ol>
          )}
          {money && (
            <p className="doc-total">
              <b>{money.line}</b> Everybody with this link sees the same page.
              {state === "here" &&
                (!open?.private
                  ? " Names and places are Steed's copy."
                  : paper.copy?.order
                    ? ` ${FULL.names}`
                    : "")}
            </p>
          )}
          <p className="doc-limits">{SIMULATED}</p>
          <p className="doc-limits">{NOT_INSIDE}</p>
          <div className="doc-body">
            <section>
              <h2 id="checks" tabIndex={-1}>
                Don’t take our word for it.
              </h2>
              <p className="doc-sub">
                This page reads the contract on Stellar and checks every trip in your browser.{" "}
                {open?.private
                  ? FULL.source
                  : "Names, goods and reports come from Steed's server and are marked."}
              </p>
              <Claims rows={claims} />
              {trips.some((t) => t.waybill.state === "Cold" || t.waybill.state === "Warm") && (
                <p className="doc-note">
                  For each proven trip the contract accepted a proof. This page does not check a proof
                  again. A trip's receipt does, when its link carries one.
                </p>
              )}
              {notes.length > 0 && (
                <ul className="doc-notes">
                  {notes.map((words) => (
                    <li key={words}>{words}</li>
                  ))}
                </ul>
              )}
            </section>
            <div>
              <Held paper={paper} />
              <Goods paper={paper} />
              <section>
                <h2>What the ledger never saw</h2>
                <p className="doc-sub">
                  16 readings a trip, each with the seal and the temperature. The ledger holds a
                  fingerprint of them and one answer. It cannot say whether a box was opened or the
                  temperature was wrong. Only each carrier has the readings.
                </p>
              </section>
            </div>
          </div>
        </>
      )}
      <PaperEnd />
    </div>
  );
}

/** Reads the shipment from Stellar. No answer of any kind is "unread", never a failed check. */
export async function readShipment(
  shipmentId: string,
  link: ShipmentLink,
  chain: Reader,
): Promise<Found | null> {
  const [time, check] = await Promise.all([chain.time(), checkShipment(shipmentId, link, chain)]);
  return time.kind === "ok" && check.state !== "unread" ? { check, now: time.value.at } : null;
}
/** One search of the shipper's events answers for a minute. It is up to 15 requests, and the page reads again every 5 seconds. */
function sparing(chain: Reader): Reader {
  let kept: { at: number; answer: ReturnType<Reader["opened"]> } | null = null;
  return {
    time: () => chain.time(),
    read: (ids) => chain.read(ids),
    opened: (sponsor) => {
      if (!kept || Date.now() - kept.at > 60_000) {
        const answer = chain.opened(sponsor);
        kept = { at: Date.now(), answer };
        void answer.then(
          (got) => {
            if (got.kind !== "ok") kept = null;
          },
          () => {
            kept = null;
          },
        );
      }
      return kept.answer;
    },
  };
}
const unanswered: Found = {
  check: {
    state: "unread",
    rows: {
      onLedger: "cannot-check",
      oneShipment: "cannot-check",
      custody: "cannot-check",
      destination: "cannot-check",
      money: "cannot-check",
      results: "cannot-check",
      hidden: "cannot-check",
    },
    tries: [],
    box: null,
    faults: [],
    notes: [],
    dropped: [],
  },
  now: 0,
};

export function PublicPage({ shipmentId }: { shipmentId: string }) {
  const [view, set] = useState<PublicView>({ shipmentId, link: null, found: null, sent: "waiting" });
  const [turn, again] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: turn asks for the same read once more
  useEffect(() => {
    let gone = false;
    let next: ReturnType<typeof setTimeout> | undefined;
    const link = openLink(shipmentId, window.location.hash);
    set({ shipmentId, link, found: null, sent: "waiting" });
    const put = (part: Partial<PublicView>) => {
      if (!gone) set((was) => ({ ...was, ...part }));
    };
    const changed = () => again((n) => n + 1);
    window.addEventListener("hashchange", changed);
    if (!("fault" in link)) {
      let vouched: Vouched = new Map();
      const made: Checked = new Map();
      const askSteed = async (kept: SharedShipment | null) => {
        const sent = await within<SharedShipment | "none" | "closed">(
          copyFor(shipmentId, link).catch(whyAbsent),
          10,
        );
        put({ sent: sent ?? kept ?? "down" });
        const copy = sent && typeof sent !== "string" ? sent : kept;
        if (copy && link.private) void tieStops(copy, refOf(link.key), made, (made) => put({ made }));
        if (copy)
          void vouch(copy, vouched).then(
            (now) => {
              vouched = now;
              put({ vouched });
            },
            // What came back is not a shipment. The page says that by itself.
            () => {},
          );
        return copy;
      };
      const chain = ledger().then(sparing);
      const read = async (kept: Found | null, copy: Promise<SharedShipment | null>) => {
        const found = await within(
          chain.then((reader) => readShipment(shipmentId, link, reader)),
          20,
        );
        if (gone) return;
        const shown = found ?? kept;
        put({ found: shown ?? unanswered, stale: !found && !!kept });
        if (!shown) return;
        const { state, tries } = shown.check;
        // It reads again while a trip can still change, and never says that a moving shipment is done.
        const last = Math.max(0, ...tries.map((t) => t.index));
        const closed = tries.every((t) => t.waybill.closed_at);
        if (closed && (state !== "so-far" || last === 0)) return;
        // With every trip closed only a new one can change the page, and that is rare.
        const wait = closed ? 60_000 : 5000;
        next = setTimeout(() => void copy.then((was) => read(shown, askSteed(was))), wait);
      };
      void read(null, askSteed(null));
    }
    return () => {
      gone = true;
      clearTimeout(next);
      window.removeEventListener("hashchange", changed);
    };
  }, [shipmentId, turn]);
  useEffect(() => {
    const paper = shipmentPaper(view);
    document.title = `${paper.order} · Steed`;
    if (!paper.open || !paper.copy?.order) return;
    // Each receipt can then lead back here. This stays in the page's memory.
    for (const t of paper.trips)
      putPlace(t.waybill.id, {
        trip: t.index,
        of: Math.max(paper.copy.trips, t.index),
        order: paper.order,
        href: `/shipment/${shipmentId}${window.location.hash}`,
      });
  }, [view, shipmentId]);
  return <ShipmentPaper view={view} again={() => again((n) => n + 1)} />;
}
