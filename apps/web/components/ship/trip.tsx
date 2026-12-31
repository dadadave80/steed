"use client";

import { type Money, moneyOf } from "@steed/sdk/shipment";
import type { Company, Shipment, Trip } from "@steed/sdk/shipment-wire";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { isDemo } from "../../lib/ship/acting";
import { isOffset, type ToHand } from "../../lib/ship/agreed";
import {
  boxWith,
  noMoreTries,
  noStopWords,
  refusalOf,
  shortAddress,
  stranded,
  tripTotal,
} from "../../lib/ship/board";
import { loggerIn, tripLink } from "../../lib/ship/office";
import { type LivePlay, usePlay } from "../../lib/ship/play";
import type { Vouched } from "../../lib/ship/private/vouch";
import { beforePickup, CHECK_AGAIN, KEEP_BOX, LOGGER, readyWords } from "../../lib/ship/private/words";
import { SEATS } from "../../lib/ship/sample";
import { proven, receiptHref } from "../../lib/ship/sent";
import { SIGN_IN } from "../../lib/ship/sign-in-types";
import { eachTurn } from "../../lib/ship/turn";
import type { Press } from "../../lib/ship/types";
import {
  answerWords,
  clock,
  noLogger,
  SIMULATED,
  sealWords,
  wrongLogger,
  xlm,
} from "../../lib/ship/words";
import { amountsFor, promptsFor, SIGN_APART } from "./apart";
import { Cheat, type CheatWords, cheatWords } from "./cheat";
import { useVouched, vouchedAs } from "./company";
import { MoneyLine, useWait } from "./desk";
import { holdFocus } from "./focus";
import { useSay, useShipHeader } from "./frame";
import { Act, Chart, Copy, isRole, Pay, Role, TripRow } from "./journey";
import { KeyWords, keptName, LoggerLink } from "./logger-link";
import { ClosedHere } from "./office-parts";
import { useOwn, useSignIn } from "./sign-in";
import { LEAST_SECS, nameOf, shortOf } from "./ticket";
import { Unbroken } from "./whole";

export type TripScreenProps = { id: string; position: number; solo?: false } | { solo: true };

/** What a press on the slip does. Only the first sends anything. */
export type Does =
  | { press: Press; position: number }
  | { close: number }
  /** Asks a real carrier whether it means it, or takes the question back. */
  | { opening: boolean }
  | { cheat: number }
  | { itself: number }
  /** The carrier files no proof, and the page goes on. */
  | { nothing: number }
  /** This company's half of a pickup that two devices sign. */
  | { half: number }
  /** The other company's half came with the link, and this company signs the rest. */
  | { finish: number }
  | { copy: string }
  /** The link of this trip for one of its companies, by address. With hand it carries the logger's key. */
  | { call: string; hand?: ToHand }
  | { share: string }
  /** Another trip of this shipment. */
  | { show: number }
  /** Stellar is asked again who signed for a made address. */
  | { check: true }
  /** Stellar is asked for the trip again. The page does that by itself too. */
  | { read: true }
  /** Another screen. */
  | { go: string };
/** What this page knows of a pickup that two devices sign, and of who is signed in. */
export type Apart = {
  /** What the half in the address is worth here. undefined: the address has none. */
  got?: ReturnType<LivePlay["half"]["read"]>;
  /** The link this page made for the other company, and when it ends (ms). */
  made?: { link: string; until: number };
  busy?: "half" | "finish" | null;
  /** The carrier asked to open its box, and has not said yes yet. */
  opening?: boolean;
  /** Whether this device can hand a link to another app. */
  share?: boolean;
  /** Whether the person's own company is signed in. */
  own?: boolean;
  /** The link this page made for a company that has to come here, so that it can be copied by hand too. */
  called?: { name: string; link: string };
  /** What the check said about each made address, under vouchedAs. */
  vouched?: ReadonlyMap<string, Vouched["kind"]>;
};
type Way = { label: string; does: Does };
type Slip = {
  who: string;
  action: string;
  small: string;
  does: Does | null;
  /** A second, smaller way out beside the small print. */
  link: Way | null;
  /** The quietest way out, after the link: to say nothing. */
  quiet: Way | null;
};
type Dot = { x: number; y: number; bad: boolean };
export type TripWords = {
  title: string;
  lead: string;
  /** Stellar gave no answer to the last read. That is not a refusal. */
  silent: boolean;
  /** The seal and the temperature. Null on every screen but the carrier's. */
  box: {
    opened: boolean;
    reads: string;
    word: string;
    bad: boolean;
    dots: Dot[];
    note: string;
  } | null;
  cheat: CheatWords | null;
  /** What this trip's carrier has to know about its logger's key, when the right one is not in this browser. */
  logger: string | null;
  /** Told to the carrier while its logger is on: nobody has to keep this page open. */
  running: string | null;
  /** The logger's key that this browser can give the trip's carrier. inSlip: one of the slip's links carries it. */
  hand: (ToHand & { inSlip: boolean }) | null;
  /** What nobody can undo after the pickup, for the shipper. */
  stop: string | null;
  /** The company that gives the box has signed, or is signing, and the ledger has no pickup yet. */
  keep: boolean;
  /** For the carrier before its pickup: who signed for each address that was made for this order. */
  vouched: readonly string[];
  /** How much the next prompt pays to whom, where a passkey's own prompt would not say it. */
  device: string;
  slip: Slip;
  /** Whose words the money line uses. */
  as: "shipper" | "carrier" | undefined;
  /** What the money line adds up: a carrier's own trips, one trip, or the whole shipment for everybody else. */
  money: Money;
  /** The trip whose money that is, when it is one trip's. The sum says so. */
  only: number | undefined;
};

/** Where the focus goes when the button that had it went away with what it did. */
const NEXT = ".ship .act :is(button, a)";
/** Small print that stands while the slip is busy, because nothing waits for a ledger yet. */
const ASKED = "Its answer comes back before anything is sent to the ledger.";
const MAKES = "This browser makes it.";
const AGAIN: Way = { label: "Try again", does: { read: true } };
const ways = { boat: "On the water", truck: "On the road", drone: "In the air", other: "On the way" };
const amount = (...stroops: (string | bigint)[]) =>
  xlm(stroops.reduce<bigint>((n, s) => n + BigInt(s), 0n));
const seconds = (n: number) => (n === 1 ? "1 second" : `${n} seconds`);
const list = (names: string[]) =>
  names.length < 3 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** One decimal, or two when one would put the reading on the wrong side of a limit: 8.02 is never 8.0. */
export function degrees(centi: number): string {
  const one = (centi / 100).toFixed(1);
  const wrong = (centi > 800 && Number(one) <= 8) || (centi < 200 && Number(one) >= 2);
  return `${wrong ? (centi / 100).toFixed(2) : one}\u00a0°C`;
}
const limitWord = (centi: number) =>
  centi > 800 ? "Too warm" : centi < 200 ? "Too cold" : "Inside the limit";
const out = (centi: number) => centi > 800 || centi < 200;

