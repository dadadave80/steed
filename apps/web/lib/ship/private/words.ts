// Every new sentence about private orders stands here once. A screen places them and writes none of its own. Each one
// is a promise or a warning and has to stay exactly true, so change the code first and the sentence with it.
import type { Outcome } from "@steed/sdk/private-wire";
import { ON } from "./on";
import type { Choice, StopFault } from "./stop";

type Two = readonly [string, string];

// Writing an order.
export const WHO_READS =
  "Addresses, amounts and times are public on Stellar. The goods, names, places and your note are locked in this browser before they are sent. Steed's server cannot read them.";
export const FINGERPRINT =
  "A fingerprint of the order goes into every waybill, so nobody can swap the order later.";
export const NOTE_READERS = "You and anyone with the full link can read it.";
/** A guard that no honest build reaches: a new order came back without a private order's id. */
export const NOT_PRIVATE =
  "Steed did not save this as a private order, so its server has what you typed. This page asked it to delete that. Nothing is locked.";
export const KEPT_HERE =
  "This order's text is kept in this browser. Clear the browser and it is gone. Safari can do that by itself when you stay away for 7 days. After the first lock, keep the full link: it opens the order on any device.";

// Accepting an invitation. key: how the company signs. had: it made its address at another stop of this order.
export const madeWords = (key: "passkey" | "browser", had = false) => {
  const makes = `${key === "passkey" ? "Your passkey" : "This browser"} makes a new one for it.`;
  return `Your usual address will not appear on Stellar for this order. ${had ? "This stop uses the address that you made for it already." : makes} The shipper, the companies next to you, anyone with the full link and Steed's server can see that it is yours.`;
};
export const oneKey = (key: "passkey" | "browser") =>
  key === "passkey"
    ? "One approval. It moves no money. Only the passkey that accepts here can sign for this stop."
    : "Only this browser can sign for this stop.";
export const WITH_USUAL = "Accept with my usual address";
export const USUAL_PUBLIC = "Your usual address is then public on Stellar.";
/** Why only the usual address is left, or why this company cannot take the place. */
export const whyUsual: Record<Exclude<Choice, "made" | "plain">, string> = {
  wallet:
    "A wallet cannot make an address for one order yet. If you accept, your usual address will be public on Stellar.",
  shipper: "You are the shipper too, so this stop uses your usual address. It is public on Stellar.",
  carrier:
    "Your company also carries a trip of this order, so this stop uses your usual address. It is public on Stellar.",
  barred:
    "Your company is already a stop of this order, with an address made for it. To carry a trip too, ask the shipper to take you off that stop. Accept the trip first, then the stop.",
};
/** A stop with nothing to choose. */
export const STOP_PUBLIC =
  "Your address and the times of your handovers and deliveries will be public on Stellar.";
export const CARRIER_PUBLIC =
  "Your address, your pay and the times of your trip will be public on Stellar.";
export const KEEP_LINK =
  "Keep your invitation link. It opens this order again on another device, or after this browser is cleared.";
export const ACCEPTED: Two = [
  "This invitation was accepted.",
  "Sign in as the company that accepted it, and this order opens here.",
];
/** The button under KEEP_LINK. */
export const COPY_LINK = "Copy the link";
/** The way back into an order that was accepted before, and what the page says while it goes there. */
export const openAs = (name: string) => `Open it as ${name}`;
export const OPENING = "Opening the order.";
/** Where no invitation is open. */
export const OPEN_AGAIN =
  "Open the link you were sent again. It works until somebody accepts it. After that, the link of a private order works only for the company that accepted.";
export const acceptFault: Record<StopFault["kind"], Two> = {
  unable: [
    "This device cannot make an address for one order with your passkey.",
    "Nothing was sent. You can accept with your usual address. It will be public on Stellar.",
  ],
  away: [
    "This passkey is not on this device.",
    "Nothing was sent. Open the invitation on the device that has it, or accept with your usual address.",
  ],
  other: [
    "This device cannot open the address that your company has in this order already.",
    "Nothing was sent. Open the invitation on the device you accepted on.",
  ],
  closed: ["The approval was closed.", "Nothing was sent."],
};
/** The same, when a press needs the address that was made. */
export const pressFault: Record<StopFault["kind"], Two> = {
  unable: [
    "This device cannot open the address of this order.",
    "Nothing was signed. Open this page on the device you accepted on.",
  ],
  away: [
    "This passkey is not on this device.",
    "Nothing was signed. Open this page on the device you accepted on.",
  ],
  other: [
    "This device gave another answer than the one that accepted this order.",
    "Nothing was signed. Open this page on the device you accepted on.",
  ],
  closed: ["The approval was closed.", "Nothing was signed."],
};

