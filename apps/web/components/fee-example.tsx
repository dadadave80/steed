"use client";
import { type Deployment, type Receipt, xlm } from "@steed/schema";
import { ArrowUpRight, Check, ShieldX } from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { checkFeeCopy, withFee } from "../lib/copied-fee";
import { Spinner, useInteractive } from "./parts";
import "./fee-example.css";

export type FeeExamples = { pin: Deployment; flight: Receipt; payments: Receipt };
type Verdict = Awaited<ReturnType<typeof checkFeeCopy>>;
export function FeeExample({ examples }: { examples: FeeExamples }) {
  const ready = useInteractive();
  const [delivery, choose] = useState(true);
  const original = delivery ? examples.flight : examples.payments;
  const [fee, setFee] = useState(() => Number(xlm(original.fees.funded)));
  const [status, show] = useState<Verdict | "checking" | null>(null);
  const task = useRef<AbortController | null>(null);
  const check = useRef<HTMLButtonElement>(null);
  const verdict = useRef<HTMLDivElement>(null);
  const heading = useId(),
    label = useId(),
    group = useId();
  const total = Number(xlm(original.fees.funded));
  const earned = Number(xlm(original.fees.paid));
  const copy = withFee(original, fee);
  useEffect(() => () => task.current?.abort(), []);
  useEffect(() => {
    if (!status || status === "checking" || !check.current || !verdict.current) return;
    // Keep a late proof from pulling someone back after they have moved on.
    const button = check.current.getBoundingClientRect();
    if (button.bottom <= 0 || button.top >= window.innerHeight) return;
    if (document.activeElement !== document.body && document.activeElement !== check.current) return;
    if (verdict.current.getBoundingClientRect().bottom > window.innerHeight)
      verdict.current.scrollIntoView({ block: "nearest" });
  }, [status]);
  function change(amount: number) {
    task.current?.abort();
    task.current = null;
    show(null);
    setFee(amount);
  }
  function select(flight: boolean) {
    choose(flight);
    change(Number(xlm((flight ? examples.flight : examples.payments).fees.funded)));
  }
  async function verify() {
    if (task.current) return;
    const current = new AbortController();
    task.current = current;
    show("checking");
    try {
      const result = await checkFeeCopy(original, examples.pin, fee, current.signal);
      if (!current.signal.aborted) show(result);
    } catch {
      if (!current.signal.aborted) show("unavailable");
    } finally {
      if (task.current === current) task.current = null;
    }
  }
  const changed = status === "rejected";
  const waiting = status === "checking";
  return (
    <section className="receipt-body fee-example" id="fee-check" aria-labelledby={heading} tabIndex={-1}>
      <div>
        <h2 id={heading}>Can a balanced receipt be wrong?</h2>
        <p>
          Change the fee on a copy of a saved Testnet receipt. The total stays the same. Steed checks the
          original proof and tests the new split against the agreement.
        </p>
        <fieldset className="verify-release">
          <legend>Example</legend>
          <div>
            {[true, false].map((flight) => (
              <label key={String(flight)}>
                <input
                  disabled={!ready}
                  type="radio"
                  name={group}
                  checked={delivery === flight}
                  onChange={() => select(flight)}
                />
                {flight ? "Bay delivery" : "Stipend payments"}
              </label>
            ))}
          </div>
        </fieldset>
        <p>
          {delivery
            ? "The delivery arrived, but the drone left the corridor. Only the base fee was earned."
            : "Four invoice rows refer to three distinct payments. The duplicate earned no fee."}
        </p>
        <Link
          className="inline-link"
          prefetch={false}
          href={delivery ? "/examples/delivery?revision=1" : "/examples/payments?revision=1"}
        >
          View original receipt <ArrowUpRight size={16} />
        </Link>
      </div>
      <div>
        <table aria-label="Fee distribution in XLM">
          <thead>
            <tr>
              <th scope="col">Fee · XLM</th>
              <th scope="col">Paid</th>
              <th scope="col">Held</th>
              <th scope="col">Total</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Original</th>
              <td>{earned}</td>
              <td>{xlm(original.fees.held)}</td>
              <td>{total}</td>
            </tr>
            <tr data-changed={changed}>
              <th scope="row">Your copy</th>
              <td>{fee}</td>
              <td>{xlm(copy.fees.held)}</td>
              <td>{total}</td>
            </tr>
          </tbody>
        </table>
        <div className="fee-adjust">
          <label htmlFor={label}>Fee on your copy</label>
          <output htmlFor={label}>{fee} XLM</output>
        </div>
        <input
          disabled={!ready}
          id={label}
          type="range"
          min={1}
          max={total}
          step={1}
          value={fee}
          aria-valuetext={fee + " XLM"}
          onChange={(e) => change(e.currentTarget.valueAsNumber)}
        />
        <div className="fee-options">
          <button type="button" disabled={!ready || fee === earned} onClick={() => change(earned)}>
            Use original fee
          </button>
          <button type="button" disabled={!ready || fee === total} onClick={() => change(total)}>
            Use full reserve
          </button>
        </div>
        <button
          type="button"
          ref={check}
          className="btn ink"
          disabled={!ready}
          aria-disabled={waiting || undefined}
          onClick={verify}
        >
          {waiting ? (
            <>
              <Spinner />
              Checking the proof…
            </>
          ) : (
            "Check the copy"
          )}
        </button>
        <div ref={verdict} className="fee-outcome" role="status" aria-atomic="true">
          {changed || status === "matched" ? (
            <>
              <strong data-changed={changed}>
                {changed ? <ShieldX aria-hidden size={19} /> : <Check aria-hidden size={19} />}
                {changed ? "Copy rejected" : "Copy matches"}
              </strong>
              <p>
                The original proof is valid.{" "}
                {changed
                  ? `The agreement allows ${earned} XLM. Your copy says ${fee} XLM.`
                  : `Both receipts assign ${earned} XLM to the ${delivery ? "operator" : "provider"}.`}
              </p>
            </>
          ) : status === "unavailable" ? (
            <p className="warn">
              The original proof could not be checked. Reload the page and try again.
            </p>
          ) : status === "inconsistent" ? (
            <p className="alert">
              The checks disagree. Open the original receipt for independent review.
            </p>
          ) : (
            <p className="muted">
              {waiting
                ? "Verifying the saved proof on your device."
                : "This check runs on your device. It makes no payment or ledger request."}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
