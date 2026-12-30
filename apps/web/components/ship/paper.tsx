"use client";

import type { Chain } from "@steed/sdk/waybill-types";
import { ArrowRight, Check, Minus, X } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useState } from "react";
import { RELEASE } from "../../lib/ship/release";
import "./paper.css";

// What the two paper pages share: the receipt of one trip and the shipment page. Both read Stellar themselves.

export type Mark = "Holds" | "Does not hold" | "Cannot check now" | "Cannot be checked" | "";
export type Claim = { claim: string; verdict: Mark; why: ReactNode };
export type Reader = Pick<Chain, "time" | "read" | "opened">;

/** The reader's own way to Stellar. No Steed server is behind it. A fake build reads the fake ledger. */
export async function ledger(): Promise<Reader> {
  if (process.env.NEXT_PUBLIC_STEED_SHIP_FAKE === "1")
    return (await (await import("../../lib/ship/fake")).pageWorld()).chain;
  const [{ waybillChain }, { RPC_URL }] = await Promise.all([
    import("@steed/sdk/waybill"),
    import("./receipt-link"),
  ]);
  return waybillChain(RPC_URL);
}

/** The answer, or null when none came in time. No answer is not an answer. */
export function within<T>(work: Promise<T>, seconds: number): Promise<T | null> {
  return new Promise((done) => {
    const timer = setTimeout(() => done(null), seconds * 1000);
    work.then(done, () => done(null)).finally(() => clearTimeout(timer));
  });
}

const tone = (verdict: Mark) =>
  verdict === "Holds" ? "yes" : verdict === "Does not hold" ? "no" : verdict === "" ? "wait" : "none";
const marks = { yes: Check, no: X, none: Minus, wait: Minus };

export function Claims({ rows }: { rows: Claim[] }) {
  return (
    <dl className="doc-claims">
      {rows.map(({ claim, verdict, why }) => {
        const Icon = marks[tone(verdict)];
        return (
          <div key={claim} className={`is-${tone(verdict)}`}>
            <Icon aria-hidden="true" />
            <dt>{claim}</dt>
            <dd className="doc-verdict">{verdict}</dd>
            <dd className="doc-why">{why}</dd>
          </div>
        );
      })}
    </dl>
  );
}

/** Copies the whole address, with the part after the "#". Nothing is sent anywhere. */
export function CopyLink() {
  const [label, say] = useState("Copy link");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      say("Link copied");
    } catch {
      say("Copy it from the address bar");
    }
  };
  return (
    <>
      <button type="button" className="doc-button" onClick={copy}>
        {label}
      </button>
      <span className="sr-only" role="status">
        {label === "Copy link" ? "" : label}
      </span>
    </>
  );
}
export function TryAgain({ onPress }: { onPress(): void }) {
  return (
    <button type="button" className="doc-button" onClick={onPress}>
      Try again
    </button>
  );
}

/** The same limits under every shared page and receipt. It says nothing of who the companies are: some are real. */
export function PaperEnd() {
  return (
    <footer className="doc-end">
      <p>
        Test money. Simulated trips, seals and loggers. The contract is not audited. Its proving key came
        from a test setup with one contributor.
      </p>
      <Link href="/" className="doc-go">
        {RELEASE === "trip" ? "Move a box" : "Ship your own order"}
        <ArrowRight aria-hidden="true" />
      </Link>
    </footer>
  );
}

const numbers = ["no", "one", "two", "three", "four", "five", "six"];
export const count = (n: number) => numbers[n] ?? String(n);
export const upper = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

const day = (time: number) =>
  new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(time * 1000);
export const onDay = day;
export const sameDay = (a: number, b: number) => day(a) === day(b);