// The shipper's plan.
export const ONE_LINK =
  "Each link opens one place. Whoever has it can join there and read that part of the order. Send it to one company. If nobody accepts, it ends after 72 hours.";
/** Beside a place that was accepted. */
export const LINK_AGAIN = {
  press: "Copy the link again",
  what: (name: string) => `It opens the order again for ${name}, on any device, and for nobody else.`,
} as const;
export const REMOVED_KEEPS = "A company that you remove keeps what it has already read.";
export const BAD_REPLY =
  "Somebody accepted with an answer that does not check. Remove them and invite again.";
export const signsHere = (address: string) => `Signs this order with ${address}, made for it.`;
/** Beside such a company until Stellar has said whose the address is. FULL.bad, again and silent say the rest. */
export const NOT_CHECKED = "The company behind this address was not checked yet.";

// Before a lock (the shipper) and before a pickup (the carrier).
export const beforeLock = {
  bad: (name: string): Two => [
    `The address of ${name} does not check.`,
    "Remove it from the plan and invite it again. Nothing was signed.",
  ],
  again: (name: string): Two => [
    `${name} accepted with a passkey that no longer opens its company.`,
    'Ask it to open this order and press "Sign for the address again". Nothing was signed.',
  ],
  silent: (name: string): Two => [
    `Stellar did not answer, so the address of ${name} is not checked yet.`,
    "Try again. Nothing was signed.",
  ],
  money: (name: string): Two => [
    `The address of ${name} has no test money yet.`,
    "Try again in a minute. Nothing was signed.",
  ],
} as const;
export const beforePickup = {
  checking: (name: string): Two => [
    `The company behind the address of ${name} is being checked.`,
    "Do not take the box yet.",
  ],
  ok: (company: string, name: string | null) =>
    name
      ? `The company ${company}, which calls itself ${name}, signed for this address. Steed does not check names.`
      : `The company ${company} signed for this address.`,
  bad: (name: string): Two => [
    `The address of ${name} could not be checked.`,
    "Do not take the box yet. Nothing was signed.",
  ],
  again: (name: string): Two => [
    `${name} accepted with a passkey that no longer opens its company.`,
    'Ask it to open this order and press "Sign for the address again". Do not take the box yet. Nothing was signed.',
  ],
  silent: beforeLock.silent,
  money: beforeLock.money,
} as const;
/** Under an answer that Stellar did not give. */
export const CHECK_AGAIN = "Check again";
/** Where a made address signs for the box and for the count, and a device opens it. */
export const ONE_APPROVAL = "One approval on your device, for two signatures.";
/** Under the note of a count or a report. */
export const COUNT_READERS =
  "Short. The shipper, the companies on this trip and anyone with the full link can read it.";
/** After a report was saved. */
export const REPORT_READERS =
  "The companies on this trip can see it too. So can anyone with the full link. You cannot take it back.";
/**
 * A carrier whose browser has another key than its trip's logger, or none. A private order has no logger link: the key
 * stands in that carrier's own page. bonus is in XLM, as the page writes it.
 */
export const LOGGER = {
  wrong: (shipper: string) =>
    `This trip was locked with another logger key, so you could not earn the bonus. Do not take the box. Ask ${shipper} about it.`,
  none: (bonus: string, shipper: string) =>
    `This browser has no key for this trip's logger. Without it you cannot earn the ${bonus} XLM. Open your invitation link again. If that does not help, ask ${shipper} to open this order once.`,
} as const;
export const KEEP_BOX = "Keep the box until this page says Picked up.";
export const readyWords = (name: string) => `${name} is ready. Confirm first, then take the box.`;
export const AGAIN = {
  press: "Sign for the address again",
  why: "The passkey that accepted no longer opens your company, so nobody can check that this order's address is yours. Sign once for each of your stops with the passkey you use now. It moves no money.",
} as const;

// Sharing.
export const SHARE = {
  full: {
    label: "Full link",
    press: "Copy the full link",
    way: "Copy the full link",
    what: "Everything: goods, names, places, your note, prices, carriers, reports, and the usual address of each stop's company. It cannot be changed or called back. Send it only to people who may see all of it.",
    /** Beside the button, where there is no room for all of that. */
    short: "Whoever has it sees everything, prices too. It cannot be called back.",
  },
  result: {
    label: "Result link",
    press: "Copy the result link",
    way: "Copy the result link for your customer",
    what: "Only your company's name, the goods, where they went, and whether every trip was proven sealed and cold. This link shows no prices or carriers. They are public on Stellar, and someone who works out which trips are yours can read them there. The reader has to trust you and Steed.",
    short:
      "It shows your company's name, the goods, where they went and whether every trip was proven. The prices stay public on Stellar.",
  },
  both: "The app you send a link with, and a browser that syncs its history, can keep the whole link.",
} as const;

