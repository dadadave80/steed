"use client";

import { type Money, moneyOf } from "@steed/sdk/shipment";
import type { Company, Trip } from "@steed/sdk/shipment-wire";
import { useRouter } from "next/navigation";
import { type CSSProperties, Fragment, useEffect, useRef, useState } from "react";
import { isDemo } from "../../lib/ship/acting";
import { isOffset } from "../../lib/ship/agreed";
import { type LivePlay, usePlay } from "../../lib/ship/play";
import { SEATS } from "../../lib/ship/sample";
import { proven, receiptHref } from "../../lib/ship/sent";
import { SIGN_IN } from "../../lib/ship/sign-in-types";
import { eachTurn } from "../../lib/ship/turn";
import type { Press } from "../../lib/ship/types";
import { answerWords, clock, sealWords, statusWords, xlm } from "../../lib/ship/words";
import { promptsFor, SIGN_APART } from "./apart";
import { Cheat, type CheatWords, cheatWords } from "./cheat";
import { Desk, Slip as SlipView, useWait } from "./desk";
import { useSay, useShipHeader } from "./frame";
import { LiveMap } from "./live-map";
import { mapFacts } from "./map-facts";
import { useOwn, useSignIn } from "./sign-in";
import { LEAST_SECS, nameOf, shortOf } from "./ticket";
import "./trip.css";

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
  | { share: string }
  /** Another trip of this shipment. */
  | { show: number }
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
};
type Way = { label: string; does: Does };
type Slip = {
  who: string;
  action: string;
  small: string;
  /** Orange, for the presses that cheat. */
  hot: boolean;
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
  slip: Slip;
  /** Whose words the money line uses. */
  as: "shipper" | "carrier" | undefined;
  /** What the money line adds up: a carrier's own trips, one trip, or the whole shipment for everybody else. */
  money: Money;
  /** The trip whose money that is, when it is one trip's. The sum says so. */
  only: number | undefined;
  bay: {
    caption: string;
    from: [string, string];
    to: [string, string];
    plate: string;
    way: Trip["mode"];
    /** How far along the route the box is, 0 to 1. */
    at: number;
    summary: string;
  } | null;
};

/** Small print that stands while the slip is busy, because nothing waits for a ledger yet. */
const ASKED = "Its answer comes back before anything is sent to the ledger.";
const MAKES = "This browser makes it.";
const ways = { boat: "On the water", truck: "On the road", drone: "In the air", other: "On the way" };
const modes = { boat: "Boat", truck: "Truck", drone: "Drone", other: "Other" };
const amount = (...stroops: (string | bigint)[]) =>
  xlm(stroops.reduce<bigint>((n, s) => n + BigInt(s), 0n));
const seconds = (n: number) => (n === 1 ? "1 second" : `${n} seconds`);
const list = (names: string[]) =>
  names.length < 3 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** One decimal, or two when one would put the reading on the wrong side of a limit: 8.02 is never 8.0. */