function boxWords(box: LivePlay["boxes"][number] | undefined): NonNullable<TripWords["box"]> {
  // Before the pickup the logger has one reading to show: the box as the stop hands it over.
  const { slots, opened, centi, signed, openedFrom } = box ?? {
    slots: [],
    opened: false,
    centi: 460,
    signed: false,
    openedFrom: 0,
  };
  const n = slots.length;
  const count = !n
    ? ""
    : signed
      ? "16 readings, signed by the logger. "
      : `${n} of 16 readings so far. `;
  const outside = slots.filter((slot) => out(slot.centi)).length;
  const seal = opened
    ? // On the way the readings are not yet the record's, and the 16 it takes can move the number.
      signed
      ? `Seal opened, from reading ${openedFrom}. `
      : "Seal opened. "
    : !n
      ? ""
      : outside
        ? `Seal closed. ${outside} of the ${n} ${outside === 1 ? "is" : "are"} outside 2 to 8\u00a0°C. `
        : `Seal closed, and between 2 and 8\u00a0°C, in all ${n}. `;
  return {
    opened,
    reads: degrees(centi),
    // A sealed box inside the limit needs no word. Once the seal is open the temperature has its own.
    word: opened || out(centi) ? limitWord(centi) : "",
    bad: out(centi),
    // The band is 2 °C at y 60 and 8 °C at y 16. A reading far outside stays on the picture's edge.
    dots: slots.map((slot, i) => ({
      x: 14 + i * 24.8,
      y: Math.min(71, Math.max(3, 60 - ((slot.centi - 200) / 600) * 44)),
      bad: slot.opened || out(slot.centi),
    })),
    note: `${count}${seal}Simulated seal and logger.`,
  };
}

const LOGGER_RUNS = "The simulated logger runs until the stop signs, also when this page is closed.";
/** What the play says when signing in would not help. */
const BROKEN =
  /^(Steed is not answering|Something broke on this page|This browser did not keep|The keys were deleted)/;
/** The page plays a trip only with the demo's own eight companies. It never signs as a person's own. */
const pagePlayable = ({ giver, carrier, receiver }: Trip) =>
  [giver, carrier, receiver].every((c) => SEATS.some((s) => s.n !== 9 && s.name === c?.name));

const signHref = (id: string, position: number) => `/shipments/${id}/trips/${position}/sign`;

/** The stops of a trip whose address was made for this order, each with its place in the plan. */
const madeStops = ({ stops }: Pick<Shipment, "stops">, { position, giver, receiver }: Trip) =>
  [giver, receiver].flatMap((company, end) => {
    const at = stops.find((s) => s.company?.address === company?.address)?.position;
    return company?.usual ? [{ slot: `stop:${at ?? position - 1 + end}`, company }] : [];
  });

