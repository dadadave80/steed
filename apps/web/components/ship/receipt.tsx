"use client";

import type { ProofBundle } from "@steed/prover/signals";
import { waybillId } from "@steed/sdk/waybill";
import { WAYBILL_PIN, type Waybill } from "@steed/sdk/waybill-types";
import Link from "next/link";
import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { EXAMPLE_RECEIPT, EXAMPLE_RECEIPTS } from "../../lib/ship/release";
import { fragmentOf } from "../../lib/ship/sent";
import { clock, STATE_WORDS, xlm } from "../../lib/ship/words";
import {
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
import {
  decodeReceiptLink,
  type LinkedProof,
  lookUp,
  proofFits,
  type ReceiptLink,
  type Seen,
} from "./receipt-link";
import { type Place, placeOf } from "./shipment-place";

/** The sample that Home links to in the one-trip release. */
const SAMPLE = EXAMPLE_RECEIPT.slice("/waybill/".length).split("#")[0];
/** Whether there is a proof to check: the link carries one, and as far as this page knows the contract accepted one. */
const checksProof = ({ link, reading }: ReceiptView) =>
  !!link.proof &&
  link.proof !== "damaged" &&
  (reading.kind === "reading" ||
    reading.kind === "down" ||
    (reading.kind === "read" && !!reading.waybill.root));

/** What Stellar said about one id. now is the last closed ledger's time. */
export type Reading =
  /** contract: Stellar answered, and what sits at the contract's address is not what this page knows. */
  | { kind: "reading" | "down" | "contract" | "missing" | "mismatch" | "not-an-id" }
  | { kind: "read"; waybill: Waybill; now: number };
/** checking: at work. unready: this browser could not run the check. */
export type Check = "checking" | "holds" | "fails" | "unready";
export type ReceiptView = {
  id: string;
  reading: Reading;
  link: ReceiptLink;
  proof: Check;
  limit: Check;
  /** null: not looked up yet, or no answer. */
  seen: Seen[] | null;
  place?: Place | null;
};

const isId = (id: string) => /^[a-f0-9]{64}$/.test(id);

/** Asks Stellar for one waybill. Only the contract's own answer says that there is none. */
export async function readReceipt(
  id: string,
  chain: Pick<Reader, "read" | "time">,
  contract: string = WAYBILL_PIN.contract,
): Promise<Reading> {
  if (!isId(id)) return { kind: "not-an-id" };
  const [read, time] = await Promise.all([chain.read([id]), chain.time()]);
  if (read.kind === "failed") return { kind: "contract" };
  if (read.kind !== "ok") return { kind: "down" };
  const waybill = read.value[0];
  if (!waybill) return { kind: "missing" };
  if (waybill.id !== id || waybillId(waybill.terms, contract) !== id) return { kind: "mismatch" };
  // The ledger's time decides whether a deadline has passed. A closed waybill has none left.
  if (time.kind !== "ok" && !waybill.closed_at) return { kind: "down" };
  return { kind: "read", waybill, now: time.kind === "ok" ? time.value.at : waybill.closed_at };
}

type Part = "carrier" | "shipper" | "held";
type Ending =
  | "open"
  | "moving"
  | "delivered"
  | "cold"
  | "warm"
  | "no proof"
  | "no delivery"
  | "no pickup"
  | "withdrawn";
/** Where each of the three amounts is, from the contract's state and times alone. */
function parts({ state, picked_at, delivered_at, closed_at, terms }: Waybill) {
  const where = (paid: boolean): Part => (paid ? "carrier" : closed_at ? "shipper" : "held");
  const ending: Ending =
    state !== "Refunded"
      ? (state.toLowerCase() as Ending)
      : delivered_at
        ? "no proof"
        : picked_at
          ? "no delivery"
          : BigInt(closed_at) < terms.pickup_by
            ? "withdrawn"
            : "no pickup";
  const stubs = [
    { key: "pickup", amount: terms.pickup_fee, at: where(picked_at > 0) },
    { key: "delivery", amount: terms.delivery_fee, at: where(delivered_at > 0) },
    { key: "bonus", amount: terms.bonus, at: where(state === "Cold") },
  ] as const;
  const sum = (at: Part) => stubs.reduce((n, s) => n + (s.at === at ? s.amount : 0n), 0n);
  return { ending, stubs, paid: sum("carrier"), back: sum("shipper"), held: sum("held") };
}
type Parts = ReturnType<typeof parts>;

function deadlines(w: Waybill, now: number) {
  const say = (t: number) =>
    sameDay(t, w.closed_at || now) ? `${clock(t)} UTC` : `${clock(t)} UTC on ${onDay(t)}`;
  const [pickup, delivery, proof] = [
    Number(w.terms.pickup_by),
    Number(w.terms.deliver_by),
    w.delivered_at + w.terms.prove_secs,
  ];
  return {
    pickup: say(pickup),
    delivery: say(delivery),
    proof: say(proof),
    passed: !w.closed_at && now >= (w.delivered_at ? proof : w.picked_at ? delivery : pickup),
  };
}

function headline({ ending, paid, back, held }: Parts): string[] {
  const all = xlm(paid + back + held);
  if (ending === "cold") return [`All ${all} XLM went`, "to the carrier."];
  if (!paid && back) return [`All ${all} XLM went`, "back to the shipper."];
  if (!paid) return [`${all} XLM is locked.`, "Nothing is paid yet."];
  return [
    `${xlm(paid)} XLM to the carrier.`,
    held ? `${xlm(held)} is still locked.` : `${xlm(back)} back to the shipper.`,
  ];
}
function story(w: Waybill, p: Parts, now: number): string {
  const [paid, back, held] = [xlm(p.paid), xlm(p.back), xlm(p.held)];
  const by = deadlines(w, now);
  const locked = `A shipper locked ${xlm(p.paid + p.back + p.held)} XLM to pay a carrier.`;
  const signed = `${locked} The receiver signed, so ${paid} was paid.`;
  const picked = `${locked} The pickup was signed, so ${paid} was paid.`;
  const lines: Record<Ending, string> = {
    open: by.passed
      ? `${locked} Nobody signed the pickup by ${by.pickup}, so all of it can go back.`
      : `${locked} The pickup has to be signed by ${by.pickup}.`,
    moving: by.passed
      ? `${picked} The receiver did not sign by ${by.delivery}, so the other ${held} can go back.`
      : `${picked} The receiver has until ${by.delivery} to sign.`,
    delivered: by.passed
      ? `${signed} No proof was accepted by ${by.proof}, so the other ${held} can go back.`
      : `${signed} The other ${held} waits for a proof until ${by.proof}.`,
    cold: `${locked} The receiver signed, so ${xlm(w.terms.pickup_fee + w.terms.delivery_fee)} was paid. The box stayed sealed and all 16 readings were inside 2 to 8 °C, so the bonus of ${xlm(w.terms.bonus)} was paid too.`,
    warm: `${signed} The box was opened, or was outside 2 to 8 °C, so the other ${back} went back. The contract cannot say which.`,
    "no proof": `${signed} No proof was accepted by ${by.proof}, so the other ${back} went back.`,
    "no delivery": `${picked} The receiver did not sign by ${by.delivery}, so the other ${back} went back.`,
    "no pickup": `${locked} This waybill closed before pickup. Nobody signed by ${by.pickup}, so all of it went back.`,
    withdrawn: `${locked} This waybill closed before pickup. The shipper withdrew, so all of it went back.`,
  };
  const { sponsor, giver, receiver } = w.terms;
  const roles = [
    "shipper",
    ...(giver === sponsor ? ["giver"] : []),
    ...(receiver === sponsor ? ["receiver"] : []),
  ];
  const same =
    roles.length === 3
      ? " One account is shipper, giver and receiver here."
      : roles.length === 2
        ? ` One account is both shipper and ${roles[1]} here.`
        : "";
  return lines[p.ending] + same;
}

function stubWords(key: "pickup" | "delivery" | "bonus", at: Part, ending: Ending, passed: boolean) {
  if (at === "held" && passed) return "Still locked. It can go back.";
  if (at === "held")
    return {
      pickup: "Still locked, until both sign",
      delivery: "Still locked, until the receiver signs",
      bonus: "Still locked. A proof decides where it goes.",
    }[key];
  if (at === "carrier")
    return {
      pickup: "to the carrier",
      delivery: "to the carrier, when the receiver signed",
      bonus: `to the carrier. ${STATE_WORDS.cold}.`,
    }[key];
  if (key !== "bonus") return "back to the shipper";
  if (ending === "warm") return `back to the shipper. ${STATE_WORDS.warm}.`;
  return ending === "no proof" ? "back to the shipper. No proof was accepted." : "back to the shipper";
}

/** The five claims. "Does not hold" can only mean that the claim is wrong. */
export function receiptClaims({ id, reading, link, proof, limit }: ReceiptView) {
  const short = id.slice(0, 4).toUpperCase();
  const rows: [string, Mark, string][] = [
    ["This waybill is on Stellar", "", "Waiting for Stellar."],
    ["The money adds up", "", "Waiting for Stellar."],
    ["The proof fits this waybill", "", "Waiting for Stellar."],
    ["The limit was 2 to 8 °C", "", "Waiting for Stellar."],
    [
      "The logger told the truth",
      "Cannot be checked",
      "A proof covers the record, not the box. Fool the sensor, or cut into the box without opening the seal, and the proof still passes.",
    ],
  ];
  const set = (n: number, verdict: Mark, why: string) => {
    rows[n] = [rows[n]![0], verdict, why];
  };
  if (reading.kind === "missing" || reading.kind === "mismatch") {
    set(
      0,
      "Does not hold",
      reading.kind === "missing"
        ? "Stellar answered. The contract has no waybill with this id. It was never opened, or its storage has run out."
        : "The answer that came back does not fit this id, so nothing in it is shown.",
    );
    rows.length = 1;
  } else if (reading.kind === "down" || reading.kind === "contract") {
    set(
      0,
      "Cannot check now",
      reading.kind === "down"
        ? "Stellar did not answer. Try again in a moment."
        : "Stellar answered, but its contract is not the one this page knows. No waybill was read.",
    );
    for (const n of [1, 2, 3]) set(n, "Cannot check now", "This needs the waybill from Stellar first.");
  } else if (reading.kind === "read") {
    const { waybill: w, now } = reading;
    const p = parts(w);
    const by = deadlines(w, now);
    const closed = w.closed_at
      ? `closed on ${onDay(w.closed_at)} at ${clock(w.closed_at)} UTC`
      : "not closed yet";
    set(
      0,
      "Holds",
      `The contract holds waybill ${short}, ${closed}. The id matches the terms the shipper signed.`,
    );
    const sum = [
      p.paid ? `${xlm(p.paid)} to the carrier` : "",
      p.back ? `${xlm(p.back)} back to the shipper` : "",
      p.held ? `${xlm(p.held)} still locked` : "",
    ].filter(Boolean);
    set(
      1,
      "Holds",
      `${sum.join(" + ")} = ${xlm(p.paid + p.back + p.held)} XLM.${p.held ? "" : " The contract holds nothing more for this waybill."}`,
    );
    if (!w.closed_at)
      set(
        2,
        "Cannot check now",
        `No proof has been accepted yet.${p.ending === "delivered" && !by.passed ? ` One can arrive until ${by.proof}.` : ""}`,
      );
    else if (w.state !== "Cold" && w.state !== "Warm")
      set(2, "Cannot be checked", "No proof was accepted, so there is nothing to check.");
    else if (!link.proof)
      set(
        2,
        "Cannot check now",
        "This link carries no proof, so your browser has nothing to check. The contract accepted one when the waybill closed.",
      );
    else if (link.proof === "damaged" || proof === "fails")
      set(
        2,
        "Does not hold",
        "The proof in this link was changed or cut short, so do not pass this link on. It says nothing about the box. What the contract decided is above, and it has not changed.",
      );
    else if (proof === "holds")
      set(
        2,
        "Holds",
        `${
          w.state === "Cold"
            ? "It shows that all 16 readings had the seal closed and were inside 2 to 8 °C."
            : "It shows that the box was opened, or was outside 2 to 8 °C."
        } Your browser checked it just now.`,
      );
    else if (proof === "checking") set(2, "", "Checking the proof in your browser.");
    else set(2, "Cannot check now", "Your browser could not load the proof check. Load the page again.");
    if (limit === "holds")
      set(
        3,
        "Holds",
        "The contract keeps its limit as a code. Your browser worked out the code for 2 to 8 °C and got the same one. The same rule fails any reading with the seal opened.",
      );
    else if (limit === "fails")
      set(
        3,
        "Does not hold",
        "The contract keeps its limit as a code. It is not the code for 2 to 8 °C.",
      );
    else if (limit === "checking") set(3, "", "Working out the code in your browser.");
    else set(3, "Cannot check now", "Your browser could not load this check. Load the page again.");
  }
  return rows.map(([claim, verdict, why]) => ({ claim, verdict, why }));
}

const explorer = "https://stellar.expert/explorer/testnet/tx/";
const seconds = (time: number) => new Date(time * 1000).toISOString().slice(11, 19);

const UNNAMED = "A proof the contract did not accept";
/** real: the binding of the true record, null when nothing has shown it. */
function transactionWords(row: Seen, w: Waybill, real: string | null): string {
  const p = parts(w);
  const amount = (n: bigint) => xlm(n);
  if (row.landed)
    return {
      open: `Shipper locked ${amount(p.paid + p.back + p.held)}`,
      pickup: `Giver and carrier signed, ${amount(w.terms.pickup_fee)} paid`,
      deliver: `Receiver signed, ${amount(w.terms.delivery_fee)} paid`,
      prove: `Real proof accepted, ${amount(w.terms.bonus)} ${w.state === "Cold" ? "paid" : "returned"}`,
      refund: {
        "no proof": `Proof deadline passed, ${amount(p.back)} returned`,
        "no delivery": `Delivery deadline passed, ${amount(p.back)} returned`,
        "no pickup": `Pickup deadline passed, ${amount(p.back)} returned`,
        withdrawn: `Shipper withdrew, ${amount(p.back)} returned`,
      }[p.ending as "no proof"],
    }[row.act];
  // Without the real proof to compare with, the page cannot tell one lie from the other.
  if (!real || !row.claim) return UNNAMED;
  if (row.claim.binding !== real) return "Proof of 16 invented readings";
  // The true proof with the true answer, sent once more. That is no lie.
  if (row.claim.cold === (w.state === "Cold")) return UNNAMED;
  return `Answer changed to “${row.claim.cold ? "sealed and cold" : "opened or out of range"}”`;
}

function Transactions({ reading, link, proof, seen }: ReceiptView) {
  if (reading.kind !== "read")
    return (
      <section>
        <h2>Transactions</h2>
        <p className="doc-note">
          {reading.kind === "reading"
            ? "Waiting for Stellar."
            : "Not read yet. They come from Stellar too."}
        </p>
      </section>
    );
  const { waybill: w, now } = reading;
  // A failed call other than a proof is somebody's mistake and moved nothing.
  const rows = (seen ?? []).filter((row) => row.landed || row.act === "prove");
  if (rows.length) {
    // The binding the contract accepted. The link's own counts only after its proof has checked.
    const accepted = rows.find((row) => row.landed && row.act === "prove")?.claim?.binding;
    const real =
      accepted ??
      (proof === "holds" && link.proof && link.proof !== "damaged" ? link.proof.binding : null);
    const told = rows.map((row) => ({ row, words: transactionWords(row, w, real) }));
    const refused = told.filter(({ row }) => !row.landed);
    const lies = refused.filter(({ words }) => words !== UNNAMED).length;
    return (
      <section>
        <h2>
          <span>
            {upper(count(rows.length))} waybill {rows.length === 1 ? "transaction" : "transactions"}.
          </span>{" "}
          {lies > 0 && <span>{upper(count(lies))} tried to cheat.</span>}
        </h2>
        <p className="doc-sub">Ledger times are in UTC.</p>
        <ol className="doc-list doc-transactions">
          {told.map(({ row, words }) => (
            <li key={row.hash} className={row.landed ? undefined : "is-refused"}>
              <time>{seconds(row.at)}</time>
              <p>
                {!row.landed && <strong>Refused.</strong>} {words}
              </p>
              <a href={explorer + row.hash} target="_blank" rel="noreferrer">
                <span className="sr-only">Ledger </span>
                {row.ledger.toLocaleString("en-US")}
              </a>
            </li>
          ))}
        </ol>
        <p className="doc-note">
          {refused.length > 0 && "The ledger shows that a call failed, not why. "}
          {lies > 0 && "The reason came from the contract’s answer to the browser that sent it. "}
          These are the transactions this link lists. It may leave a refused attempt out.
        </p>
      </section>
    );
  }
  const kept = [
    ["Pickup", w.picked_at],
    ["Delivery", w.delivered_at],
    ["Closed", w.closed_at],
  ] as const;
  const old = now - (w.closed_at || w.delivered_at || w.picked_at || now) > 7 * 86_400;
  return (
    <section>
      <h2>What the contract still holds</h2>
      {kept.some(([, at]) => at) && (
        <>
          <p className="doc-sub">Ledger times are in UTC.</p>
          <ol className="doc-list doc-transactions">
            {kept
              .filter(([, at]) => at)
              .map(([what, at]) => (
                <li key={what}>
                  <time>{seconds(at)}</time>
                  <p>{what}</p>
                </li>
              ))}
          </ol>
        </>
      )}
      <p className="doc-note">
        {!link.hashes.length
          ? "This link lists no transactions. The contract does not store the opening or a refused attempt, so they are not shown."
          : old
            ? "Public servers keep about seven days of transactions. The opening and any refused attempt are older than that, so this page cannot check them now."
            : seen
              ? "Stellar has none of the transactions this link lists for this waybill."
              : "The transactions in this link are not read yet."}
      </p>
    </section>
  );
}

function Covered({ reading, link, seen }: ReceiptView) {
  const w = reading.kind === "read" ? reading.waybill : null;
  let words = "16 readings across the journey.";
  if (w && !w.delivered_at)
    words = w.closed_at
      ? "There is no record. It needs a delivery time, and the receiver never signed."
      : "There is no record yet. It needs a delivery time, and the receiver has not signed.";
  else if (w) {
    const lies = (seen ?? []).filter((row) => !row.landed && row.act === "prove").length;
    const yet = w.closed_at ? "" : " yet";
    words += w.root
      ? " The ledger holds a fingerprint of them and a proof, but no word about the seal and no temperature."
      : lies
        ? ` The contract holds nothing about them${yet}. The refused ${lies > 1 ? "calls" : "call"} left a fingerprint and ${lies > 1 ? `${count(lies)} proofs` : "a proof"} on the ledger, but no word about the seal and no temperature.`
        : ` The contract holds nothing about them${yet}.`;
    if (link.proof || link.hashes.length) words += " This link does not carry them either.";
  }
  return (
    <section>
      <h2>What the ledger never saw</h2>
      {(!w || w.delivered_at > 0) && (
        <div className="doc-covered" role="img" aria-label="Sixteen covered readings.">
          {Array.from({ length: 16 }, (_, n) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: sixteen equal bars that never move
            <i key={n} />
          ))}
        </div>
      )}
      <p className="doc-note">{words}</p>
    </section>
  );
}