// The page behind a full link. Everything else on it stays as it is for the older links.
export const FULL = {
  names:
    "The shipper wrote the names and places of the stops. Their fingerprint is in every waybill. What a company calls itself is its own word.",
  source:
    "The goods, the stops and the places come from the shipper's order, and its fingerprint is in every waybill. What a company calls itself is its own word. Reports come through Steed's server and are marked.",
  /** After the name of the last stop, where the older page says "The name is Steed's word." */
  wroteName: "The shipper wrote that name.",
  /** The tag beside the order, where the older page says "Steed's copy". */
  tag: "Fits the waybills",
  /** Beside a stop whose address was made for this order. ok is beforePickup.ok. */
  bad: "The address of this stop could not be tied to a company.",
  again: "The passkey that signed for this address no longer opens its company.",
  silent: "Stellar did not answer, so this address is not checked yet.",
  shipperStop: "The shipper is also a stop here, and signs for the box itself.",
  carrierStop: "A carrier is also a stop here.",
} as const;

// The page behind a result link.
export const RESULT = {
  head: {
    proven: "Every trip was proven sealed and cold.",
    "not-proven": "Not every trip was proven sealed and cold.",
    "not-arrived": "Nobody signed for the goods at the last stop.",
    open: "This order is not over yet.",
  } satisfies Record<Outcome, string>,
  careful: "Check the goods before anyone uses them.",
  counts:
    "This page does not show what the stops counted or whether they reported a problem. For that, ask for the full link.",
  prices:
    "This page shows no prices or carriers. They are public on Stellar, and someone who works out which trips belong to this order can read them there.",
  source:
    "The shipper wrote the goods and the names and told Steed which trips belong to this order. Steed read those trips on Stellar. This page cannot check them by itself.",
  loggers:
    "Simulated logger. The seal and the temperatures are simulated in this demo. A proof covers the record, not the box.",
  ordered: (goods: string) => `Ordered: ${goods}.`,
  to: (stop: string) => `To ${stop}`,
  from: (shipper: string) => `From ${shipper}`,
  /** Why there is nothing to show. */
  broken: ["This link cannot be read.", "Ask for it again, and copy all of it."] satisfies Two,
  old: [
    "This browser cannot open the link.",
    "Nothing is wrong with the link. Open it over https in a newer browser.",
  ] satisfies Two,
  none: [
    "Nothing is here under this link.",
    "Steed deletes an order 30 days after its last deadline. If this one is newer, ask for the link again.",
  ] satisfies Two,
  silent: ["Steed is not answering.", "Nothing is wrong with the link. Try again."] satisfies Two,
} as const;

// An order that this browser cannot open.
export const CLOSED = {
  head: "Private order. This device cannot open it.",
  shipper:
    "Open its full link here to read it. This device can still take a trip's money back after its deadline.",
  member: "Open your invitation link here to read it.",
  /** The one button of its row in a carrier's or a stop's list, and of its other pages here. */
  open: "See its trips",
} as const;

/** "Delete the keys", where the browser would not let something go. */
export const NOT_DELETED: Two = [
  "This browser did not delete everything.",
  "Try again, or clear this site's data in the browser's settings.",
];

// A company's own page and its sign-out.
export const STAYS = "Orders you opened stay readable in this browser after you sign out.";
export const KEEP_LINK_FIRST =
  "Keep your invitation link. Without it another device cannot open the trip again.";
/** Before the keys of this browser's own companies are deleted. */
export const FORGETS =
  "This also deletes the text of every order that this browser wrote or opened. Copy the full links you need first.";
export const ALL_PASSKEYS_LOST =
  "If you lose every passkey of this company, Steed cannot open your orders for you. Someone with the full link still can. Keep that link in a safe place.";
export const BACKUP_OPENS =
  "The new passkey opens this company too. It cannot sign for an order that another passkey accepted as a stop. Make it only on a device of your own.";
export { PASSKEY_REMOVED } from "../../private-orders";
export const OLD_NAME = "Steed's server still knows your name from an earlier order.";
export const OLD_ORDER = "This order was written before private orders. Steed's server can read it.";

// Reports that are not shown.
export const badReports = (position: number, count: number) =>
  count === 1
    ? `1 report on trip ${position} does not check, so it is not shown.`
    : `${count} reports on trip ${position} do not check, so they are not shown.`;
export const unreadReports = (position: number, count: number) =>
  `Stellar did not answer, so ${count === 1 ? "1 report" : `${count} reports`} on trip ${position} could not be checked yet.`;