/** Everything the trip screen says for one trip of a play, as the company whose turn it is. */
export function tripWords(play: LivePlay, position: number, solo = false, apart: Apart = {}): TripWords {
  const { shipment, next, me, now } = play;
  const trips = shipment.trips.filter((t) => t.live);
  const trip = trips.find((t) => t.position === position);
  const is = (company: Company | null | undefined) => !!company && company.address === me.signer.address;
  // Every try counts, so a carrier that was replaced still reads its own.
  const own = is(shipment.shipper) ? [] : shipment.trips.filter((t) => is(t.carrier));
  // A carrier of another trip acts here: its money does not belong under this trip's headline, so the trip's own does.
  const only = trip && own.length && !own.some((t) => t.position === position) ? position : undefined;
  const as = is(shipment.shipper) ? "shipper" : own.length && !only ? "carrier" : undefined;
  const money = only
    ? moneyOf(shipment.trips.filter((t) => t.position === only))
    : own.length
      ? moneyOf(own)
      : play.money;
  const none: Slip = { who: "", action: "", small: "", does: null, link: null, quiet: null };
  const plain = {
    silent: play.quiet,
    box: null,
    cheat: null,
    logger: null,
    running: null,
    hand: null,
    stop: null,
    keep: false,
    vouched: [],
    device: "",
    as,
    money,
    only,
  } as const;
  // Until the ledger has answered, the page says nothing about any trip or any money. Silence has its own words.
  if (!play.ready)
    return {
      ...plain,
      title: play.fault ?? (play.quiet ? "Stellar is not answering." : "Reading the ledger."),
      lead: play.fault
        ? "Money and proofs are on Stellar and are not affected."
        : play.quiet
          ? "This page cannot see the trip now. Nothing on Stellar changes because of that, and the page keeps asking."
          : "This page shows what Stellar holds, not what the page remembers.",
      slip:
        !solo && play.fault && !apart.own && !BROKEN.test(play.fault)
          ? {
              ...none,
              who: "Are you a company on this trip?",
              action: "Sign in",
              small: "You stay on this page.",
              does: { go: SIGN_IN },
            }
          : play.quiet && !play.fault
            ? { ...none, action: AGAIN.label, does: AGAIN.does }
            : { ...none, who: "One moment." },
    };
  if (!trip)
    return {
      ...plain,
      title: `This shipment has no trip ${position}.`,
      lead: "",
      slip: solo
        ? none
        : { ...none, action: "Open the shipment page", does: { go: `/shipments/${shipment.id}` } },
    };

  const { terms, status } = trip;
  const [carrier, giver, receiver] = [
    nameOf(trip.carrier, "the carrier"),
    nameOf(trip.giver, "the stop before"),
    nameOf(trip.receiver, "the next stop"),
  ];
  const short = shortOf(trip.carrier);
  const [pickup, delivery, bonus] = [terms.pickupFee, terms.deliveryFee, terms.bonus];
  const all = amount(pickup, delivery, bonus);
  const box = play.boxes[position];
  const mine = next?.position === position;
  const busy = play.busy;
  // The logger's key matters for as long as the bonus can still be earned.
  const key = play.logger.keys[position];
  const running =
    (status === "open" && now < terms.pickupBy) ||
    (status === "moving" && now < terms.deliverBy) ||
    (status === "delivered" && now < (trip.deliveredAt ?? 0) + terms.proveSecs);
  const shipper = nameOf(shipment.shipper, "the shipper");
  // A private order has no logger link: its carrier's key stands in its own invitation.
  const keyless =
    !running || !key || key === "here"
      ? null
      : shipment.privacy
        ? key === "other"
          ? LOGGER.wrong(shipper)
          : LOGGER.none(xlm(BigInt(bonus)), shipper)
        : key === "other"
          ? wrongLogger(shipper)
          : noLogger(bonus, shipper);
  const hand = running && !shipment.privacy ? play.logger.hand(position) : null;
  // One device signs for both companies, or this one signs for the giver. The carrier's half is not the giver's.
  const keep =
    status === "open" &&
    ((busy === "pickup" && !apart.busy) || (is(trip.giver) && !!(apart.busy || apart.made)));
  const vouched =
    is(trip.carrier) && ["planned", "waiting", "open"].includes(status)
      ? madeStops(shipment, trip).flatMap(({ slot, company }) =>
          apart.vouched?.get(vouchedAs(slot, company)) === "ok"
            ? [beforePickup.ok(shortAddress(company.usual as string), company.name)]
            : [],
        )
      : [];

  /** The next step of the whole shipment, as one sentence. */
  const nextLine = () => {
    const t = trips.find((x) => x.position === next?.position);
    if (!next || !t) return "";
    const names = [
      nameOf(t.giver, "the stop"),
      nameOf(t.carrier, "the carrier"),
      nameOf(t.receiver, "the stop"),
    ];
    if (next.press === "lock") return `${nameOf(shipment.shipper)} locks the money.`;
    if (next.press === "pickup") return `${names[0]} and ${names[1]} sign the pickup.`;
    if (next.press === "openBox") return `${names[1]} carries the box.`;
    if (next.press === "deliver") return `${names[2]} signs for the box.`;
    if (next.press === "refund" || next.press === "withdraw") return "Anyone can return the money.";
    return `The proof of trip ${t.position}.`;
  };
  /** What is still to come when only trips without a proof are left. This trip's own screen says it in its lead. */
  const waits = () => {
    const t = trips.find((x) => x.position !== position && play.unsaid.includes(x.position));
    return t
      ? `Next: after ${clock((t.deliveredAt ?? 0) + t.terms.proveSecs, now)} the ${amount(t.terms.bonus)} XLM of trip ${t.position} can go back to the shipper.`
      : "";
  };
  const onward = (who: string, before = ""): Slip => {
    if (next)
      return {
        ...none,
        who,
        action: "Go to the next step",
        small: `${before}Next: ${nextLine()}`,
        does: next.position === position ? null : { show: next.position },
      };
    if (play.pagePlays !== null)
      return { ...none, who, small: `The page is playing trip ${play.pagePlays}.` };
    const over = trips.every((t) => ["cold", "warm", "refunded"].includes(t.status));
    return solo
      ? over && trip.waybillId
        ? {
            ...none,
            who,
            action: "Open the receipt",
            does: { go: receiptHref(trip.waybillId, proven(status)) },
          }
        : { ...none, who }
      : {
          ...none,
          who,
          action: "Open the shipment page",
          small: waits(),
          does: { go: `/shipments/${shipment.id}` },
        };
  };
  const press = (p: Press): Does => ({ press: p, position });
  // Anyone may return money whose deadline has passed, from any trip's screen, whatever the next step is.
  const returns = (what: string, deadline: number, back: string): Slip => ({
    ...none,
    who: `The ${what} deadline has passed`,
    action: busy === "refund" ? "Returning the money" : `Return the ${back} XLM`,
    small: `The deadline was ${clock(deadline, now)} UTC. Anyone can press this.`,
    does: press("refund"),
  });
  // The companies the next press needs whose keys are not in this browser. They are named, and no button is offered.
  // A proof that another browser has to file is waited for on its trip's own screen, also when the next trip goes on.
  const away = mine
    ? (next?.away ?? [])
    : status === "delivered" && !key && trip.carrier
      ? [trip.carrier]
      : [];
  const waitsFor = (they: string): Slip => {
    // Each of them can be sent the address of this trip. The link with the logger's key stands first, under the words
    // that say who may have it.
    const keyed = (company: Company) => Number(company.address === hand?.address);
    const [link = null, quiet = null] = solo
      ? []
      : [...away]
          .sort((a, b) => keyed(b) - keyed(a))
          .map(
            (company): Way =>
              hand?.address === company.address
                ? {
                    label: `Copy the link for ${keptName(hand)}`,
                    does: { call: company.address, hand },
                  }
                : { label: `Copy the link for ${nameOf(company)}`, does: { call: company.address } },
          );
    const onto = next && !mine ? next : null;
    return {
      ...none,
      who: `Waiting for ${list(away.map((company) => nameOf(company)))}.`,
      action: onto ? "Go to the next step" : "",
      small: `They ${they}. ${onto ? `Next: ${nextLine()}` : "You do not need to do anything."}`,
      does: onto && { show: onto.position },
      link,
      quiet,
    };
  };
  /** A pickup whose other company is on another device: sign one half and send it, or finish the half that came. */
  const halfway = (other: string): Slip => {
    const { got, made, busy } = apart;
    const you = `You are ${me.name}, the ${is(trip.giver) ? "company that hands the box over" : "carrier"}.`;
    // Rounded down, so that the page never promises time that is not there.
    const left = (until: number) => until / 1000 - now;
    const minutes = (until: number) => {
      const n = Math.floor(left(until) / 60);
      return n < 1 ? "less than a minute" : `${n} ${n === 1 ? "minute" : "minutes"} more`;
    };
    if (got && typeof got === "object" && left(got.until) > 0)
      return {
        ...none,
        who: you,
        action:
          busy === "finish"
            ? "Signing the pickup"
            : keyless
              ? "Sign without the logger's key"
              : "Finish the pickup",
        small: `${is(trip.carrier) ? readyWords(other) : `${other} signed its half.`} It works for ${minutes(got.until)}. ${short} gets ${amount(pickup)} at once.`,
        does: { finish: position },
      };
    if (made && left(made.until) > 0)
      return {
        ...none,
        who: `You signed your half. Send the link to ${other}.`,
        action: `Copy the pickup link for ${other}`,
        small: `It works for ${minutes(made.until)}.`,
        does: { copy: made.link },
        link: apart.share ? { label: "or share it", does: { share: made.link } } : null,
        quiet: { label: "or sign again", does: { half: position } },
      };
    const link =
      got === null
        ? "The link you opened is not complete. Ask for it again, and copy all of it. "
        : got === "other"
          ? "The link you opened is not for this pickup. "
          : got
            ? `The link from ${other} ran out. Ask for a new one, or sign your own half. `
            : made
              ? "Your link ran out. "
              : "";
    return {
      ...none,
      who: you,
      action:
        busy === "half"
          ? "Signing your half"
          : keyless
            ? "Sign without the logger's key"
            : "Sign my half",
      small: `${link}${
        is(trip.giver) ? "Sign only when you hand the box over." : "Sign only when you take the box."
      } ${other} can finish the pickup for about 8 minutes.`,
      does: { half: position },
    };
  };

  // A passkey is known by its own address, also where the company signs this order with one made for it.
  const asks = (company: Company | null) => company?.usual ?? company?.address;
  /** What stands in the way of a carrier's pickup: a made address that was not checked, or did not check. */
  const doubt = (): Slip | null => {
    if (!is(trip.carrier)) return null;
    const asked = madeStops(shipment, trip).map(({ slot, company }) => ({
      company,
      said: apart.vouched?.get(vouchedAs(slot, company)),
    }));
    // A no is said first, then a silence, then that the answer is still awaited.
    for (const kind of ["bad", "again", "silent", undefined] as const) {
      const at = asked.find((one) => one.said === kind);
      if (!at) continue;
      const [who, small] = beforePickup[kind ?? "checking"](nameOf(at.company));
      const retry = kind === "silent";
      return {
        ...none,
        who,
        small,
        action: retry ? CHECK_AGAIN : "",
        does: retry ? { check: true } : null,
      };
    }
    return null;
  };
  const pays = (does: Does | null): string => {
    if (!does) return "";
    const mine = [(me.usual ?? me).signer.address];
    if ("half" in does || "finish" in does)
      return amountsFor(mine, [{ stroops: BigInt(pickup), to: carrier }]);
    if (!("press" in does)) return "";
    if (does.press === "pickup")
      return amountsFor(
        [asks(trip.giver), asks(trip.carrier)],
        [{ stroops: BigInt(pickup), to: carrier }],
      );
    if (does.press === "deliver")
      return amountsFor([asks(trip.receiver)], [{ stroops: BigInt(delivery), to: carrier }]);
    if (does.press !== "lock") return "";
    const planned = trips.filter((t) => t.status === "planned");
    return amountsFor(
      mine,
      planned.map((t) => ({ stroops: tripTotal(t), to: nameOf(t.carrier) })),
    );
  };
  const screen = (
    title: string,
    lead: string,
    slip: Slip,
    more: Partial<Pick<TripWords, "box" | "cheat">> = {},
  ): TripWords => ({
    ...plain,
    // While Stellar is silent the screen says so, and never that anything was refused.
    title: play.quiet ? "Stellar is not answering." : title,
    lead: play.quiet
      ? moneyOf([trip]).locked
        ? "The money sits in the contract, not on this page. It stays there while we wait."
        : "This is what the page read before. Nothing changes because it cannot read now."
      : lead,
    slip: play.quiet && !slip.link ? { ...slip, link: AGAIN } : slip,
    device: busy || apart.busy ? "" : pays(slip.does),
    logger: keyless,
    keep,
    vouched,
    running: status === "moving" && key === "here" && box ? LOGGER_RUNS : null,
    hand: hand && {
      ...hand,
      inSlip: [slip.link, slip.quiet].some((way) => way && "hand" in way.does),
    },
    // A box that was not picked up in time is not going anywhere.
    stop:
      as === "shipper" && !(status === "open" && now >= trip.terms.pickupBy)
        ? noStopWords(trip, now) || null
        : null,
    ...more,
    cheat: play.quiet ? null : (more.cheat ?? null),
  });

  if (play.stopped)
    return screen("The contract said yes to a lie.", play.done ?? "", {
      ...none,
      who: "Nothing more is sent.",
    });
  if (play.pagePlays === position) {
    const signs = status === "open" ? giver : status === "moving" ? receiver : carrier;
    return screen(
      `The page is playing trip ${position}.`,
      `You asked it to. It signs as ${list([giver, carrier, receiver])}, with their own keys.`,
      {
        ...none,
        who: `You are ${nameOf(shipment.shipper)}, the shipper.`,
        small: `${signs} signs next.`,
      },
    );
  }

  if (status === "planned" || status === "waiting") {
    if (!isOffset(terms.pickupBy) && now >= terms.pickupBy)
      return screen(
        "The plan's times have passed.",
        `Trip ${position} was never locked, and it cannot be locked with these times. The shipper can plan it again.`,
        onward(`Nothing for ${carrier} yet.`),
      );
    const toLock = xlm(play.money.toLock);
    return screen(
      "Keep it sealed and cold on the way.",
      "A seal and a temperature logger travel with the box. In all 16 readings of a trip the seal has to be closed and the box between 2 and 8\u00a0°C.",
      mine && away.length
        ? waitsFor("lock the money")
        : mine && next?.plan
          ? {
              ...none,
              who: `You are ${me.name}, the shipper.`,
              action: "Check it, then lock it",
              small: "The plan shows each company's whole address before you sign.",
              does: { go: `/shipments/${shipment.id}/plan` },
            }
          : mine
            ? {
                ...none,
                who: `You are ${me.name}, the shipper.`,
                action: busy === "lock" ? `Locking ${toLock} XLM` : `Lock ${toLock} XLM`,
                small: solo
                  ? "You sign for all four companies. Their keys stay in this browser."
                  : (promptsFor(me, trips.filter((t) => t.status === "planned").length) ??
                    "One waybill for each trip. Each trip has its own money."),
                does: press("lock"),
              }
            : onward(`Nothing for ${carrier} yet.`),
    );
  }

  if (status === "open") {
    if (now >= terms.pickupBy)
      return screen(
        `Too late to pick up. The deadline was ${clock(terms.pickupBy, now)}.`,
        `All ${all} can go back to the shipper.`,
        returns("pickup", terms.pickupBy, all),
      );
    const before = trips.find((t) => t.position === position - 1);
    if (before && before.deliveredAt === null)
      return screen(
        `Trip ${position} is yours.`,
        `${all} XLM is locked for it. This money can still be withdrawn until you pick up.`,
        onward(`Nothing for ${carrier} yet.`, `The box is still on trip ${before.position}. `),
      );
    // After a missed delivery the box is with the carrier of the try before, and at no stop.
    const holder = boxWith(shipment, trip);
    return screen(
      holder ? `The box is with ${nameOf(holder)}.` : `The box is at ${giver}.`,
      `Look at the seal and read the logger first. If the new seal is open or the box is out of range, it counts against the carrier.${
        away.length === 1 && next?.press === "pickup" ? ` ${SIGN_APART}` : ""
      }`,
      (mine && next?.press === "pickup" && away.length < 2 ? doubt() : null) ??
        (key === "other" && mine && next?.press === "pickup"
          ? {
              ...none,
              who: `You are ${carrier}, the carrier.`,
              small: "You can sign the pickup when this browser has the right logger key.",
            }
          : mine && next?.press === "pickup" && away.length
            ? away.length === 1
              ? halfway(nameOf(away[0] ?? null))
              : waitsFor("sign the pickup")
            : mine && next?.press === "pickup"
              ? {
                  ...none,
                  who: `You are ${giver} and ${carrier}.`,
                  action:
                    busy === "pickup"
                      ? "Signing the pickup"
                      : keyless
                        ? "Sign without the logger's key"
                        : "Sign the pickup",
                  small: `Two signatures. ${short} gets ${amount(pickup)} at once.`,
                  does: press("pickup"),
                  link:
                    !solo && position !== 2 && !busy && pagePlayable(trip)
                      ? { label: "or let the page play this trip", does: { itself: position } }
                      : null,
                }
              : onward(`Nothing for ${carrier} yet.`)),
      {
        box:
          mine && (!away.length || (away.length === 1 && is(trip.carrier))) ? boxWords(undefined) : null,
      },
    );
  }

  if (status === "moving") {
    if (now >= terms.deliverBy)
      return screen(
        `Too late to sign for the box. The deadline was ${clock(terms.deliverBy, now)}.`,
        `${carrier} keeps the ${amount(pickup)} for the pickup. The other ${amount(delivery, bonus)} can go back to the shipper. A late trip can never be proven sealed and cold.`,
        returns("delivery", terms.deliverBy, amount(delivery, bonus)),
      );
    const signs = mine && next?.press === "deliver";
    const sign: Does = solo ? press("deliver") : { go: signHref(shipment.id, position) };
    if (refusalOf(shipment.reports, trip))
      return screen(
        `${receiver} refused the box.`,
        `${is(trip.carrier) ? `You still have it. Steed does not order it back, so agree with ${nameOf(shipment.shipper, "the shipper")} where it goes.` : `${carrier} still has it. Steed does not order it back, so agree that with them.`} ${receiver} can still sign for it until ${clock(terms.deliverBy, now)}. After that ${amount(delivery, bonus)} XLM can go back to the shipper.`,
        {
          ...none,
          who: is(trip.receiver) ? `You are ${me.name}.` : "",
          action: "Open the shipment page",
          does: { go: `/shipments/${shipment.id}` },
          link: signs && !away.length ? { label: "Sign for it after all", does: sign } : null,
        },
        { box: box && is(trip.carrier) ? boxWords(box) : null },
      );
    if (signs && isDemo(me))
      return screen(
        `The box is at ${receiver}.`,
        `${receiver} signs for the box, not for its seal or its temperature. The ${amount(delivery)} is paid either way.`,
        away.length
          ? waitsFor("sign for the box")
          : {
              ...none,
              who: `You are ${receiver}.`,
              action: busy === "deliver" ? "Signing for the box" : "Sign for the box",
              small: `One signature. ${short} gets ${amount(delivery)} at once.`,
              does: sign,
            },
      );
    const left = (trip.pickedAt ?? now) + LEAST_SECS - now;
    if (!mine || away.length || signs)
      return screen(
        // The company that gave the box was told to keep it until this page says so.
        `${is(trip.giver) ? "Picked up. " : ""}${ways[trip.mode]}.`,
        // Nobody but the stop knows when a real box is there. The ledger only says when it may be signed for.
        `${carrier} has the box.${signs ? ` ${receiver} can sign for it now.` : ""}`,
        signs && !away.length
          ? {
              ...none,
              who: `You are ${receiver}.`,
              action: "Sign for the box",
              small: "Sign only when the box is with you.",
              does: sign,
            }
          : away.length
            ? {
                ...waitsFor(signs ? "sign for the box" : "carry the box"),
                // The same company signs for it next.
                ...(left > 0 &&
                  is(trip.receiver) && { small: `You can sign for the box in ${seconds(left)}.` }),
              }
            : onward(`Nothing for ${carrier} yet.`),
        // Its carrier can watch the box until the stop has signed.
        { box: signs && box && is(trip.carrier) ? boxWords(box) : null },
      );
    const open = box?.open ?? false;
    const broken = box?.opened ?? false;
    const lost = "The bonus is already lost. Every later reading says the seal was opened.";
    const soon = left > 0 ? ` ${receiver} can sign for the box in ${seconds(left)}.` : "";
    return screen(
      `${ways[trip.mode]}. ${broken ? "Seal opened." : "Sealed and cold."}`,
      `${broken && !open ? "A broken seal stays broken." : "Only this browser can see the seal and the temperature."}${soon}`,
      isDemo(me) || open
        ? {
            ...none,
            who: `You are ${carrier}, the carrier.`,
            action: open ? "Close the box" : "Open the box",
            small: open
              ? "The seal stays broken in the record, even if you close the box now."
              : broken
                ? lost
                : `This breaks the seal and lets warm air in.${keyless ? "" : ` Or leave it shut and earn all ${all}.`}`,
            does: open ? { close: position } : press("openBox"),
          }
        : // A real carrier loses real money by it. The big button of the pickup is not followed by this one.
          apart.opening && !broken
          ? {
              ...none,
              who: "Open the box?",
              // The big button is the safe one, because it stands where a quick second tap lands.
              action: "Keep it shut",
              small: `Opening it breaks the seal, and nothing mends it. The trip can no longer earn its ${amount(bonus)} XLM.`,
              does: { opening: false },
              quiet: { label: `or open it and lose ${amount(bonus)} XLM`, does: press("openBox") },
            }
          : {
              ...none,
              who: `You are ${carrier}, the carrier.`,
              small: broken
                ? lost
                : `Keep the box shut and cold${keyless ? "" : `, and you earn all ${all}`}. You do not need to press anything.`,
              quiet: broken
                ? { label: "or open the box again", does: press("openBox") }
                : { label: "or open the box", does: { opening: true } },
            },
      { box: boxWords(box) },
    );
  }

  const paid = amount(pickup, delivery);
  if (status === "delivered") {
    const due = (trip.deliveredAt ?? 0) + terms.proveSecs;
    if (now >= due)
      return screen(
        "No valid proof came in time.",
        `The ${paid} stays paid. Without a proof the bonus is not earned, so it can go back to the shipper.`,
        returns("proof", due, amount(bonus)),
      );
    const signed = `${receiver} signed for the box.`;
    if (play.proving.includes(position))
      return screen(
        signed,
        "The proof is on its way to the ledger.",
        onward(`Nothing for ${carrier} yet.`),
      );
    const unsaid = play.unsaid.includes(position);
    // The readings are in the carrier's browser alone. This one has nothing to show, to file or to be asked.
    if (away.length)
      return screen(
        signed,
        "The logger signed 16 readings. The ledger has not seen them.",
        waitsFor("file the proof"),
      );
    // The proof and both lies are about the 16 signed readings. A browser that does not hold them all says nothing
    // about the seal or the temperature, and offers neither.
    if (!box?.signed || box.slots.length < 16) {
      const small = "This browser does not hold this trip's readings, so it cannot make the proof.";
      return screen(signed, "The logger signed 16 readings. The ledger has not seen them.", {
        ...none,
        who: is(trip.carrier) ? `You are ${carrier}, the carrier.` : `Waiting for ${carrier}.`,
        ...(next && !mine
          ? {
              action: "Go to the next step",
              small: `${small} Next: ${nextLine()}`,
              does: { show: next.position },
            }
          : { small }),
      });
    }
    if (!mine && !unsaid)
      return screen(
        signed,
        "The logger signed 16 readings. The ledger has not seen them.",
        onward(`Nothing for ${carrier} yet.`),
      );
    if (keyless)
      return screen(signed, "The logger signed 16 readings. The ledger has not seen them.", {
        ...none,
        who: `You are ${carrier}, the carrier.`,
        small: "You can file the proof when this browser has the right logger key.",
      });
    const making = busy !== null && play.making;
    const fails = box.failing > 0;
    const settles = fails
      ? `It sends ${amount(bonus)} XLM back to the shipper now, not after ${clock(due, now)} UTC.`
      : `It pays ${amount(bonus)} XLM to the carrier.`;
    if (unsaid) {
      // Its carrier has chosen, so the button is somebody else's next step and the proof is the quiet way. While the
      // page plays another trip a press sends nothing, and what is on its way is that trip's.
      const here = play.pagePlays === null && (making || busy === "prove");
      return screen(
        `Trip ${position} has no proof.`,
        `${carrier} said nothing, and nothing was signed for it. After ${clock(due, now)} the ${amount(bonus)} XLM can go back to the shipper, and the trip then reads No proof filed.`,
        here
          ? {
              ...none,
              who: `You are ${carrier}, the carrier.`,
              action: making ? "Making the proof" : "Sending the proof",
              small: making ? MAKES : settles,
              does: press("prove"),
            }
          : {
              ...onward(`Trip ${position} is left without a proof.`),
              link:
                busy || play.pagePlays !== null
                  ? null
                  : { label: "or file the proof after all", does: press("prove") },
            },
      );
    }
    const goesBack = `Say nothing, and the ${amount(bonus)} XLM can go back after ${clock(due, now)} UTC.`;
    // Only a record that fails gives a reason to say nothing.
    const quiet: Slip["quiet"] =
      fails && !busy ? { label: "or say nothing", does: { nothing: position } } : null;
    if (play.cheat === position) {
      const opened = box.opened;
      const lie = next?.press === "changeAnswer" || next?.press === "swapReadings";
      const words = cheatWords({
        position,
        opened,
        lamps: box.slots.map((slot) => slot.opened || out(slot.centi)),
        bonus: BigInt(bonus),
        lies: play.lies[position] ?? [],
        busy,
        sending: play.recording[position] ?? [],
      });
      const name = words.moves.find((move) => move.press === next?.press)?.name;
      return screen(
        signed,
        "The logger signed 16 readings. The ledger has not seen them.",
        {
          ...none,
          who: lie
            ? `You are ${me.name}, the ${opened ? "carrier" : "shipper"}.`
            : "Anyone can send this",
          action: making
            ? "Making the proof"
            : busy === "prove"
              ? "Sending the real proof"
              : busy
                ? "Asking the contract"
                : (name ?? "Settle with the real proof"),
          small: making
            ? MAKES
            : busy && busy !== "prove"
              ? ASKED
              : lie
                ? quiet
                  ? goesBack
                  : ""
                : settles,
          does: next ? press(next.press) : null,
          link: lie && !busy ? { label: "Or settle with the real proof.", does: press("prove") } : null,
          quiet: quiet && { ...quiet, label: "Or say nothing." },
        },
        { cheat: words },
      );
    }
    return screen(
      fails ? (box.opened ? "The seal was broken on this trip." : "A reading is out of range.") : signed,
      fails
        ? `A proof of it sends ${amount(bonus)} XLM back to the shipper now. Say nothing, and it can go back after ${clock(due, now)}. The trip then reads No proof filed.`
        : "The logger signed 16 readings. The ledger has not seen them.",
      {
        ...none,
        who: `You are ${carrier}, the carrier.`,
        action: making ? "Making the proof" : busy === "prove" ? "Sending the proof" : "File the proof",
        small: making
          ? MAKES
          : fails
            ? settles
            : `It pays you ${amount(bonus)} XLM if the seal stayed closed and all 16 readings were inside 2 to 8\u00a0°C.`,
        does: press("prove"),
        link:
          busy || play.cheat === null
            ? null
            : { label: "or try to cheat first", does: { cheat: position } },
        quiet,
      },
      { box: boxWords(box) },
    );
  }

  // Only the shipper can go on from a trip whose money came back before the box arrived.
  const closed: Slip =
    stranded(trip) && is(shipment.shipper) && !solo && !next
      ? {
          ...none,
          who: `You are ${me.name}, the shipper.`,
          action: noMoreTries(shipment, trip) ? "Open the plan" : `Plan trip ${position} again`,
          small: noMoreTries(shipment, trip) ?? "Nothing after this trip is locked before that.",
          does: { go: `/shipments/${shipment.id}/plan#trip-${position}` },
        }
      : onward(`Trip ${position} is closed.`);
  const played = play.pagePlayed.includes(position) ? " The page played this trip." : "";
  if (status === "cold")
    return screen(
      `${carrier} earned all ${all}.`,
      `The contract never saw the seal or a temperature. It saw a proof that all 16 readings had the seal closed and were inside 2 to 8\u00a0°C.${played}`,
      closed,
    );
  if (status === "warm") {
    const own = !box
      ? ""
      : box.opened
        ? ` Your record says: Seal opened, from reading ${box.openedFrom}.`
        : ` Your record says: ${box.failing} of the 16 readings ${box.failing === 1 ? "was" : "were"} outside 2 to 8\u00a0°C.`;
    return screen(
      `${carrier} keeps ${paid}. The shipper gets ${amount(bonus)} back.`,
      `The contract saw a proof that the box was opened, or was outside 2 to 8\u00a0°C. It cannot say which.${own}${played}`,
      closed,
    );
  }
  if (trip.deliveredAt !== null)
    return screen(
      `${carrier} keeps ${paid}. The shipper gets ${amount(bonus)} back.`,
      `The contract accepted no proof, so it does not say whether the box stayed sealed and cold.${played}`,
      closed,
    );
  return trip.pickedAt !== null
    ? screen(
        `${carrier} keeps ${amount(pickup)}. The shipper gets ${amount(delivery, bonus)} back.`,
        "Nobody signed for the box before the deadline. A late trip can never be proven sealed and cold.",
        closed,
      )
    : screen(
        `All ${all} went back to the shipper.`,
        "Nobody picked up the box before the deadline.",
        closed,
      );
}