function Finder() {
  const field = useRef<HTMLInputElement>(null);
  const [fault, say] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const text = field.current?.value.trim() ?? "";
    const [path = "", fragment] = text.split("#");
    const id = /(?:^|\/waybill\/)([a-f0-9]{64})\/?$/i.exec(path)?.[1]?.toLowerCase();
    if (id) return window.location.assign(`/waybill/${id}${fragment ? `#${fragment}` : ""}`);
    say(
      text
        ? "That is not a waybill link or id. An id is 64 characters, each 0 to 9 or a to f."
        : "Paste a link or an id first.",
    );
    field.current?.focus();
  };
  return (
    <section>
      <h2>Check another one</h2>
      <form className="doc-find" onSubmit={submit} noValidate>
        <label htmlFor="waybill-link">Waybill link or id</label>
        <input
          id="waybill-link"
          ref={field}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={fault ? true : undefined}
          aria-describedby="waybill-fault"
        />
        <button type="submit" className="doc-button">
          Check it
        </button>
        <p id="waybill-fault" role="alert">
          {fault}
        </p>
      </form>
    </section>
  );
}

/** The receipt as it stands. It draws only what it is given, and shows no amount before the contract has answered. */
export function ReceiptPaper({ view, again }: { view: ReceiptView; again?: () => void }) {
  const { id, reading, place } = view;
  const short = id.slice(0, 4).toUpperCase();
  const p = reading.kind === "read" ? parts(reading.waybill) : null;
  const passed = reading.kind === "read" && deadlines(reading.waybill, reading.now).passed;
  const [title, line]: [string[], ReactNode] =
    reading.kind === "read" && p
      ? [headline(p), story(reading.waybill, p, reading.now)]
      : reading.kind === "down"
        ? [
            ["Stellar is not answering.", "Nothing here is confirmed."],
            "That does not make this waybill false. The amounts stay blank until the contract answers.",
          ]
        : reading.kind === "contract"
          ? [
              ["This page cannot read", "the contract now."],
              "Stellar answered, but its contract is not the one this page knows. That does not make this waybill false. Nothing here is confirmed.",
            ]
          : reading.kind === "missing"
            ? [
                ["The contract has", `no waybill ${short}.`],
                "Stellar answered, so this is not a delay. If somebody sent you this link as proof of a payment, do not rely on it.",
              ]
            : reading.kind === "mismatch"
              ? [
                  [`Waybill ${short} does not`, "fit its own id."],
                  "An answer came back, but it is not about this waybill. Do not rely on it.",
                ]
              : reading.kind === "not-an-id"
                ? [
                    ["That is not a waybill", "link or id."],
                    "An id is 64 characters, each 0 to 9 or a to f. Ask the sender for the whole link.",
                  ]
                : [
                    [`Reading waybill ${short}`, "from Stellar."],
                    "The amounts stay blank until the contract answers.",
                  ];
  const nothing = ["missing", "mismatch", "not-an-id"].includes(reading.kind);
  return (
    <div className="on-paper doc" aria-busy={reading.kind === "reading"}>
      <header className="doc-head">
        {place && (
          <p className="doc-place">
            Trip {place.trip} of {place.of} in {place.order}.{" "}
            <Link href={place.href} prefetch={false}>
              See the whole shipment
            </Link>
          </p>
        )}
        <h1 className="doc-title">
          {title.map((part) => (
            <span key={part}>{part} </span>
          ))}
        </h1>
        {!nothing && (
          <div className="doc-act">
            {(reading.kind === "down" || reading.kind === "contract") && again ? (
              <TryAgain onPress={again} />
            ) : (
              <CopyLink />
            )}
          </div>
        )}
        <p className="doc-story">{line}</p>
        {(id === SAMPLE || Object.hasOwn(EXAMPLE_RECEIPTS, id)) && (
          <p className="doc-notice">
            This is Steed’s own sample. We made this waybill on Testnet with made-up companies and a
            simulated logger.
          </p>
        )}
      </header>
      {!nothing && (
        <ol
          className={p ? "doc-torn is-read" : "doc-torn"}
          aria-label={
            p
              ? `Where the ${xlm(p.paid + p.back + p.held)} XLM went`
              : "Where the money went. Not read yet."
          }
        >
          {(p?.stubs ?? (["pickup", "delivery", "bonus"] as const).map((key) => ({ key }))).map(
            (stub) => (
              <li key={stub.key} className={"at" in stub ? `is-${stub.at}` : undefined}>
                {"at" in stub && p ? (
                  <>
                    <p className="doc-amount">
                      <b>{xlm(stub.amount)}</b> XLM
                    </p>
                    <p>{stubWords(stub.key, stub.at, p.ending, passed)}</p>
                    {stub.key === "delivery" && stub.at === "carrier" && (
                      <div className="doc-signed" aria-hidden="true">
                        <svg viewBox="0 0 150 46" aria-hidden="true">
                          <path d="M8 40C12 20 18 4 24 6s-8 22-12 24 14-10 22-8-2 14 6 14 10-14 18-14 0 14 8 13 12-18 20-17-2 18 8 16 18-8 44-14" />
                        </svg>
                        <span>Receiver signed</span>
                      </div>
                    )}
                  </>
                ) : (
                  <p>Not read yet</p>
                )}
              </li>
            ),
          )}
        </ol>
      )}
      {reading.kind !== "not-an-id" && (
        <div className="doc-body">
          <section>
            <h2>Don’t take our word for it.</h2>
            <p className="doc-sub">
              This page reads the contract on Stellar{" "}
              {checksProof(view) ? "and checks the proof in your browser" : "in your browser"}. No Steed
              server is asked.
            </p>
            <Claims rows={receiptClaims(view)} />
          </section>
          <div>
            {nothing ? (
              <Finder />
            ) : (
              <>
                <Covered {...view} />
                <Transactions {...view} />
              </>
            )}
          </div>
        </div>
      )}
      {reading.kind === "not-an-id" && (
        <div className="doc-body">
          <Finder />
        </div>
      )}
      <PaperEnd>
        Stellar Testnet only, so the money is worthless. The contract is unaudited, and its proving key
        came from a test setup with one contributor. On waybills made on this site the trip, the seal and
        the logger are simulated, and one person plays every role.
      </PaperEnd>
    </div>
  );
}

