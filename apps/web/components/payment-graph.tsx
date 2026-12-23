"use client";
import type { PaymentView } from "@steed/engine/desk";
import { shorten } from "@steed/schema";
import { Check, CornerRightUp, FileWarning, Rows3, Workflow } from "lucide-react";
import { useState } from "react";
import { CopyValue, Transaction } from "./parts";

const names = ["01", "02", "03", "04"];
const lines = ["M0 50H500", "M0 150H500", "M0 250H500", "M0 350H500"];
const exception = "M0 350 C280 350 306 250 500 250";
export function PaymentGraph({ payment, preview }: { payment: PaymentView | null; preview: boolean }) {
  const [view, setView] = useState<"graph" | "list">("graph");
  const [row, setRow] = useState(3);
  const n = preview ? 3 : (payment?.transfers.length ?? 0);
  const billed = preview ? [0, 1, 2, 2] : (payment?.assessment?.billed ?? []);
  const duplicate = billed[3] === 2;
  const selected = billed[row];
  const transfer = selected === undefined ? null : payment?.transfers[selected];
  const repeated = (i: number) => duplicate && i === 3;
  const source = preview ? "Example payments" : "Recorded payments";
  return (
    <section className="payment-graph" aria-label="Compare invoice lines and confirmed payments">
      <div className="graph-toggle">
        <span>
          {preview ? "Example invoice" : billed.length ? "Invoice received" : "Awaiting invoice"}
        </span>
        <fieldset className="switch" aria-label="View invoice as">
          <button type="button" aria-pressed={view === "graph"} onClick={() => setView("graph")}>
            <Workflow size={15} />
            Graph
          </button>
          <button type="button" aria-pressed={view === "list"} onClick={() => setView("list")}>
            <Rows3 size={15} />
            List
          </button>
        </fieldset>
      </div>
      {view === "graph" ? (
        <div className="wires">
          <div className="graph-head">
            <h2>Billed rows</h2>
            <h2>{source}</h2>
          </div>
          <div className="graph-data">
            <div className="bill-col">
              {names.map((name, i) => (
                <button
                  key={name}
                  type="button"
                  disabled={!billed.length}
                  onClick={() => setRow(i)}
                  aria-pressed={row === i}
                  className={
                    (repeated(i) ? "repeat " : "") +
                    (billed[i] === selected && billed.length ? "linked" : "")
                  }
                  aria-label={
                    "Invoice row " +
                    name +
                    (billed.length ? ", payment " + names[billed[i]!] : "") +
                    (repeated(i) ? ", duplicate" : "")
                  }
                >
                  {name}
                </button>
              ))}
            </div>
            <div className="wiring">
              <svg aria-hidden="true" viewBox="0 0 500 400" preserveAspectRatio="none">
                {lines.map((d, i) => (
                  <path
                    vectorEffect="non-scaling-stroke"
                    key={d}
                    d={repeated(i) ? exception : d}
                    className={
                      (repeated(i) ? "repeat " : "") +
                      (billed[i] === selected ? "linked " : "") +
                      (billed.length ? "" : "waiting")
                    }
                  />
                ))}
              </svg>
              {duplicate && (
                <span className="repeat-label">
                  <CornerRightUp size={15} />
                  Duplicate
                </span>
              )}
            </div>
            <div className="transfer-col">
              {names.map((name, i) =>
                i < n ? (
                  <button
                    type="button"
                    key={name}
                    aria-label={"Inspect transfer " + name}
                    className={selected === i ? "linked" : ""}
                    onClick={() => setRow(i)}
                  >
                    <i />
                    <strong>10 XLM</strong>
                    <span>
                      <Check size={16} />
                    </span>
                  </button>
                ) : (
                  <div className="absent" key={name}>
                    <i />
                    <span>{n === 3 ? "Unpaid" : "Pending"}</span>
                  </div>
                ),
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="rows-mode">
          <div>
            <strong>Billed</strong>
            <strong>Payment</strong>
            <strong>Fee</strong>
          </div>
          {names.map((name, i) => (
            <button
              type="button"
              key={name}
              onClick={() => setRow(i)}
              disabled={!billed.length}
              aria-pressed={row === i}
              className={repeated(i) ? "repeat" : ""}
            >
              <span>{name}</span>
              <span>
                {billed.length ? names[billed[i]!] : "Pending"}
                {repeated(i) ? " · duplicate" : ""}
              </span>
              <span>{billed.length ? (repeated(i) ? "0 XLM" : "1 XLM") : "—"}</span>
            </button>
          ))}
        </div>
      )}
      <div className="graph-inspector" aria-live="polite">
        <div className={"inspect-copy" + (duplicate && selected === 2 ? " exception" : "")}>
          {duplicate && selected === 2 ? <FileWarning /> : <Workflow />}
          <div>
            {n === 0 ? (
              <>
                <h3>Checking the mandate</h3>
                <p>Each confirmed stipend can earn one fee.</p>
              </>
            ) : duplicate && selected === 2 ? (
              <>
                <h3>Rows 03 and 04 point to payment 03</h3>
                <p>Recipient 04 is still owed 10 XLM. The provider earns one fee for payment 03.</p>
              </>
            ) : (
              <>
                <h3>
                  Row {names[row]} matches payment {names[selected!]}
                </h3>
                <p>One distinct 10 XLM stipend qualifies for a 1 XLM fee.</p>
              </>
            )}
          </div>
        </div>
        {transfer && (
          <div className="transfer-detail">
            <span>
              Recipient {names[transfer.index]} · {shorten(transfer.recipient, 5)}
            </span>
            <CopyValue value={transfer.ticket} label="Ticket commitment" />
            {transfer.confirmed && <Transaction hash={transfer.confirmed.hash} />}
          </div>
        )}
      </div>
    </section>
  );
}
