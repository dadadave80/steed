"use client";
import type { PaymentProgress } from "@steed/api/client";
import type { PaymentView } from "@steed/engine/desk";
import { shorten, xlm } from "@steed/schema";
import { Check, CornerRightUp, FileWarning, Rows3, Workflow } from "lucide-react";
import { useId, useState } from "react";
import { activityLabel, visibleTransfers } from "../lib/progress";
import { CopyValue, Transaction } from "./parts";

const names = ["01", "02", "03", "04"];
const lines = ["M0 50H500", "M0 150H500", "M0 250H500", "M0 350H500"];
const exception = "M0 350 C280 350 306 250 500 250";
export function PaymentGraph({
  payment,
  preview,
  progress,
  corrected = false,
  workClosed = false,
  feesAtClose,
}: {
  payment: PaymentView | null;
  preview: boolean;
  progress?: PaymentProgress;
  corrected?: boolean;
  workClosed?: boolean;
  feesAtClose?: string;
}) {
  const [view, setView] = useState<"graph" | "list">("graph");
  const [row, setRow] = useState(3);
  const detailId = useId();
  const confirmed = preview
    ? new Set(corrected ? [0, 1, 2, 3] : [0, 1, 2])
    : visibleTransfers(payment, progress);
  const n = confirmed.size;
  const updating = progress?.action === "repair" && confirmed.has(3);
  const billed = preview
    ? corrected
      ? [0, 1, 2, 3]
      : [0, 1, 2, 2]
    : updating
      ? []
      : (payment?.assessment?.billed ?? []);
  const linkedToThird = billed[3] === 2 && billed[2] === 2;
  const duplicate = linkedToThird && confirmed.has(2);
  const matched = (i: number) => {
    const ticket = billed[i];
    return ticket !== undefined && confirmed.has(ticket);
  };
  const selected = billed[row];
  const transfer =
    selected === undefined ? null : payment?.transfers.find((item) => item.index === selected);
  const repeated = (i: number) => duplicate && i === 3;
  const source = preview ? "Example payments" : "Recorded payments";
  const closed = feesAtClose !== undefined;
  const payout = !closed
    ? null
    : feesAtClose === "0"
      ? "No provider fee was paid."
      : `The provider received ${xlm(feesAtClose)} XLM in total fees.`;
  const matchLabel = (i: number) => (!matched(i) ? "Missing" : repeated(i) ? "Duplicate" : "Distinct");
  const rowLabel = (i: number) => {
    const match = billed[i];
    if (match === undefined && closed)
      return `Recipient ${names[i]}, ${confirmed.has(i) ? "10 XLM paid" : "unpaid"}, no invoice`;
    if (match === undefined)
      return `Recipient ${names[i]}, ${confirmed.has(i) ? "10 XLM paid" : "pending"}, invoice pending`;
    if (!matched(i)) return `Invoice row ${names[i]}, no payment for ${names[match]}, 0 XLM fee`;
    if (closed) return `Invoice row ${names[i]}, payment ${names[match]}, ${matchLabel(i)}`;
    return `Invoice row ${names[i]}, payment ${names[match]}, ${repeated(i) ? "duplicate, 0 XLM" : "1 XLM"} fee`;
  };
  return (
    <section className="payment-graph" aria-label="Compare invoice lines and confirmed payments">
      <div className="graph-toggle">
        <span>
          {preview
            ? corrected
              ? "Corrected invoice"
              : "Example invoice"
            : updating
              ? "Updating invoice"
              : billed.length
                ? "Invoice received"
                : closed
                  ? "No invoice"
                  : "Awaiting invoice"}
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
                  aria-pressed={!!billed.length && row === i}
                  className={
                    (repeated(i) ? "repeat " : "") +
                    (billed[i] === selected && billed.length ? "linked" : "")
                  }
                  aria-controls={detailId}
                  aria-label={rowLabel(i)}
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
                    d={linkedToThird && i === 3 ? exception : d}
                    className={
                      (repeated(i) ? "repeat " : "") +
                      (billed[i] === selected ? "linked " : "") +
                      (matched(i) ? "" : "waiting")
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
                confirmed.has(i) ? (
                  <button
                    type="button"
                    key={name}
                    disabled={!billed.length}
                    aria-label={
                      (billed.length ? "Inspect transfer " : "Confirmed transfer ") +
                      name +
                      ", 10 XLM" +
                      (duplicate && i === 2 ? ", linked to rows 03 and 04" : "")
                    }
                    aria-pressed={selected === i}
                    aria-controls={detailId}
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
                    <span>
                      <span className="sr-only">Recipient {name}, </span>
                      {closed || (billed.length && !progress) ? "Unpaid" : "Pending"}
                    </span>
                  </div>
                ),
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="rows-mode">
          <div>
            <strong>{billed.length ? "Billed" : "Recipient"}</strong>
            <strong>Payment</strong>
            <strong>{closed ? "Match" : "Fee"}</strong>
          </div>
          {names.map((name, i) => (
            <button
              type="button"
              key={name}
              onClick={() => setRow(i)}
              disabled={!billed.length}
              aria-pressed={!!billed.length && row === i}
              aria-controls={detailId}
              aria-label={rowLabel(i)}
              className={repeated(i) ? "repeat" : ""}
            >
              <span>{name}</span>
              <span>
                {billed.length
                  ? matched(i)
                    ? names[billed[i]!]
                    : "No match"
                  : confirmed.has(i)
                    ? "10 XLM paid"
                    : closed
                      ? "Unpaid"
                      : "Pending"}
                {!closed && repeated(i) ? " · duplicate" : ""}
              </span>
              <span>
                {!billed.length
                  ? "—"
                  : closed
                    ? matchLabel(i)
                    : matched(i) && !repeated(i)
                      ? "1 XLM"
                      : "0 XLM"}
              </span>
            </button>
          ))}
        </div>
      )}
      <div id={detailId} className="graph-inspector">
        <div className={"inspect-copy" + (duplicate && selected === 2 ? " exception" : "")}>
          {(billed.length > 0 && !matched(row)) || (duplicate && selected === 2) ? (
            <FileWarning />
          ) : (
            <Workflow />
          )}
          <div aria-live="polite" aria-atomic="true">
            {progress ? (
              <>
                <h3>{activityLabel(progress, n)}</h3>
                <p>
                  {n} of 4 transfers confirmed on Testnet.{" "}
                  {progress.action === "repair"
                    ? "The agent reuses the original report purchase."
                    : progress.report === "confirmed"
                      ? "Report paid. Checking for duplicate entries."
                      : "Fees depend on distinct matches."}
                </p>
              </>
            ) : !closed && n === 0 && !billed.length ? (
              <>
                <h3>Checking the mandate</h3>
                <p>Each confirmed stipend can earn one fee.</p>
              </>
            ) : !billed.length ? (
              <>
                <h3>{n} of 4 transfers recorded</h3>
                <p>No invoice match has been established.</p>
              </>
            ) : !matched(row) ? (
              <>
                <h3>Row {names[row]} has no matching payment</h3>
                <p>
                  {linkedToThird && selected === 2 ? "Rows 03 and 04 refer to 03. " : ""}No transfer to
                  recipient {names[selected!]} was recorded. This row earns no fee.
                </p>
              </>
            ) : duplicate && selected === 2 ? (
              <>
                <h3>
                  <span className="sr-only">Selected row {names[row]}. </span>
                  Rows 03 and 04 point to payment 03
                </h3>
                <p>
                  {closed || workClosed
                    ? "No transfer to recipient 04 was recorded."
                    : "Recipient 04 is still owed 10 XLM."}{" "}
                  {payout ?? "Only one fee can count for payment 03."}
                </p>
              </>
            ) : (
              <>
                <h3>
                  Row {names[row]} matches payment {names[selected!]}
                </h3>
                <p>{payout ?? "One distinct 10 XLM stipend qualifies for a 1 XLM fee."}</p>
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