/** The seal and the temperature, on the carrier's own screen only. */
function Box({ box }: { box: NonNullable<TripWords["box"]> }) {
  return (
    <section className="cold-box" aria-label="The box">
      <dl>
        <div className="seal">
          <dt className="vh">The seal</dt>
          <dd className={box.opened ? "bad" : undefined}>
            <svg data-seal={box.opened ? "opened" : "closed"} viewBox="0 0 24 24" aria-hidden="true">
              <rect x="5" y="11" width="14" height="9" rx="1.5" />
              <path d={box.opened ? "M8 11V7a4 4 0 0 1 7.6-1.7" : "M8 11V7a4 4 0 0 1 8 0v4"} />
            </svg>
            {sealWords(box.opened)}
          </dd>
        </div>
        <div className="reads">
          <dt>The box reads</dt>
          <dd className={box.bad ? "bad" : undefined}>
            {box.reads} {box.word && <small>{box.word}</small>}
          </dd>
        </div>
      </dl>
      <svg className="readings" viewBox="0 0 400 74" preserveAspectRatio="none" aria-hidden="true">
        <rect className="band" x="0" y="16" width="400" height="44" />
        <line x1="0" y1="16" x2="400" y2="16" />
        <line x1="0" y1="60" x2="400" y2="60" />
        {box.dots.map((dot) => (
          <circle key={dot.x} className={dot.bad ? "bad" : undefined} cx={dot.x} cy={dot.y} r="4" />
        ))}
      </svg>
      <p>{box.note}</p>
    </section>
  );
}