/** Runs the proof system in a worker on this page. Its files come from this site, and their digest is in the build. */
async function verify(bundle: ProofBundle) {
  const { verifyInWorker } = await import("@steed/prover-worker");
  return verifyInWorker(bundle, {
    manifestSha256: process.env.NEXT_PUBLIC_PROOFS_HASH ?? "",
    protectedPreview: document.documentElement.dataset.steedPreview === "1",
    splitLargeAssets: process.env.NEXT_PUBLIC_SPLIT_PROOFS === "1",
  });
}
export async function checkLinkedProof(
  waybill: Waybill,
  proof: LinkedProof,
  run: (bundle: ProofBundle) => Promise<boolean> = verify,
): Promise<Check> {
  try {
    return (await proofFits(waybill, proof, run)) ? "holds" : "fails";
  } catch {
    return "unready";
  }
}
/** Works out the code for 2 to 8 °C from the two numbers. The reader of the chain already compared the contract's own with the pin. */
export async function checkLimit(): Promise<Check> {
  try {
    const { policyRoot } = await import("@steed/mission/waybill");
    return policyRoot() === WAYBILL_PIN.policy ? "holds" : "fails";
  } catch {
    return "unready";
  }
}

/** How this page finds a transaction and checks a proof. A fake build asks its own ledger. */
async function tools() {
  if (process.env.NEXT_PUBLIC_STEED_SHIP_FAKE === "1")
    return (await import("../../lib/ship/fake")).pageReceipt();
  return { find: lookUp, check: checkLinkedProof };
}