export function degrees(centi: number): string {
  const one = (centi / 100).toFixed(1);
  const wrong = (centi > 800 && Number(one) <= 8) || (centi < 200 && Number(one) >= 2);
  return `${wrong ? (centi / 100).toFixed(2) : one} °C`;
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
        ? `Seal closed. ${outside} of the ${n} ${outside === 1 ? "is" : "are"} outside 2 to 8 °C. `
        : `Seal closed, and between 2 and 8 °C, in all ${n}. `;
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

/** What the play says when signing in would not help. */
const BROKEN = /^(Steed is not answering|Something broke on this page)/;
/** The page plays a trip only with the demo's own eight companies. It never signs as a person's own. */
const pagePlayable = ({ giver, carrier, receiver }: Trip) =>
  [giver, carrier, receiver].every((c) => SEATS.some((s) => s.n !== 9 && s.name === c?.name));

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
  const none: Slip = { who: "", action: "", small: "", hot: false, does: null, link: null, quiet: null };
  const plain = { silent: play.quiet, box: null, cheat: null, as, money, only, bay: null } as const;
  // Until the ledger has answered, the page says nothing about any trip or any money. Silence has its own words.
  if (!play.ready)
    return {
      ...plain,
      title: play.fault ?? (play.quiet ? "Stellar is not answering." : "Reading the ledger."),
      lead: play.fault
        ? "Money and proofs are on Stellar and are not affected."
        : play.quiet
          ? "The money sits in the contract, not on this page. It stays there while we wait."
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
      ? `Next: after ${clock((t.deliveredAt ?? 0) + t.terms.proveSecs)} the ${amount(t.terms.bonus)} XLM of trip ${t.position} can go back to the shipper.`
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
    small: `The deadline was ${clock(deadline)} UTC. Anyone can press this.`,
    does: press("refund"),
  });
  // The companies the next press needs whose keys are not in this browser. They are named, and no button is offered.
  const away = mine ? (next?.away ?? []) : [];
  const waitsFor = (they: string): Slip => ({
    ...none,
    who: `Waiting for ${list(away.map((company) => nameOf(company)))}.`,
    small: `They ${they}. You do not need to do anything.`,
  });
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
        action: busy === "finish" ? "Signing the pickup" : "Finish the pickup",
        small: `${other} signed its half. It works for ${minutes(got.until)}. ${short} gets ${amount(pickup)} at once.`,
        does: { finish: position },
      };
    if (made && left(made.until) > 0)
      return {
        ...none,
        who: `You signed your half. Send the link to ${other}.`,
        action: "Copy the link",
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
      action: busy === "half" ? "Signing your half" : "Sign my half",
      small: `${link}${
        is(trip.giver) ? "Sign only when you hand the box over." : "Sign only when you take the box."
      } ${other} can finish the pickup for about 8 minutes.`,
      does: { half: position },
    };
  };

  const stops = [shipment.stops[position - 1], shipment.stops[position]];
  const leg = { from: stops[0]?.place ?? "", to: stops[1]?.place ?? "" };
  const bay: TripWords["bay"] = {
    caption: `${trips.length > 1 ? `Trip ${position} of ${trips.length}` : "One trip"}. The picture is illustrative.`,
    from: [giver, trip.pickedAt ? `${leg.from}. Left ${clock(trip.pickedAt)}` : leg.from],
    to: [
      receiver,
      trip.deliveredAt
        ? `${leg.to}. Signed for ${clock(trip.deliveredAt)}`
        : status === "open" || status === "moving"
          ? `${leg.to}. Due by ${clock(terms.deliverBy)}`
          : leg.to,
    ],
    plate: `${modes[trip.mode]} · ${carrier}`,
    way: trip.mode,
    at: trip.deliveredAt
      ? 1
      : trip.pickedAt
        ? Math.min(1, Math.max(0, (now - trip.pickedAt) / LEAST_SECS))
        : 0,
    summary: `Trip ${position}, by ${modes[trip.mode].toLowerCase()} with ${carrier}, from ${giver}, ${leg.from}, to ${receiver}, ${leg.to}. ${statusWords(trip, now)}`,
  };
  const screen = (
    title: string,
    lead: string,
    slip: Slip,
    more: Partial<Pick<TripWords, "box" | "cheat">> = {},
  ): TripWords => ({
    ...plain,
    bay,
    // While Stellar is silent the screen says so, and never that anything was refused.
    title: play.quiet ? "Stellar is not answering." : title,
    lead: play.quiet
      ? "The money sits in the contract, not on this page. It stays there while we wait."
      : lead,
    slip,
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
      "Keep it sealed and cold across the bay.",
      "A seal and a temperature logger travel with the box. In all 16 readings of a trip the seal has to be closed and the box between 2 and 8 °C.",
      mine && away.length
        ? waitsFor("lock the money")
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
        `Too late to pick up. The deadline was ${clock(terms.pickupBy)}.`,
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
    return screen(
      `The box is at ${giver}.`,
      `Look at the seal and read the logger first. If the new seal is open or the box is out of range, it counts against the carrier.${
        away.length === 1 && next?.press === "pickup" ? ` ${SIGN_APART}` : ""
      }`,
      mine && next?.press === "pickup" && away.length
        ? away.length === 1
          ? halfway(nameOf(away[0] ?? null))
          : waitsFor("sign the pickup")
        : mine && next?.press === "pickup"
          ? {
              ...none,
              who: `You are ${giver} and ${carrier}.`,
              action: busy === "pickup" ? "Signing the pickup" : "Sign the pickup",
              small: `Two signatures. ${short} gets ${amount(pickup)} at once.`,
              does: press("pickup"),
              link:
                !solo && position !== 2 && !busy && pagePlayable(trip)
                  ? { label: "or let the page play this trip", does: { itself: position } }
                  : null,
            }
          : onward(`Nothing for ${carrier} yet.`),
      {
        box:
          mine && (!away.length || (away.length === 1 && is(trip.carrier))) ? boxWords(undefined) : null,
      },
    );
  }

  if (status === "moving") {
    if (now >= terms.deliverBy)
      return screen(
        `Too late to sign for the box. The deadline was ${clock(terms.deliverBy)}.`,
        `${carrier} keeps the ${amount(pickup)} for the pickup. The other ${amount(delivery, bonus)} can go back to the shipper. A late trip can never be proven sealed and cold.`,
        returns("delivery", terms.deliverBy, amount(delivery, bonus)),
      );
    if (mine && next?.press === "deliver") {
      const sign = `/shipments/${shipment.id}/trips/${position}/sign`;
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
              does: solo ? press("deliver") : { go: sign },
            },
      );
    }
    const left = (trip.pickedAt ?? now) + LEAST_SECS - now;
    if (!mine || away.length)
      return screen(
        `${ways[trip.mode]}.`,
        `${carrier} has the box.`,
        away.length
          ? {
              ...waitsFor("carry the box"),
              // The same company signs for it next.
              ...(left > 0 &&
                is(trip.receiver) && { small: `You can sign for the box in ${seconds(left)}.` }),
            }
          : onward(`Nothing for ${carrier} yet.`),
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
                : `This breaks the seal and lets warm air in. Or leave it shut and earn all ${all}.`,
            hot: !open && !broken,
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
                : `Keep the box shut and cold, and you earn all ${all}. You do not need to press anything.`,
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
    if (!mine && !unsaid)
      return screen(
        signed,
        "The logger signed 16 readings. The ledger has not seen them.",
        onward(`Nothing for ${carrier} yet.`),
      );
    // The readings are in the carrier's browser alone. This one has nothing to show, to file or to be asked.
    if (mine && away.length)
      return screen(
        signed,
        "The logger signed 16 readings. The ledger has not seen them.",
        waitsFor("file the proof"),
      );
    // The proof and both lies are about the 16 signed readings. A browser that does not hold them all says nothing
    // about the seal or the temperature, and offers neither.
    if (!box?.signed || box.slots.length < 16)
      return screen(signed, "The logger signed 16 readings. The ledger has not seen them.", {
        ...none,
        who: is(trip.carrier) ? `You are ${carrier}, the carrier.` : `Waiting for ${carrier}.`,
        small: "This browser does not hold this trip's readings, so it cannot make the proof.",
      });
    const making = busy !== null && play.making;
    const fails = box.failing > 0;
    const settles = fails
      ? `It sends ${amount(bonus)} XLM back to the shipper now, not after ${clock(due)} UTC.`
      : `It pays ${amount(bonus)} XLM to the carrier.`;
    if (unsaid) {
      // Its carrier has chosen, so the button is somebody else's next step and the proof is the quiet way. While the
      // page plays another trip a press sends nothing, and what is on its way is that trip's.
      const here = play.pagePlays === null && (making || busy === "prove");
      return screen(
        `Trip ${position} has no proof.`,
        `${carrier} said nothing, and nothing was signed for it. After ${clock(due)} the ${amount(bonus)} XLM can go back to the shipper, and the trip then reads No proof filed.`,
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
    const goesBack = `Say nothing, and the ${amount(bonus)} XLM can go back after ${clock(due)} UTC.`;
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
          hot: lie && !busy,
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
        ? `A proof of it sends ${amount(bonus)} XLM back to the shipper now. Say nothing, and it can go back after ${clock(due)}. The trip then reads No proof filed.`
        : "The logger signed 16 readings. The ledger has not seen them.",
      {
        ...none,
        who: `You are ${carrier}, the carrier.`,
        action: making ? "Making the proof" : busy === "prove" ? "Sending the proof" : "File the proof",
        small: making
          ? MAKES
          : fails
            ? settles
            : `It pays you ${amount(bonus)} XLM if the seal stayed closed and all 16 readings were inside 2 to 8 °C.`,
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

  const closed = onward(`Trip ${position} is closed.`);
  const played = play.pagePlayed.includes(position) ? " The page played this trip." : "";
  if (status === "cold")
    return screen(
      `${carrier} earned all ${all}.`,
      `The contract never saw the seal or a temperature. It saw a proof that all 16 readings had the seal closed and were inside 2 to 8 °C.${played}`,
      closed,
    );
  if (status === "warm") {
    const own = !box
      ? ""
      : box.opened
        ? ` Your record says: Seal opened, from reading ${box.openedFrom}.`
        : ` Your record says: ${box.failing} of the 16 readings ${box.failing === 1 ? "was" : "were"} outside 2 to 8 °C.`;
    return screen(
      `${carrier} keeps ${paid}. The shipper gets ${amount(bonus)} back.`,
      `The contract saw a proof that the box was opened, or was outside 2 to 8 °C. It cannot say which.${own}${played}`,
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

/** The seal's mark: a lock, shut or open. Its words always stand beside it. */
function Lock({ opened }: { opened: boolean }) {
  return (
    <svg
      className="lock"
      data-seal={opened ? "opened" : "closed"}
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <rect x="5" y="11" width="14" height="9" rx="1.5" />
      <path d={opened ? "M8 11V7a4 4 0 0 1 7.6-1.7" : "M8 11V7a4 4 0 0 1 8 0v4"} />
    </svg>
  );
}

// The route on the picture, in hundredths of its width and height.
const route = { x1: 15, y1: 33, x2: 85, y2: 16.5 };

/** One trip of a play: the stage or the cheat, and the desk under it. It reads the play and holds nothing. */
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
  const { slip, box, bay } = words;
  const busy = play.busy !== null || !!apart.busy;
  const done = said?.words ?? play.done;
  const wrong = said ? said.wrong : play.wrong;
  const early = slip.small === ASKED || slip.small === MAKES ? slip.small : undefined;
  const wait = useWait(busy, play.me, play.shipment.trips, early);
  const ways = [slip.link, slip.quiet].filter((way) => way !== null);
  const at = bay
    ? {
        x: route.x1 + (route.x2 - route.x1) * bay.at,
        y: (route.y1 + (route.y2 - route.y1) * bay.at) * 2,
      }
    : null;
  return (
    <div className="run">
      {words.cheat ? (
        <section className="stage lies" aria-label="The cheat">
          <Cheat words={words.cheat} />
        </section>
      ) : (
        <section className="stage" aria-label="The trip">
          <div className="say">
            <h1>{words.title}</h1>
            {words.lead && <p className="lead">{words.lead}</p>}
            {slip.does && "copy" in slip.does && (
              <input
                className="half"
                readOnly
                value={slip.does.copy}
                aria-label="The link with your half of the pickup"
                onFocus={(event) => event.target.select()}
              />
            )}
          </div>
          {box && (
            <div className="temp">
              <dl>
                <div className="seal">
                  <dt className="vh">The seal</dt>
                  <dd className={box.opened ? "bad" : undefined}>
                    <Lock opened={box.opened} />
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
              <svg viewBox="0 0 400 74" preserveAspectRatio="none" aria-hidden="true">
                <rect className="band" x="0" y="16" width="400" height="44" />
                <line className="limit" x1="0" y1="16" x2="400" y2="16" />
                <line className="limit" x1="0" y1="60" x2="400" y2="60" />
                {box.dots.map((dot) => (
                  <circle
                    key={dot.x}
                    className={dot.bad ? "bad" : undefined}
                    cx={dot.x}
                    cy={dot.y}
                    r="3.4"
                  />
                ))}
              </svg>
              <p>{box.note}</p>
            </div>
          )}
          {bay && at && (
            <div className="map">
              <LiveMap
                className="bay-live"
                facts={mapFacts({ ...play.shipment, now: play.now, focus: position })}
                note={bay.caption.replace(" The picture is illustrative.", "")}
                credit
              >
                <figure className="bay" data-way={bay.way}>
                  <img src="/ship/bay-wide.webp" alt="" width="2976" height="1020" />
                  <svg viewBox="0 0 100 50" preserveAspectRatio="none" aria-hidden="true">
                    <line {...route} />
                    <circle cx={route.x1} cy={route.y1} r="1.1" />
                    <circle cx={route.x2} cy={route.y2} r="1.1" />
                  </svg>
                  <figcaption>{bay.caption}</figcaption>
                  <p className="vh">{bay.summary}</p>
                  <p className="place from" aria-hidden="true">
                    <b>{bay.from[0]}</b>
                    <span>{bay.from[1]}</span>
                  </p>
                  <p className="place to" aria-hidden="true">
                    <b>{bay.to[0]}</b>
                    <span>{bay.to[1]}</span>
                  </p>
                  <p
                    className="rider"
                    aria-hidden="true"
                    data-start={bay.at < 0.36 || undefined}
                    data-end={bay.at > 0.55 || undefined}
                    style={{ "--x": `${at.x}%`, "--y": `${at.y}%` } as CSSProperties}
                  >
                    <i />
                    <span className="plate">{bay.plate}</span>
                  </p>
                </figure>
              </LiveMap>
              <p className="credit">
                Map services and data available from U.S. Geological Survey, National Geospatial Program.
              </p>
            </div>
          )}
        </section>
      )}
      {play.ready ? (
        <Desk
          money={words.money}
          trips={play.shipment.trips}
          as={words.as}
          only={words.only}
          at={position}
          tripCount={play.shipment.tripCount}
          slip={{
            who: slip.who,
            action: slip.action,
            small: wait ?? slip.small,
            done,
            wrong,
            busy,
            hot: slip.hot,
            onPress: () => slip.does && go(slip.does),
            more:
              ways.length > 0 &&
              ways.map((way, n) => (
                <Fragment key={way.label}>
                  {n > 0 && " "}
                  <button type="button" className="or-link" onClick={() => go(way.does)}>
                    {way.label}
                  </button>
                </Fragment>
              )),
          }}
        />
      ) : (
        // Before the ledger has answered there is no money line and no ticket. The page knows neither yet.
        <section className="desk" aria-label="This shipment">
          <div className="deskrow">
            <SlipView
              who={slip.who}
              action={slip.action}
              small={slip.small}
              done={done}
              wrong={wrong}
              busy={busy}
              onPress={() => slip.does && go(slip.does)}
            />
          </div>
        </section>
      )}
    </div>
  );
}

/** The trip screen of a shipment, or of one trip alone. */
export const TripScreen = eachTurn(function TripScreen(props: TripScreenProps) {
  const solo = props.solo === true;
  const position = props.solo ? 1 : props.position;
  const play = usePlay(props.solo ? "" : props.id, solo);
  const router = useRouter();
  const say = useSay();
  useShipHeader({
    seat: play.ready ? play.me : null,
    // Until the server and the ledger have answered, the shipment in the play is only the sample.
    shipment: solo || !play.ready ? null : play.shipment,
    silent: play.quiet,
  });
  const signIn = useSignIn();
  const own = useOwn();
  // A half that came with a link stands after the # and never reaches the server. Opening it signs nothing.
  const [hash, setHash] = useState("");
  const [made, setMade] = useState<NonNullable<Apart["made"]> & { position: number }>();
  const [halfBusy, setHalfBusy] = useState<Apart["busy"]>(null);
  const [said, setSaid] = useState<{ words: string; wrong: boolean } | null>(null);
  /** The trip whose carrier was asked whether it means to open the box. */
  const [opening, setOpening] = useState<number | null>(null);
  const halving = useRef(false);
  const [share, setShare] = useState(false);
  useEffect(() => {
    const read = () => setHash(/^#h\d/.test(location.hash) ? location.hash.slice(1) : "");
    read();
    setShare(typeof navigator.share === "function");
    addEventListener("hashchange", read);
    return () => removeEventListener("hashchange", read);
  }, []);
  const apart: Apart = {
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
  const sign = play.ready && does && "go" in does && play.next?.press === "deliver" ? does.go : null;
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
  // On a phone the desk can lie over the second lie, so the page goes on to the newest refusal and to what it says.
  const told = words.cheat?.moves.map((move) => move.ledger ?? "").join("|");
  useEffect(() => {
    if (!told || told === "|") return;
    const lie = [...document.querySelectorAll(".moves > [data-stamped]")].at(-1);
    const desk = document.querySelector(".desk");
    if (!lie || !desk) return;
    const under = lie.getBoundingClientRect().bottom - desk.getBoundingClientRect().top;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (under > 0) scrollBy({ top: under, behavior: still ? "auto" : "smooth" });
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
        if (answer.kind !== "ok") return setSaid({ words: answerWords(answer), wrong: true });
        const { origin, pathname } = location;
        setMade({
          position,
          link: `${origin}${pathname}#${answer.value.hash}`,
          until: answer.value.until,
        });
      } else {
        const answer = await play.half.finish(position, hash);
        if (answer.kind !== "ok") return setSaid({ words: answerWords(answer), wrong: true });
        // A half is good for one pickup, so it goes out of the address too.
        history.replaceState(history.state, "", location.pathname + location.search);
        setHash("");
        play.told(`Done as ${play.me.name}: pickup signed.`);
      }
    } catch {
      const sent = which === "half" ? "Nothing was sent." : "Look at the trip before you try again.";
      setSaid({ words: `Something broke on this page. ${sent}`, wrong: true });
    } finally {
      halving.current = false;
      setHalfBusy(null);
    }
  }
  const handOver = (work: Promise<void> | undefined, done: string) =>
    (work ?? Promise.reject()).then(
      () => setSaid({ words: done, wrong: false }),
      (error?: Error) => {
        // Closing the share sheet is no fault.
        if (error?.name !== "AbortError")
          setSaid({ words: "The link was not copied. Copy it from the page.", wrong: true });
      },
    );

  function go(what: Does) {
    if ("half" in what) void halve("half");
    else if ("finish" in what) void halve("finish");
    else if ("copy" in what)
      void handOver(navigator.clipboard?.writeText(what.copy), "The link is copied.");
    else if ("share" in what)
      void handOver(navigator.share?.({ url: what.share }), "The link is shared.");
    else if ("go" in what && what.go === SIGN_IN) void signIn();
    else if ("press" in what) void play.press(what.press, what.position);
    else if ("close" in what) play.closeBox(what.close);
    else if ("opening" in what) setOpening(what.opening ? position : null);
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
      said={pending ? said : null}
      go={go}
    />
  );
});