/** One trip of a play: what it is about, the map or the cheat, its money and the one thing to do. It holds nothing. */
export function TripView({
  play,
  position,
  solo = false,
  apart = {},
  said = null,
  go,
}: {
  play: LivePlay;
  position: number;
  solo?: boolean;
  apart?: Apart;
  /** What the last press on a half of a pickup did, and whether it did not work. */
  said?: { words: string; wrong: boolean } | null;
  go(does: Does): void;
}) {
  const words = tripWords(play, position, solo, apart);
  const { slip, box, hand } = words;
  const { shipment, now, ready } = play;
  const busy = play.busy !== null || !!apart.busy;
  const early = slip.small === ASKED || slip.small === MAKES ? slip.small : undefined;
  const wait = useWait(busy, play.me, shipment.trips, early);
  const trip = ready ? shipment.trips.findLast((t) => t.live && t.position === position) : undefined;
  const others = ready ? shipment.trips.filter((t) => t !== trip) : [];
  const count = shipment.tripCount;
  const lead = words.cheat?.lede ?? words.lead;
  // After a lock the carrier has no key yet, and this link is the only way it comes. A pickup link that waits to be sent
  // is the one thing to do then, and the key is behind a line of its own.
  const wanted = trip?.status === "open" && !(slip.does && "copy" in slip.does);
  return (
    <div className="journey" data-lies={!!words.cheat || undefined}>
      <section className="say" aria-label="The trip">
        {isRole(slip.who) && <Role>{slip.who}</Role>}
        <h1>
          <Unbroken>{words.cheat?.title ?? words.title}</Unbroken>
        </h1>
        {lead && <p className="lead">{lead}</p>}
        {words.logger && (
          <p className="logger-key" role="note">
            {words.logger}
          </p>
        )}
        {words.vouched.map((line) => (
          <p className="vouched" key={line}>
            {line}
          </p>
        ))}
        {words.running && <p className="logger-on">{words.running}</p>}
        {words.stop && <p className="no-stop">{words.stop}</p>}
        {hand && !hand.inSlip && (
          <LoggerLink hand={hand} now={trip?.carrier?.name} quiet={!wanted || hand.here}>
            <button type="button" className="press" onClick={() => go({ call: hand.address, hand })}>
              Copy the logger link for {keptName(hand)}
            </button>
          </LoggerLink>
        )}
      </section>
      {words.cheat ? (
        <section className="lies" aria-label="The cheat">
          <Cheat words={words.cheat} />
        </section>
      ) : (
        trip && (
          <Chart
            shipment={shipment}
            now={now}
            focus={position}
            note={count > 1 ? `Trip ${position} of ${count}.` : "One trip."}
          />
        )
      )}
      {box && <Box box={box} />}
      {trip && <Pay trip={trip} now={now} of={count} />}
      {ready && <MoneyLine money={words.money} as={words.as} only={words.only} />}
      <Act
        who={slip.who}
        action={slip.action}
        small={wait ?? slip.small}
        done={said?.words ?? play.done}
        wrong={said ? said.wrong : play.wrong}
        busy={busy}
        onPress={() => slip.does && go(slip.does)}
        ways={[slip.link, slip.quiet].flatMap((way) =>
          way ? [{ label: way.label, onPress: () => go(way.does) }] : [],
        )}
      >
        {words.keep && <p className="device">{KEEP_BOX}</p>}
        {slip.does && "copy" in slip.does && (
          <Copy value={slip.does.copy} label="The link with your half of the pickup" />
        )}
        {apart.called && <Copy value={apart.called.link} label={`The link for ${apart.called.name}`} />}
        {hand?.inSlip && (
          <div className="logger-link">
            <KeyWords hand={hand} now={trip?.carrier?.name} />
          </div>
        )}
        {words.device && <p className="device">{words.device}</p>}
      </Act>
      {ready && <p className="simulated">{SIMULATED}</p>}
      {others.length > 0 && (
        <section className="rest">
          <h2>{others.every((t) => t.position === position) ? "Earlier tries" : "The other trips"}</h2>
          <ol className="rows">
            {others.map((t) => (
              <TripRow key={`${t.position}.${t.attempt}`} trip={t} now={now} />
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}

/** What the slip says after a logger link was opened. */
const linkWords = {
  kept: (position: number) => `This browser has the logger's key of trip ${position} now.`,
  unkept: () => "This browser cannot keep the logger's key. Open the link in another browser.",
  other: (position: number) =>
    `This link is for another logger, not the one of trip ${position}. Nothing was kept.`,
  broken: () => "The logger link is not complete. Ask for it again, and copy all of it.",
};
/** The trip screen of a shipment, or of one trip alone. */
export const TripScreen = eachTurn(function TripScreen(props: TripScreenProps) {
  const solo = props.solo === true;
  const position = props.solo ? 1 : props.position;
  const play = usePlay(props.solo ? "" : props.id, solo);
  const router = useRouter();
  const say = useSay();
  useShipHeader({
    // The header is about the company, never about an address made for one order.
    seat: play.ready ? (play.me.usual ?? play.me) : null,
    // Until the server and the ledger have answered, the shipment in the play is only the sample.
    shipment: solo || !play.ready ? null : play.shipment,
    silent: play.quiet,
  });
  const signIn = useSignIn();
  const own = useOwn();
  // A half that came with a link stands after the # and never reaches the server. Opening it signs nothing.
  const [hash, setHash] = useState("");
  // A logger link's seed stands there too, until the ledger's own key can be compared with it.
  const [seedLink, setSeedLink] = useState("");
  const [called, setCalled] = useState<Apart["called"] & { position: number }>();
  const [made, setMade] = useState<NonNullable<Apart["made"]> & { position: number }>();
  const [halfBusy, setHalfBusy] = useState<Apart["busy"]>(null);
  /** half: it is about a pickup on two devices, so it is over when the pickup is. */
  const [said, setSaid] = useState<{ words: string; wrong: boolean; half: boolean } | null>(null);
  /** The trip whose carrier was asked whether it means to open the box. */
  const [opening, setOpening] = useState<number | null>(null);
  const pressedAt = useRef(0);
  const halving = useRef(false);
  const [share, setShare] = useState(false);
  useEffect(() => {
    const read = () => {
      setHash(/^#h\d/.test(location.hash) ? location.hash.slice(1) : "");
      setSeedLink(/^#l\d/.test(location.hash) ? location.hash : "");
    };
    read();
    setShare(typeof navigator.share === "function");
    addEventListener("hashchange", read);
    return () => removeEventListener("hashchange", read);
  }, []);
  useEffect(() => {
    if (!seedLink || !play.ready || solo) return;
    const seed = loggerIn(seedLink);
    const kept = seed ? play.logger.keep(position, seed) : "broken";
    // The trip is not locked yet as far as this page knows. The link waits in the address for the next read.
    if (kept === null) return;
    history.replaceState(history.state, "", location.pathname + location.search);
    setSeedLink("");
    play.told(linkWords[kept](position), kept !== "kept");
  }, [seedLink, play, position, solo]);
  // Each made address of the carrier's stops is checked before its pickup, and only a yes is shown.
  const places = useMemo(() => {
    const trip = play.shipment.trips.find((t) => t.live && t.position === position);
    const carries =
      play.ready && play.shipment.privacy && trip?.carrier?.address === play.me.signer.address;
    return trip && carries ? madeStops(play.shipment, trip) : [];
  }, [play, position]);
  const [vouched, checkAgain] = useVouched(play.shipment.id, places);
  const apart: Apart = {
    vouched,
    called: called?.position === position ? called : undefined,
    got: hash && play.ready ? play.half.read(position, hash) : undefined,
    made: made?.position === position ? made : undefined,
    busy: halfBusy,
    opening: opening === position,
    share,
    own: own !== null,
  };
  const words = tripWords(play, position, solo, apart);
  const { does } = words.slip;
  // In a shipment the receiver's own screen is the sign screen. The seat moves there by itself.
  const sign =
    play.ready && !solo && does && "go" in does && does.go === signHref(play.shipment.id, position)
      ? does.go
      : null;
  useEffect(() => {
    if (sign) router.replace(sign);
  }, [sign, router]);
  // A refusal is spoken in full, once, after the slip has said its own line.
  const lies = play.lies[position]?.length ?? 0;
  const heard = useRef<number | null>(null);
  const { action } = words.slip;
  useEffect(() => {
    // What the play finds when it is first read was refused, and spoken, before a reload.
    if (!play.ready) return;
    const bonus = play.shipment.trips.find((t) => t.live && t.position === position)?.terms.bonus;
    if (heard.current !== null && lies > heard.current && bonus)
      say(
        `Refused. Proof, error 307. ${xlm(BigInt(bonus))} XLM is still locked. Next: ${action.charAt(0).toLowerCase()}${action.slice(1)}.`,
      );
    heard.current = lies;
  }, [lies, action, play.ready, play.shipment.trips, position, say]);
  // On a phone the button can lie over the second lie, and a page that was scrolled to its foot has it above the window.
  // So the page goes to the newest refusal and to what it says.
  const told = words.cheat?.moves.map((move) => move.ledger ?? "").join("|");
  useEffect(() => {
    if (!told || told === "|") return;
    const lie = [...document.querySelectorAll(".moves > [data-stamped]")].at(-1);
    const act = document.querySelector(".act")?.getBoundingClientRect();
    if (!lie || !act) return;
    const { top, bottom, left } = lie.getBoundingClientRect();
    const under = bottom - (left < act.right ? act.top : innerHeight);
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const by = under > 0 ? under : Math.min(0, top - 12);
    if (by) scrollBy({ top: by, behavior: still ? "auto" : "smooth" });
  }, [told]);
  // The seal breaking is spoken once. Later readings are not.
  const opened = words.box?.opened ?? false;
  const was = useRef<boolean | null>(null);
  useEffect(() => {
    if (!play.ready) return;
    if (opened && was.current === false) say("Seal opened.");
    was.current = opened;
  }, [opened, play.ready, say]);

  /** One press on a half at a time. The other device may be waiting, so every answer is said in full. */
  async function halve(which: "half" | "finish") {
    if (halving.current) return;
    halving.current = true;
    setHalfBusy(which);
    setSaid(null);
    try {
      if (which === "half") {
        const answer = await play.half.sign(position);
        if (answer.kind !== "ok")
          return setSaid({ words: answerWords(answer), wrong: true, half: true });
        const { origin, pathname } = location;
        setMade({
          position,
          link: `${origin}${pathname}#${answer.value.hash}`,
          until: answer.value.until,
        });
      } else {
        const answer = await play.half.finish(position, hash);
        if (answer.kind !== "ok")
          return setSaid({ words: answerWords(answer), wrong: true, half: true });
        // A half is good for one pickup, so it goes out of the address too.
        history.replaceState(history.state, "", location.pathname + location.search);
        setHash("");
        play.told(`Done as ${play.me.name}: pickup signed.`);
      }
    } catch {
      const sent = which === "half" ? "Nothing was sent." : "Look at the trip before you try again.";
      setSaid({ words: `Something broke on this page. ${sent}`, wrong: true, half: true });
    } finally {
      halving.current = false;
      setHalfBusy(null);
    }
  }
  const handOver = (work: Promise<void> | undefined, done: string, half = true) =>
    (work ?? Promise.reject()).then(
      () => setSaid({ words: done, wrong: false, half }),
      (error?: Error) => {
        // Closing the share sheet is no fault.
        if (error?.name !== "AbortError")
          setSaid({ words: "The link was not copied. Copy it from the page.", wrong: true, half });
      },
    );
  /** Makes the link that one of this trip's companies opens on its own device, with the key that the page showed. */
  function call(address: string, hand?: ToHand) {
    const t = play.shipment.trips.find((x) => x.live && x.position === position);
    const company = [t?.carrier, t?.giver, t?.receiver].find((x) => x?.address === address);
    const { origin } = location;
    const link = tripLink(origin, play.shipment.id, position, hand);
    setCalled({ position, name: hand ? keptName(hand) : nameOf(company ?? null), link });
    void handOver(navigator.clipboard?.writeText(link), "The link is copied.", false);
  }

  function go(what: Does) {
    // Taps that come one on another go on from the last button. They answer no question that came under the finger.
    const tapping = performance.now() - pressedAt.current < 700;
    pressedAt.current = performance.now();
    if (said && !said.half) setSaid(null);
    if ("call" in what) call(what.call, what.hand);
    else if ("half" in what) void halve("half");
    else if ("finish" in what) void halve("finish");
    else if ("copy" in what)
      void handOver(navigator.clipboard?.writeText(what.copy), "The link is copied.");
    else if ("share" in what)
      void handOver(navigator.share?.({ url: what.share }), "The link is shared.");
    else if ("go" in what && what.go === SIGN_IN) void signIn();
    else if ("press" in what) {
      if (opening === position && tapping) return;
      holdFocus(NEXT);
      void play.press(what.press, what.position);
    } else if ("close" in what) play.closeBox(what.close);
    else if ("opening" in what) {
      setOpening(what.opening ? position : null);
      holdFocus(NEXT);
    } else if ("check" in what) checkAgain();
    else if ("read" in what) void play.refresh();
    else if ("cheat" in what) play.cheatOn(what.cheat);
    else if ("itself" in what) void play.playItself(what.itself);
    else if ("nothing" in what) {
      const next = play.sayNothing(what.nothing);
      // Another trip that said nothing is not a step to be sent to. This one says how both can still be proven.
      if (next && next.position !== position && !play.unsaid.includes(next.position))
        router.push(`/shipments/${play.shipment.id}/trips/${next.position}`);
    } else if ("show" in what) router.push(`/shipments/${play.shipment.id}/trips/${what.show}`);
    else router.push(what.go);
  }
  if (!solo && play.ready && play.shipment.privacy === "closed")
    return <ClosedHere shipment={play.shipment} />;
  // Another trip, or a pickup that is over, has nothing to do with what was said of a half.
  const pending = play.shipment.trips.some(
    (t) => t.live && t.position === position && t.status === "open",
  );
  return (
    <TripView
      play={play}
      position={position}
      solo={solo}
      apart={apart}
      said={said && (pending || !said.half) ? said : null}
      go={go}
    />
  );
});
