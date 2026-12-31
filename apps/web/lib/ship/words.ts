// Words every shipment screen shares, so a state reads the same on the rail, the board and the public page.
import type { Trip } from "@steed/sdk/shipment-wire";
import { type Answer, WAYBILL_ERRORS } from "@steed/sdk/waybill-types";

/** On every page's foot and in the company's menu. */
export const TEST_MONEY =
  "Test money. It has no value and stays in this company. Stellar can reset the test network, and then old shipments are gone.";

/** What the page cannot promise of a test like this one. The trip, the shipment page and the receipt say it. */
export const SIMULATED =
  "The seal and the logger are simulated. The shipper made the logger's key, so on this test the proof shows how the rule works, not what happened to a real box.";
/** What no proof covers. Said where somebody signs for a box, and where anyone checks the shipment. */
export const NOT_INSIDE = "Steed does not check what is in the box.";
export const NOT_AUDITED = "The contract is not audited. The proving key is a test key.";

/** The contract's three endings, as the screens say them. The contract gives one answer: it cannot say which of the two failed a trip. */
export const STATE_WORDS = {
  cold: "Proven sealed and cold",
  warm: "Proven opened or out of range",
  noProof: "No proof filed",
} as const;

/** Beside the temperature, on the carrier's own screen only. */
export const sealWords = (opened: boolean) => (opened ? "Seal opened" : "Seal closed");

export type Tone = "outline" | "lime" | "orange" | "grey";

/** Hours and minutes alone, UTC: for a line that names the day itself, or says when the ledger was last read. */
export const hours = (time: number) => new Date(time * 1000).toISOString().slice(11, 16);
/** 31 December, UTC. */
export const day = (time: number) =>
  new Date(time * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
/**
 * A ledger time as the screens print it, UTC: 14:10, and 14:10 on 31 December when that is not the ledger's own day.
 * now is the last closed ledger's time, never the visitor's clock.
 */
export const clock = (time: number, now: number) =>
  Math.floor(time / 86_400) === Math.floor(now / 86_400)
    ? hours(time)
    : `${hours(time)} on ${day(time)}`;
/** A whole number as every screen writes it: 1,200. */
export const num = (n: number | bigint) => n.toLocaleString("en-US");
/** Stroops as XLM, with no float in between: 2350000000 reads 235, and 700000001 reads 70.0000001. */
export function xlm(stroops: bigint): string {
  const part = (stroops % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return `${num(stroops / 10_000_000n)}${part && `.${part}`}`;
}
const tries = ["", "second", "third", "fourth", "fifth"];
const short = (address: string) => `${address.slice(0, 4)}…${address.slice(-4)}`;

function line(trip: Trip, now: number): [string, Tone] {
  const { terms, status, pickedAt, deliveredAt } = trip;
  if (status === "planned") return ["Planned. Not locked.", "outline"];
  if (status === "waiting") return ["Locking. Waiting for the ledger.", "outline"];
  if (status === "open")
    return now < terms.pickupBy
      ? [`Locked. Pick up by ${clock(terms.pickupBy, now)}.`, "lime"]
      : ["Expired. Refund waiting.", "orange"];
  if (status === "moving") {
    const carrier = trip.carrier ? (trip.carrier.name ?? short(trip.carrier.address)) : "the carrier";
    return now < terms.deliverBy
      ? [
          `With ${carrier} since ${clock(pickedAt ?? 0, now)}. Due by ${clock(terms.deliverBy, now)}.`,
          "lime",
        ]
      : ["Not delivered. Refund waiting.", "orange"];
  }
  if (status === "delivered") {
    const due = (deliveredAt ?? 0) + terms.proveSecs;
    return now < due
      ? [`Signed for at ${clock(deliveredAt ?? 0, now)}. Proof due by ${clock(due, now)}.`, "lime"]
      : [`${STATE_WORDS.noProof}. Refund waiting.`, "orange"];
  }
  if (status === "cold") return [`${STATE_WORDS.cold}.`, "lime"];
  if (status === "warm") return [`${STATE_WORDS.warm}.`, "orange"];
  if (deliveredAt !== null) return [`${STATE_WORDS.noProof}.`, "grey"];
  if (pickedAt !== null) return ["Not delivered.", "orange"];
  return trip.closedAt !== null && trip.closedAt < terms.pickupBy
    ? ["Withdrawn.", "grey"]
    : ["Expired.", "grey"];
}
const again = (trip: Trip) =>
  trip.attempt > 0
    ? `Trip ${trip.position}, ${tries[trip.attempt] ?? `try ${trip.attempt + 1}`} try. `
    : "";

/** One state line for a trip. now is the last closed ledger's time, never the visitor's clock. Clock times are UTC. */
export function statusWords(trip: Trip, now: number): string {
  return again(trip) + line(trip, now)[0];
}
/** The colour that goes with the line. It never stands without the words. */
export function statusTone(trip: Trip, now: number): Tone {
  return line(trip, now)[1];
}

const failed = {
  // One line for a wallet's window and for a passkey's prompt.
  wallet: "The signing prompt was closed. Nothing was signed.",
  signature: "A signature is missing or does not fit. Nothing was sent.",
  funds: "This account does not hold enough XLM. Nothing moved.",
  fee: "The small account that pays network fees is empty, and the Testnet faucet did not fill it. Your company's money did not move. Try again.",
  other: "This could not be sent. Nothing moved.",
} as const;
const silent = {
  busy: "Stellar is too busy to answer.",
  down: "Stellar did not answer.",
  timeout: "Stellar took too long to answer.",
} as const;

/**
 * What to say for an answer that is not a plain yes. Only a refusal the contract returned says so.
 * notBefore: for a refund or a withdrawal, the ledger time the money can first come back. The contract answers Early
 * to those too, and there the wait is not a few seconds. now: the ledger's time, so that another day is named.
 */
export function answerWords(answer: Answer<unknown>, notBefore?: number, now = 0): string {
  if (answer.kind === "ok") return "";
  if (answer.kind === "failed") return failed[answer.why];
  if (answer.kind === "silent")
    return `${silent[answer.why]} That is not a refusal. ${
      answer.hash
        ? "It was sent and may have landed. Steed reads the ledger before anything is sent again."
        : "Nothing moved. Send it again."
    }`;
  const name = WAYBILL_ERRORS[answer.code];
  if (answer.code !== 306) return `The contract refused. It answered ${name}, code ${answer.code}.`;
  return notBefore === undefined
    ? "The contract answered Early. A few more seconds."
    : `The contract answered Early. This money cannot come back before ${clock(notBefore, now)}.`;
}

/** What a carrier is told whose browser holds another key than the one its trip was locked with. It cannot sign the pickup. */
export const wrongLogger = (shipper: string) =>
  `This trip was locked with another logger key, so you could not earn the bonus. Ask ${shipper} for the logger link.`;
/** What a carrier is told whose browser holds no key for its trip's logger. It may sign the pickup all the same. */
export const noLogger = (bonus: string, shipper: string) =>
  `This browser has no key for this trip's logger. Without it you cannot earn the ${xlm(BigInt(bonus))} XLM. Ask ${shipper} for the logger link.`;

/** A transaction on a public explorer that has nothing to do with Steed. */
export const EXPLORER = "https://stellar.expert/explorer/testnet/tx/";