export function Receipt({ id }: { id: string }) {
  const start = useCallback(
    (): ReceiptView => ({
      id,
      reading: { kind: isId(id) ? "reading" : "not-an-id" },
      link: { proof: null, hashes: [] },
      proof: "checking",
      limit: "checking",
      seen: null,
    }),
    [id],
  );
  const [view, set] = useState(start);
  const [turn, again] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: turn asks for the same read once more
  useEffect(() => {
    let gone = false;
    let next: ReturnType<typeof setTimeout> | undefined;
    let later: ReturnType<typeof setTimeout> | undefined;
    let link = decodeReceiptLink(window.location.hash);
    const put = (part: Partial<ReceiptView>) => {
      if (!gone) set((was) => ({ ...was, ...part }));
    };
    set({ ...start(), link, place: placeOf(id) });
    /** A link that lost its proof gets it back in the browser that filed it, and so does the address bar. */
    const complete = ({ root }: Waybill) => {
      if (link.proof) return;
      const held = fragmentOf(id, !!root, link.hashes);
      if (!held || `#${held}` === window.location.hash) return;
      link = decodeReceiptLink(held);
      window.history.replaceState(null, "", `#${held}`);
      put({ link });
    };
    const look = async () => {
      const seen = await within(
        tools().then(({ find }) => find(id, link.hashes)),
        10,
      );
      put({ seen });
      if (!seen && !gone) later = setTimeout(() => void look(), 15_000);
    };
    const read = async (kept: Reading | null) => {
      const reading = (await within(
        ledger().then((chain) => readReceipt(id, chain)),
        10,
      )) ?? { kind: "down" as const };
      if (gone) return;
      // A later silence does not take back what the contract has already said.
      const shown = reading.kind === "down" && kept ? kept : reading;
      put({ reading: shown });
      if (shown.kind !== "read") return;
      const { waybill } = shown;
      complete(waybill);
      if (!waybill.closed_at) next = setTimeout(() => void read(shown), 5000);
      const { proof } = link;
      if (waybill.root && proof && proof !== "damaged")
        void tools()
          .then(({ check }) => check(waybill, proof))
          .catch(() => "unready" as const)
          .then((proof) => put({ proof }));
      if (kept) return;
      void checkLimit().then((limit) => put({ limit }));
      if (link.hashes.length) void look();
    };
    if (isId(id)) void read(null);
    const changed = () => again((n) => n + 1);
    window.addEventListener("hashchange", changed);
    return () => {
      gone = true;
      clearTimeout(next);
      clearTimeout(later);
      window.removeEventListener("hashchange", changed);
    };
  }, [id, start, turn]);
  // The router writes the page's own title after a move inside the site, so this waits for the first answer.
  const { kind } = view.reading;
  useEffect(() => {
    if (kind !== "reading") document.title = `Waybill ${id.slice(0, 4).toUpperCase()} · Steed`;
  }, [id, kind]);
  return <ReceiptPaper view={view} again={() => again((n) => n + 1)} />;
}
