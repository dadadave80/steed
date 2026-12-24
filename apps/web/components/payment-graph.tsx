"use client";
import type { PaymentProgress } from "@steed/api/client";
import type { PaymentView } from "@steed/engine/desk";
import { shorten, xlm } from "@steed/schema";
import { Check, CornerRightUp, FileWarning, Pause, Play, Rows3, Workflow } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useState } from "react";
import { activityLabel, visibleTransfers } from "../lib/progress";
import { CopyValue, Transaction } from "./parts";
import "./payment-graph.css";

const names = ["01", "02", "03", "04"];
type Cursor = { revision: string; row: number; playback: "playing" | "paused" | "idle" };
const route = (index: number, target = index) => {
  const start = 50 + index * 100;
  const end = 50 + target * 100;
  return start === end ? `M0 ${start}H500` : `M0 ${start} C320 ${start} 342 ${end} 500 ${end}`;
};

function move(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const items = Array.from(
    event.currentTarget.parentElement!.querySelectorAll<HTMLButtonElement>("button:enabled"),
  );
  const index = items.indexOf(event.currentTarget);
  const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  const item = items[(next + items.length) % items.length];
  item?.focus();
  item?.click();
}
export function PaymentGraph({
  payment,
  preview,
  progress,
  corrected = false,
  recorded,
  workClosed = false,
  feesAtClose,
}: {
  payment: PaymentView | null;
  preview: boolean;
  progress?: PaymentProgress;
  corrected?: boolean;
  /** Saved transfer count at this revision, independent of the invoice and proof. */
  recorded?: number;
  workClosed?: boolean;
  feesAtClose?: string;
}) {
  const [view, setView] = useState<"graph" | "list">("graph");
  const detailId = useId();
  const archived = preview && recorded !== undefined;
  const confirmed = preview
    ? new Set([0, 1, 2, 3].slice(0, recorded ?? (corrected ? 4 : 3)))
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
  // Playback selects evidence in this view only. A new assessment or repair resets it.
  const revision = [billed.join(), [...confirmed].sort().join(), feesAtClose, progress?.action].join(
    "|",
  );
  const start: Cursor = { revision, row: 3, playback: "idle" };
  const [cursor, setCursor] = useState<Cursor>(start);
  if (cursor.revision !== revision) setCursor(start);
  const { row, playback } = cursor;
  const replayable = !progress && billed.length === names.length;
  const playing = replayable && playback === "playing";
  const select = (index: number) => setCursor({ revision, row: index, playback: "idle" });
  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(
      () =>
        setCursor((current) => {
          if (current.revision !== revision || current.playback !== "playing") return current;
          return row === names.length - 1
            ? { ...current, playback: "idle" }
            : { ...current, row: row + 1 };
        }),
      2000,
    );
    return () => window.clearTimeout(timer);
  }, [playing, revision, row]);
  const replayLabel = playing ? "Pause" : playback === "paused" ? "Resume" : "Replay";
  const matched = (i: number) => {
    const ticket = billed[i];
    return ticket !== undefined && confirmed.has(ticket);
  };
  const selected = billed[row];
  const transfer =
    selected === undefined ? null : payment?.transfers.find((item) => item.index === selected);
  const repeated = (i: number) => duplicate && i === 3;
  const source = archived ? "Confirmed transfers" : preview ? "Example payments" : "Recorded payments";
  const closed = feesAtClose !== undefined;
  const unfiled = archived && closed && duplicate && confirmed.has(3);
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
          {playing || playback === "paused"
            ? `Row ${row + 1} of 4`
            : preview
              ? corrected
                ? "Corrected invoice"
                : archived
                  ? "Original invoice"
                  : "Example invoice"
              : updating
                ? "Updating invoice"
                : billed.length
                  ? "Invoice received"
                  : closed
                    ? "No invoice"
                    : "Awaiting invoice"}
        </span>
        <div className="graph-actions">
          {replayable && (
            <button
              type="button"
              className="replay-matches"
              aria-controls={detailId}
              aria-label={`${replayLabel} invoice matches`}
              title="Highlight the invoice rows in order. No payments are sent."
              onClick={() =>
                setCursor({
                  revision,
                  row: playback === "idle" ? 0 : row,
                  playback: playing ? "paused" : "playing",
                })
              }
            >
              {playing ? <Pause size={16} aria-hidden /> : <Play size={16} aria-hidden />}
              <span>{replayLabel}</span>
            </button>
          )}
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
                  onClick={() => select(i)}
                  onKeyDown={move}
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
                {names.map((name, i) => (
                  <path
                    vectorEffect="non-scaling-stroke"
                    key={name}
                    d={route(i, billed[i])}
                    className={
                      (repeated(i) ? "repeat " : "") +
                      (billed.length && billed[i] === selected ? "linked " : "") +
                      (billed.length && row === i ? "highlight " : "") +
                      (matched(i) ? "" : "waiting")
                    }
                  />
                ))}
                {playing && matched(row) && !repeated(row) && (
                  <path
                    key={`trace-${row}`}
                    className="payment-trace"
                    pathLength={1}
                    vectorEffect="non-scaling-stroke"
                    d={route(row, selected)}
                  />
                )}
              </svg>
              {matched(row) && !repeated(row) && !closed && !progress && (
                <span className="match-fee" aria-hidden="true" style={{ top: `${row * 25 + 12.5}%` }}>
                  1 XLM fee
                </span>
              )}
              {duplicate && (
                <span className="repeat-label">
                  <CornerRightUp size={15} aria-hidden />
                  Duplicate
                  {!closed && <span>· 0 XLM fee</span>}
                </span>
              )}
            </div>
            <div className="transfer-col">
              {names.map((name, i) =>
                confirmed.has(i) ? (
                  <button
                    type="button"
                    key={name}
                    disabled={!billed.includes(i)}
                    aria-label={
                      (billed.includes(i) ? "Inspect transfer " : "Confirmed transfer ") +
                      name +
                      ", 10 XLM" +
                      (duplicate && i === 2 ? ", linked to rows 03 and 04" : "") +
                      (unfiled && i === 3 ? ", fee unclaimed" : "")
                    }
                    aria-pressed={selected === i}
                    aria-controls={detailId}
                    className={selected === i ? "linked" : ""}
                    onClick={() => select(duplicate && i === 2 && row === 2 ? 3 : billed.indexOf(i))}
                    onKeyDown={move}
                  >
                    <i aria-hidden="true">{name}</i>
                    <strong>
                      10 XLM
                      {unfiled && i === 3 && <small className="unfiled-fee">No fee claim</small>}
                    </strong>
                    <span>
                      <Check size={16} />
                    </span>
                  </button>
                ) : (
                  <div className="absent" key={name}>
                    <i aria-hidden="true">{name}</i>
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
              onClick={() => select(i)}
              onKeyDown={move}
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
          {unfiled && (
            <p className="unfiled-line">Payment 04 · 10 XLM sent separately. No fee claimed.</p>
          )}
        </div>
      )}
      <div id={detailId} className="graph-inspector">
        <div className={`inspect-copy${duplicate && selected === 2 ? " exception" : ""}`}>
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
                  {confirmed.has(3)
                    ? "Payment 04 was recorded separately."
                    : closed || workClosed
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
