"use client";
import { type Deployment, shorten, xlm } from "@steed/schema";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronRight,
  ExternalLink,
  RefreshCcw,
  ShieldCheck,
} from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import type { BudgetStory } from "../lib/budget-story";
import { archiveOnly } from "../lib/mode";
import { CopyValue, Spinner, Transaction, useInteractive } from "./parts";
import "./budgets.css";

const balances = {
  balance: "In budget",
  escrow: "In escrow",
  paid: "Stipends paid",
  fees: "Fees paid",
  withdrawn: "Withdrawn",
};
const names = Object.keys(balances) as (keyof typeof balances)[];
const explorer = "https://stellar.expert/explorer/testnet/contract/";

function CheckBudget({ pin, story }: { pin: Deployment; story: BudgetStory }) {
  const ready = useInteractive();
  const [answer, set] = useState<{
    phase: "checking" | "changed" | "ok" | "unavailable";
    ledger?: number;
  }>();
  const { budget, final } = story.example;
  const pending = answer?.phase === "checking";
  async function compare() {
    if (pending) return;
    set({ phase: "checking" });
    try {
      const { dispatchBudget } = await import("@steed/sdk/dispatch");
      const live = await dispatchBudget(pin, budget).read();
      const { ledger: _, ledgerTime: __, ...recorded } = final;
      const { ledger, ledgerTime: ___, ...current } = live;
      const same = Object.entries(recorded).every(
        ([key, value]) => JSON.stringify(current[key as keyof typeof current]) === JSON.stringify(value),
      );
      set({ phase: same && ledger >= final.ledger ? "ok" : "changed", ledger });
    } catch {
      set({ phase: "unavailable" });
    }
  }
  return (
    <div className="budget-check">
      <button type="button" className="btn ghost" disabled={!ready || pending} onClick={compare}>
        {pending ? <Spinner /> : <RefreshCcw size={16} aria-hidden />}
        {pending ? "Reading Stellar…" : "Check current state"}
      </button>
      <p role="status">
        {!answer
          ? "Read the budget and code directly from Stellar Testnet."
          : answer.phase === "checking"
            ? "Checking the published contract and its final state…"
            : answer.phase === "ok"
              ? "The saved final state matches ledger " + answer.ledger + "."
              : answer.phase === "changed"
                ? "The budget has changed since this example. Check ledger " + answer.ledger + "."
                : "Couldn’t confirm the current state. The saved run remains available."}
      </p>
    </div>
  );
}
export function DispatchTimeline({ pin, story }: { pin: Deployment; story: BudgetStory }) {
  const ready = useInteractive();
  const [index, select] = useState(7);
  const { example, frames } = story;
  const f = frames[index]!;
  const closed = index >= 8;
  return (
    <div className="budget-page">
      <header className="budget-intro">
        <div>
          <h1>Dispatch budgets</h1>
          <p>
            Give a dispatcher a list of approved jobs and a spending cap. A refund restores the balance
            without renewing permission to spend.
          </p>
        </div>
        <Link
          className="btn primary"
          href={
            archiveOnly
              ? "https://github.com/dadadave80/steed/tree/main/examples/dispatch-budget"
              : "/budgets/manage"
          }
        >
          {archiveOnly ? "Try the SDK" : "Manage my budget"}
          <ArrowRight size={18} aria-hidden />
        </Link>
      </header>
      <div className="budget-console">
        <section aria-label="Recorded Testnet actions" className="budget-events">
          <h2 className="budget-eyebrow">Saved Testnet run</h2>
          <select
            aria-label="Testnet transaction"
            className="budget-select"
            disabled={!ready}
            value={index}
            onChange={(e) => select(Number(e.target.value))}
          >
            {frames.map((step, i) => (
              <option key={step.hash} value={i}>
                {String(i + 1).padStart(2, "0")} · {step.label}
                {step.stroops === "0" ? "" : " · " + xlm(step.stroops) + " XLM"}
              </option>
            ))}
          </select>
          <div className="budget-steps">
            {frames.map((item, i) => (
              <button
                type="button"
                disabled={!ready}
                aria-current={i === index ? "step" : undefined}
                key={item.hash}
                onClick={() => select(i)}
              >
                <span>{String(i + 1).padStart(2, "0")}</span>
                <strong>{item.label}</strong>
                {item.stroops !== "0" ? <span>{xlm(item.stroops)} XLM</span> : null}
                <ChevronRight aria-hidden size={15} />
              </button>
            ))}
          </div>
        </section>
        <section className="budget-position" aria-label="Balances after this transaction">
          <div className="budget-step">
            <span>
              Step {index + 1} of {frames.length}
            </span>
            <div>
              <button
                type="button"
                className="icon-btn"
                aria-label="Previous transaction"
                onClick={() => select(index - 1)}
                disabled={!ready || index === 0}
              >
                <ArrowLeft size={19} />
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label="Next transaction"
                onClick={() => select(index + 1)}
                disabled={!ready || index === frames.length - 1}
              >
                <ArrowRight size={19} />
              </button>
            </div>
          </div>
          <div aria-live="polite" aria-atomic="true">
            <h2>{f.label}</h2>
            <p className="budget-narrative">{f.note}</p>
            <div className="budget-measures">
              <div>
                <p>Budget balance</p>
                <strong>
                  {xlm(f.funds.balance)} <span>XLM</span>
                </strong>
              </div>
              <div>
                <p>{closed ? "Grant cancelled" : "Authorized to spend"}</p>
                <strong>
                  {xlm(f.available)} <span>XLM</span>
                </strong>
              </div>
            </div>
            <div className="fund-bands" aria-hidden>
              {f.total !== "0" &&
                names.map((k) => (
                  <span key={k} data-kind={k} style={{ flexGrow: Number(f.funds[k]) }} />
                ))}
            </div>
            <dl className="fund-labels">
              {names
                .filter((k) => f.funds[k] !== "0")
                .map((k) => (
                  <div key={k}>
                    <dt>
                      <i data-kind={k} />
                      {balances[k]}
                    </dt>
                    <dd>{xlm(f.funds[k])} XLM</dd>
                  </div>
                ))}
            </dl>
            <p className="budget-math">
              {closed
                ? "The owner ended the grant. No new launches are allowed."
                : f.cap === "0"
                  ? "Only the owner can grant spending authority."
                  : xlm(f.cap) +
                    " XLM cap − " +
                    xlm(f.committed) +
                    " XLM committed = " +
                    xlm(f.available) +
                    " XLM remaining."}
            </p>
            {index === 7 && (
              <p className="budget-denied">
                <ShieldCheck size={20} aria-hidden />A 100 XLM flight exceeded the remaining 56 XLM. The
                contract refused it in simulation.
              </p>
            )}
          </div>
          <div className="budget-trace">
            <code>{f.method}</code>
            <Transaction hash={f.hash} label={"Ledger " + f.ledger} />
          </div>
        </section>
      </div>
      <section className="budget-proof">
        <div>
          <h2>What the contract blocked</h2>
          <p>
            These four checks ran as unsigned simulations. None submitted a transaction or moved funds.
          </p>
          <dl>
            {example.controls.map((control) => (
              <div key={control.name}>
                <dt>
                  <Check size={16} aria-hidden />
                  {control.name}
                </dt>
                <dd>Code {control.code}</dd>
              </div>
            ))}
          </dl>
        </div>
        <div>
          <h2>Check the record</h2>
          <p>
            The ten transactions are public. Checking the current state reads the latest ledger. The SDK
            also checks each historical transfer.
          </p>
          <dl>
            <div>
              <dt>Budget</dt>
              <dd>
                <a href={explorer + example.budget.address} target="_blank" rel="noreferrer">
                  {shorten(example.budget.address, 7)} <ArrowUpRight size={16} aria-hidden />
                </a>
              </dd>
            </div>
            <div>
              <dt>Contract code</dt>
              <dd>
                <CopyValue label="budget Wasm hash" value={example.budget.wasmHash} />
              </dd>
            </div>
            <div>
              <dt>Settlement</dt>
              <dd>
                <a href={explorer + example.core} target="_blank" rel="noreferrer">
                  {shorten(example.core, 7)} <ArrowUpRight size={16} aria-hidden />
                </a>
              </dd>
            </div>
          </dl>
          <CheckBudget story={story} pin={pin} />
        </div>
      </section>
      <div className="budget-more">
        <a
          href="https://github.com/dadadave80/steed/tree/main/examples/dispatch-budget"
          target="_blank"
          rel="noreferrer"
        >
          SDK walkthrough <ExternalLink size={15} aria-hidden />
        </a>
        <a
          href="https://github.com/dadadave80/steed/blob/main/examples/dispatch-budget/report.json"
          target="_blank"
          rel="noreferrer"
        >
          Public report <ExternalLink size={15} aria-hidden />
        </a>
        <Link href="/recover">
          Check an expired agreement <ArrowRight size={16} aria-hidden />
        </Link>
      </div>
    </div>
  );
}
