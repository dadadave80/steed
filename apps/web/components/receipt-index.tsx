"use client";
import { publicId, type Receipt, xlm } from "@steed/schema";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, ArrowUpRight, Check, ChevronsLeftRight, FileCheck2, Printer } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useState } from "react";
import { archiveOnly } from "../lib/mode";
import { describe, sameReceipt } from "../lib/receipts";
import { CopyValue, mediumDate, Spinner, Transaction } from "./parts";
import { runLink, useList, useWorkspace } from "./workspace";
import "./paper.css";
import "./receipt-index.css";

export function ReceiptIndex({ saved }: { saved?: Receipt[] }) {
  const list = useList();
  const { session, manage } = useWorkspace();
  const [choice, choose] = useState({ mission: "", payments: "" });
  const [filter, select] = useState<"all" | "mission" | "payments">("all");
  const rows = (
    saved
      ? saved.map((r) => ({
          r,
          kind: r.agreement.kind,
          run: null,
          ref:
            (r.agreement.kind === "mission" ? "Flight " : "Payment ") +
            r.agreement.id.slice(0, 6).toUpperCase(),
        }))
      : (list.data ?? []).flatMap(
          (run) =>
            run.state?.receipts.map((r) => ({
              r,
              kind: run.state!.agreement.kind,
              run,
              ref: run.state!.reference,
            })) ?? [],
        )
  ).sort((a, b) => b.r.settledAt - a.r.settledAt);
  const chosen = (kind: "mission" | "payments") =>
    rows.find((x) => x.kind === kind && x.r.publicId === choice[kind])?.r.publicId ??
    rows.find((x) => x.kind === kind)?.r.publicId;
  const flight = chosen("mission");
  const payment = chosen("payments");
  const canCompare = flight && payment;
  const visible = rows.filter((entry) => filter === "all" || entry.kind === filter);
  const loading = !saved && (session === undefined || list.isLoading);
  return (
    <div className="paper index-sheet">
      <div className="index-heading">
        <div>
          <h1>{saved ? "Testnet examples" : "Receipts"}</h1>
          <p>
            {saved ? (
              "Five revisions across three saved cases. Compare a delivery and a disbursement, or open a receipt to check the proof."
            ) : (
              <>
                Every settlement and correction in this workspace.{" "}
                <Link className="inline-link" href="/examples">
                  See Testnet examples <ArrowUpRight size={16} />
                </Link>
              </>
            )}
          </p>
        </div>
        <Link className="btn ghost" href="/verify">
          <FileCheck2 />
          Verify a receipt
        </Link>
      </div>
      {loading ? (
        <p role="status" className="row">
          <Spinner />
          Reading the workspace…
        </p>
      ) : !saved && list.isError ? (
        <div>
          <p role="alert">We couldn’t load your receipts.</p>
          <button className="btn ghost" type="button" onClick={() => list.refetch()}>
            Try again
          </button>
        </div>
      ) : rows.length === 0 ? (
        <div className="no-receipts">
          <h2>No receipts yet</h2>
          <p>Settle a delivery or release a provider fee to create your first receipt.</p>
          <div className="row">
            <Link className="btn ink" href="/app">
              Open execution desk
              <ArrowRight />
            </Link>
            {!session && (
              <button className="btn ghost" type="button" onClick={manage}>
                Open another workspace
              </button>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="index-tools">
            <fieldset className="filters" aria-label="Filter receipts">
              {(["all", "mission", "payments"] as const).map((k) => (
                <button type="button" key={k} aria-pressed={filter === k} onClick={() => select(k)}>
                  {k === "all" ? "All" : k === "mission" ? "Missions" : "Payments"}
                </button>
              ))}
            </fieldset>
            {canCompare ? (
              <Link className="btn ink" href={"/receipts/compare?ids=" + flight + "," + payment}>
                <ChevronsLeftRight />
                Compare selected
              </Link>
            ) : (
              <Link className="inline-link" href={flight ? "/payments" : "/missions"}>
                Add a {flight ? "payment" : "mission"} to compare
                <ArrowRight size={18} />
              </Link>
            )}
          </div>
          {canCompare && (
            <p className="muted fine">
              Select one delivery and one disbursement to compare. The latest of each is selected by
              default.
            </p>
          )}
          <span className="sr-only" role="status">
            {visible.length} {visible.length === 1 ? "receipt" : "receipts"} shown
          </span>
          <div className="register">
            <div className="entry register-labels" aria-hidden="true">
              <span>Agreement</span>
              <span>Recorded</span>
              <span>Paid</span>
              <span>Held</span>
              <span>Returned</span>
              <span>Public receipt</span>
            </div>
            {visible.map(({ r, kind, run, ref }) => (
              <article className="entry" key={r.publicId} aria-label={`${ref}, revision ${r.revision}`}>
                <div className="entry-ref">
                  {canCompare && (
                    <label className="pick">
                      <input
                        type="radio"
                        name={kind}
                        aria-label={"Compare " + ref + " revision " + r.revision}
                        checked={chosen(kind) === r.publicId}
                        onChange={() => choose({ ...choice, [kind]: r.publicId })}
                      />
                      <span>
                        <Check size={14} />
                      </span>
                    </label>
                  )}
                  <div>
                    <Link className="inline-link" href={run ? runLink(run) : "/r/" + r.publicId}>
                      {ref}
                      <span className="sr-only"> {run ? "agreement" : `revision ${r.revision}`}</span>
                    </Link>
                    <small>Revision {r.revision}</small>
                  </div>
                </div>
                <time dateTime={new Date(r.settledAt * 1000).toISOString()}>
                  <span className="sr-only">Recorded </span>
                  {mediumDate(r.settledAt)}
                </time>
                <span>
                  <small>Paid</small>
                  {xlm(r.fees.paid)} XLM
                </span>
                <span className={r.fees.held === "0" ? "" : "warn"}>
                  <small>Held</small>
                  {xlm(r.fees.held)} XLM
                </span>
                <span>
                  <small>Returned</small>
                  {xlm(r.fees.refunded)} XLM
                </span>
                <Link
                  className="inline-link"
                  href={"/r/" + r.publicId}
                  aria-label={"Open " + ref + " revision " + r.revision}
                >
                  Open
                  <ArrowUpRight size={18} />
                </Link>
              </article>
            ))}
            {!visible.length && <p>No receipts in this category yet.</p>}
          </div>
          <p className="muted fine">
            {saved
              ? "Testnet XLM has no monetary value. "
              : "Agreement links return to your private workspace. "}
            Fee totals are cumulative at each revision.
          </p>
        </>
      )}
    </div>
  );
}
function constraint(r: Receipt) {
  const d = describe(r);
  if (d.closed) return "Claim window closed";
  if (!d.held) return "All fees earned";
  return d.mission
    ? "Cannot change a recorded flight"
    : "Can complete missing work within the agreed window";
}
function pair(r: Receipt) {
  const d = describe(r);
  return (
    <>
      <span>{d.title}</span>
      <Link href={"/r/" + r.publicId} className="inline-link">
        Revision {r.revision}
        <span className="sr-only">, {d.title}</span>
        <ArrowUpRight size={17} />
      </Link>
    </>
  );
}
export function CompareReceipts({ ids, saved }: { ids: string[]; saved?: Receipt[] }) {
  const { api } = useWorkspace();
  const valid =
    ids.length === 2 && ids[0] !== ids[1] && ids.every((id) => publicId.safeParse(id).success);
  const { data: fetched, isError } = useQuery({
    queryKey: ["public", "compare", ids],
    enabled: valid && !saved && !archiveOnly,
    queryFn: async () => Promise.all(ids.map(async (id) => sameReceipt(await api.receipt(id), id))),
  });
  const data = saved ?? fetched;
  const f = data?.find((x) => x.agreement.kind === "mission");
  const p = data?.find((x) => x.agreement.kind === "payments");
  if (!f || !p) {
    const bad = !valid || isError || data || archiveOnly;
    return (
      <div className="paper">
        <div className="empty-page">
          {bad ? (
            <>
              <h1>Choose two receipts</h1>
              <p>Select one readable delivery receipt and one disbursement.</p>
              <Link className="btn ink" href="/receipts">
                Choose receipts
              </Link>
            </>
          ) : (
            <p role="status" className="row">
              <Spinner />
              Opening both receipts…
            </p>
          )}
        </div>
      </div>
    );
  }
  const match =
    f.agreement.core === p.agreement.core &&
    f.agreement.epoch === p.agreement.epoch &&
    f.agreement.network === p.agreement.network;
  const rows: [string, (r: Receipt) => ReactNode][] = [
    ["Evidence", (r) => describe(r).sourceName],
    [
      "Rule",
      (r) => (describe(r).mission ? "Handoff plus corridor bonus" : "One fee per distinct match"),
    ],
    ["Fee funded", (r) => xlm(r.fees.funded) + " XLM"],
    ["Fee paid", (r) => xlm(r.fees.paid) + " XLM"],
    ["Held", (r) => xlm(r.fees.held) + " XLM"],
    ["Returned", (r) => xlm(r.fees.refunded) + " XLM"],
    ["New fee this revision", (r) => xlm(r.delta) + " XLM"],
    [
      "Principal sent",
      (r) =>
        r.principal
          ? xlm(r.principal.paid) + " XLM"
          : r.agreement.source === "observer"
            ? "Outside escrow"
            : "No principal",
    ],
    ["Correction", constraint],
    ["Claim deadline", (r) => mediumDate(r.agreement.claimEnd)],
    ["Core", (r) => <CopyValue label="core contract" value={r.agreement.core} />],
    ["Verifier", (r) => <CopyValue label="verifier" value={r.agreement.verifier} />],
    ["Network", (r) => describe(r).network],
    [
      "Settlement",
      (r) => (r.confirmed ? <Transaction hash={r.confirmed.hash} /> : "Local Soroban host"),
    ],
  ];
  return (
    <div className="paper compare">
      <div className="crumb">
        <Link href={saved ? "/examples" : "/receipts"}>{saved ? "Testnet examples" : "Receipts"}</Link>
        <span>/</span>
        <strong>Compare</strong>
      </div>
      <div className="index-heading">
        <div>
          <h1>{match ? "One settlement contract" : "Different deployments"}</h1>
          <p>
            {match
              ? "A delivery and a disbursement use the same fee rules for release, correction and expiry."
              : "These receipts use different settlement contracts or deployments."}
          </p>
        </div>
        <button type="button" className="btn ghost" onClick={() => window.print()}>
          <Printer />
          Print
        </button>
      </div>
      <table aria-label="Delivery and disbursement settlement comparison">
        <thead>
          <tr>
            <th scope="col">Agreement</th>
            <th scope="col">{pair(f)}</th>
            <th scope="col">{pair(p)}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, cell]) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              <td>{cell(f)}</td>
              <td>{cell(p)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted fine">
        These figures describe the selected revisions. Open each public receipt to run independent proof
        and settlement checks.
      </p>
    </div>
  );
}
