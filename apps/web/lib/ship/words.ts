// Words every shipment screen shares, so a state reads the same on the rail, the board and the public page.
import type { Trip } from "@steed/sdk/shipment-wire";
import { type Answer, WAYBILL_ERRORS } from "@steed/sdk/waybill-types";

/** On every page's foot and in the company's menu. */
export const TEST_MONEY =
  "Test money. It has no value and stays in this company. Stellar can reset the test network, and then old shipments are gone.";

/** The contract's three endings, as the screens say them. The contract gives one answer: it cannot say which of the two failed a trip. */
export const STATE_WORDS = {
  cold: "Proven sealed and cold",
  warm: "Proven opened or out of range",
  noProof: "No proof filed",
} as const;

/** Beside the temperature, on the carrier's own screen only. */
export const sealWords = (opened: boolean) => (opened ? "Seal opened" : "Seal closed");

export type Tone = "outline" | "lime" | "orange" | "grey";

/** A ledger time as the screens print it: hours and minutes, UTC. */
export const clock = (time: number) => new Date(time * 1000).toISOString().slice(11, 16);
/** Stroops as XLM, with no float in between: 2350000000 reads 235, and 700000001 reads 70.0000001. */
export function xlm(stroops: bigint): string {
  const part = (stroops % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return `${stroops / 10_000_000n}${part && `.${part}`}`;
}
const tries = ["", "second", "third", "fourth", "fifth"];
const short = (address: string) => `${address.slice(0, 4)}…${address.slice(-4)}`;

function line(trip: Trip, now: number): [string, Tone] {
  const { terms, status, pickedAt, deliveredAt } = trip;
  if (status === "planned") return ["Planned. Not locked.", "outline"];
  if (status === "waiting") return ["Locking. Waiting for the ledger.", "outline"];
  if (status === "open")
    return now < terms.pickupBy
      ? [`Locked. Pick up by ${clock(terms.pickupBy)}.`, "lime"]
      : ["Expired. Refund waiting.", "orange"];
  if (status === "moving") {
    const carrier = trip.carrier ? (trip.carrier.name ?? short(trip.carrier.address)) : "the carrier";
    return now < terms.deliverBy
      ? [`With ${carrier} since ${clock(pickedAt ?? 0)}. Due by ${clock(terms.deliverBy)}.`, "lime"]
      : ["Not delivered. Refund waiting.", "orange"];
  }
  if (status === "delivered") {
    const due = (deliveredAt ?? 0) + terms.proveSecs;
    return now < due
      ? [`Signed for at ${clock(deliveredAt ?? 0)}. Proof due by ${clock(due)}.`, "lime"]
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
 * to those too, and there the wait is not a few seconds.
 */
export function answerWords(answer: Answer<unknown>, notBefore?: number): string {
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
    : `The contract answered Early. This money cannot come back before ${clock(notBefore)}.`;
}
