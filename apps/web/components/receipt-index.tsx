"use client";
import type { ReceiptSummary } from "@steed/engine/desk";
import { type Deployment, type Kind, type Receipt, TERMS, xlm } from "@steed/schema";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronsLeftRight,
  FileCheck2,
  Printer,
  Search,
} from "lucide-react";
import Link from "next/link";
import { type ReactNode, useId, useState } from "react";
import { archiveOnly } from "../lib/mode";
import {
  comparison,
  describe,
  publicPair,
  type Revision,
  receiptSelection,
  returnBreakdown,
  returnedAmount,
  validPairIds,
} from "../lib/receipts";
import { ContractRecord } from "./ledger-evidence";
import { CopyValue, mediumDate, Spinner, Transaction, useInteractive } from "./parts";
import { runLink, useList, useWorkspace } from "./workspace";
import "./paper.css";
import "./receipt-index.css";

type Entry = {
  r: ReceiptSummary;
  kind: Kind;
  agreementId: string;
  ref: string;
  run?: string;
  historical?: boolean;
  receiptPath?: string;
};
type SavedOptions = { pin?: Deployment; compareExpiry?: string; paths?: Record<string, string> };

function caseLabel({ r, kind }: Entry) {
  if (kind === "mission") {
    if (r.action === "close") return r.revision === 1 ? "No handoff claim" : "Bonus returned";
    return r.fees.held === "0" ? "Inside corridor" : "Outside corridor";
  }
  if (r.action === "close" && r.principal) return xlm(r.principal.paid) + " XLM sent";
  return r.outcome + " of " + TERMS.count + " matched";
}
const refName = (r: Receipt) =>
  (r.agreement.kind === "mission" ? "Flight " : "Payment ") + r.agreement.id.slice(0, 6).toUpperCase();

export function ReceiptIndex({
  saved,
  pin,
  compareExpiry,
  paths,
}: { saved?: Receipt[] } & SavedOptions) {
  if (!saved) return <WorkspaceReceipts />;
  const entries = saved.map((r) => ({
    r,
    kind: r.agreement.kind,
    agreementId: r.agreement.id,
    ref: refName(r),
    receiptPath: paths?.[r.publicId],
    historical: saved.some(
      (other) => other.agreement.id === r.agreement.id && other.revision > r.revision,
    ),
  }));
  return <Register entries={entries} saved pin={pin} compareExpiry={compareExpiry} />;
}

function WorkspaceReceipts() {
  const list = useList();
  const { session, manage } = useWorkspace();
  const entries = (list.data ?? []).flatMap((run) => {
    const s = run.state;
    if (!s) return [];
    return s.receipts.map((r) => ({
      r,
      kind: s.agreement.kind,
      agreementId: s.agreement.id,
      ref: s.reference,
      run: runLink(run),
    }));
  });
  return (
    <Register
      entries={entries}
      loading={session === undefined || list.isLoading}
      retry={list.isError ? () => void list.refetch() : undefined}
      manage={!session ? manage : undefined}
    />
  );
}

export function matchesSearch(x: Entry, words: string[]) {
  if (!words.length) return true;
  const { r } = x;
  const keys = [x.ref, x.agreementId, x.kind, r.publicId, r.confirmed?.hash, r.confirmed?.ledger]
    .join(" ")
    .toLowerCase();
  const label = [
    caseLabel(x),
    x.historical ? "superseded" : "",
    "revision " + r.revision,
    r.action === "close"
      ? "refund returned " + xlm(returnedAmount(r)) + " XLM"
      : r.fees.held !== "0"
        ? "held " + xlm(r.fees.held) + " XLM"
        : "",
    xlm(r.fees.paid) + " XLM paid",
  ]
    .join(" ")
    .toLowerCase();
  const terms = words.some((w) => w === "refund" || w === "returned")
    ? [xlm(returnedAmount(r))]
    : words.includes("paid")
      ? [xlm(r.fees.paid)]
      : words.includes("held")
        ? [xlm(r.fees.held)]
        : label.split(/\s+/);
  return words.every((word) =>
    /^\d{1,4}$/.test(word) ? terms.includes(word) : label.includes(word) || keys.includes(word),
  );
}

function Register({
  entries,
  saved = false,
  pin,
  compareExpiry,
  loading,
  retry,
  manage,
}: {
  entries: Entry[];
  saved?: boolean;
  loading?: boolean;
  retry?: () => void;
  manage?: () => void;
} & SavedOptions) {
  const interactive = useInteractive();
  const [choice, choose] = useState<string[] | null>(null);
  const [filter, select] = useState<"all" | Kind>("all");
  const hint = useId();
  const [query, setQuery] = useState("");
  const words = query
    .trim()
    .toLowerCase()
    .replace(/(\d)xlm\b/g, "$1 xlm")
    .split(/\s+/)
    .filter(Boolean);
  const visible = entries.filter(
    (x) => (filter === "all" || x.kind === filter) && matchesSearch(x, words),
  );
  if (!saved) visible.sort((a, b) => b.r.settledAt - a.r.settledAt || b.r.revision - a.r.revision);
  const { selected, ids, ready, canCompare, option } = receiptSelection(visible, choice);
  function instructions() {
    if (!canCompare) return null;
    if (ready)
      return visible.length > 2 ? "Two selected. Uncheck one to replace it." : "Both receipts selected.";
    return selected.length ? "Choose one more receipt." : "Choose two receipts.";
  }
  const compare = (
    <>
      <ChevronsLeftRight />
      Compare selected
    </>
  );
  const addFlight = filter === "mission" || (filter === "all" && entries[0]?.kind === "payments");
  return (
    <div className="paper index-sheet">
      <div className="index-heading">
        <div>
          <h1>{saved ? "Testnet examples" : "Receipts"}</h1>
          <p>
            {saved ? (
              "Ten receipts from six agreements. Trace a simulated delivery, a corrected payment or a refund after the deadline."
            ) : (
              <>
                Every settlement and correction in this workspace.{" "}
                <Link className="inline-link" href="/examples">
                  See Testnet examples <ArrowUpRight size={16} />
                </Link>
              </>
            )}
          </p>
          {saved && compareExpiry && (
            <div className="sample-shortcuts">
              <Link className="inline-link" href={compareExpiry} prefetch={false}>
                Compare 11 XLM and 1 XLM refunds <ArrowRight size={16} />
              </Link>
              <Link className="inline-link" href="/docs#fresh-delivery">
                Run a fresh delivery <ArrowUpRight size={16} />
              </Link>
            </div>
          )}
        </div>
        <div className="receipt-options">
          <Link className="btn ghost" href="/verify">
            <FileCheck2 />
            Verify a receipt
          </Link>
          <Link href="/receipts/compare" className="inline-link" prefetch={false}>
            Compare by link <ArrowUpRight size={16} />
          </Link>
        </div>
      </div>
      {loading ? (
        <p role="status" className="row">
          <Spinner />
          Reading the workspace…
        </p>
      ) : retry ? (
        <div>
          <p role="alert">We couldn’t load your receipts.</p>
          <button className="btn ghost" type="button" onClick={retry}>
            Try again
          </button>
        </div>
      ) : entries.length === 0 ? (
        <div className="no-receipts">
          <h2>No receipts yet</h2>
          <p>Settle a delivery or release a provider fee to create your first receipt.</p>
          <div className="row">
            <Link className="btn ink" href="/app">
              Open execution desk
              <ArrowRight />
            </Link>
            {manage && (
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
                <button
                  type="button"
                  key={k}
                  disabled={!interactive}
                  aria-pressed={filter === k}
                  onClick={() => {
                    if (k !== filter) {
                      select(k);
                      choose(null);
                    }
                  }}
                >
                  {k === "all" ? "All" : k === "mission" ? "Missions" : "Payments"}
                </button>
              ))}
            </fieldset>
            <label className="register-search">
              <Search aria-hidden size={17} />
              <input
                type="search"
                disabled={!interactive}
                aria-label="Find a receipt"
                placeholder="Find by ID, ledger or outcome"
                value={query}
                autoComplete="off"
                spellCheck={false}
                maxLength={100}
                onChange={(e) => {
                  setQuery(e.currentTarget.value);
                  choose(null);
                }}
              />
            </label>
            {ready ? (
              <Link className="btn ink" href={"/receipts/compare?ids=" + ids.join(",")} prefetch={false}>
                {compare}
              </Link>
            ) : canCompare ? (
              <button type="button" className="btn ink" disabled>
                {compare}
              </button>
            ) : (
              !saved &&
              !words.length && (
                <Link className="inline-link" href={addFlight ? "/missions" : "/payments"}>
                  {filter === "payments"
                    ? "Start another payment run"
                    : filter === "mission"
                      ? "Add another flight"
                      : addFlight
                        ? "Add a mission to compare"
                        : "Add a payment to compare"}
                  <ArrowRight size={18} />
                </Link>
              )
            )}
          </div>
          <div className="register-help">
            <p id={hint} className="muted fine" role="status">
              <span>
                {visible.length} {visible.length === 1 ? "receipt" : "receipts"} shown.{" "}
              </span>
              {instructions()}
            </p>
            {canCompare && selected.length > 0 && (
              <button
                type="button"
                className="inline-link"
                disabled={!interactive}
                onClick={() => choose([])}
              >
                Clear selection
              </button>
            )}
          </div>
          <div className="register">
            <div className="entry register-labels" aria-hidden="true">
              <span>Agreement</span>
              <span>Recorded</span>
              <span>Fee paid</span>
              <span>Fee held</span>
              <span>Returned</span>
              <span>Public receipt</span>
            </div>
            {visible.map((entry) => {
              const { r, run, ref } = entry;
              const receiptPath = entry.receiptPath ?? "/r/" + r.publicId;
              const { checked, blocked, next } = option(entry);
              return (
                <article
                  className="entry"
                  key={r.publicId}
                  aria-label={`${ref}, revision ${r.revision}`}
                >
                  <div className="entry-ref">
                    {canCompare && (
                      <label className="pick">
                        <input
                          type="checkbox"
                          aria-label={"Compare " + ref + " revision " + r.revision}
                          aria-describedby={hint}
                          checked={checked}
                          disabled={!interactive || blocked}
                          onChange={() => choose(next)}
                        />
                        <span className="pick-mark">
                          <Check size={14} />
                        </span>
                      </label>
                    )}
                    <div>
                      <Link className="inline-link" href={run ?? receiptPath}>
                        {ref}
                        <span className="sr-only"> {run ? "agreement" : `revision ${r.revision}`}</span>
                      </Link>
                      <small>
                        Revision {r.revision}
                        {entry.historical ? " · Superseded" : r.action === "close" ? " · Return" : ""}
                      </small>
                      {saved && <small>{caseLabel(entry)}</small>}
                    </div>
                  </div>
                  <div className="entry-recorded">
                    <time dateTime={new Date(r.settledAt * 1000).toISOString()}>
                      <span className="sr-only">Recorded </span>
                      {mediumDate(r.settledAt)}
                    </time>
                    {saved && r.confirmed && (
                      <Transaction hash={r.confirmed.hash} label={"Ledger " + r.confirmed.ledger} />
                    )}
                  </div>
                  <span>
                    <small>Fee paid</small>
                    {xlm(r.fees.paid)} XLM
                  </span>
                  <span className={r.fees.held === "0" ? "" : "warn"}>
                    <small>Fee held</small>
                    {xlm(r.fees.held)} XLM
                  </span>
                  <span>
                    <small>Returned</small>
                    {xlm(returnedAmount(r))} XLM
                    {r.action === "close" && r.principal && (
                      <span className="sr-only">, {returnBreakdown(r)}</span>
                    )}
                  </span>
                  <Link
                    className="inline-link"
                    href={receiptPath}
                    aria-label={"Open " + ref + " revision " + r.revision}
                  >
                    Open
                    <ArrowUpRight size={18} />
                  </Link>
                </article>
              );
            })}
            {!visible.length &&
              (words.length ? (
                <div className="register-empty">
                  <p>No receipts match this search.</p>
                  <button
                    type="button"
                    className="inline-link"
                    onClick={() => {
                      setQuery("");
                      choose(null);
                    }}
                  >
                    Clear search
                  </button>
                </div>
              ) : (
                <p>No receipts in this category yet.</p>
              ))}
          </div>
          <p className="muted fine">
            {saved
              ? "Testnet XLM has no monetary value. "
              : "Agreement links return to your private workspace. "}
            Fees are cumulative at each revision. Returns include any unused principal.
          </p>
          {saved && pin && <ContractRecord pin={pin} />}
        </>
      )}
    </div>
  );
}
type Pair = NonNullable<ReturnType<typeof comparison>>;
type Column = Pair["a"];

function constraint(r: Receipt) {
  const d = describe(r);
  if (d.closed) return "Claim window closed";
  if (!d.held) return "All fees earned";
  return d.mission ? "Recorded flight is final" : "Transfers must finish before the work deadline";
}

function fourthPayment(a: Column, b: Column) {
  const cases = [a, b];
  return (
    cases.every(
      ({ r, claim }) =>
        r.action === "close" &&
        claim?.outcome === 3 &&
        r.principal &&
        r.fees.refunded === String(TERMS.commission),
    ) &&
    cases.some(({ r }) => r.principal?.refunded === String(TERMS.beneficiary)) &&
    cases.some(({ r }) => r.principal?.refunded === "0")
  );
}

function columnTitles({ a, b, mode, linked, sameCore }: Pair) {
  if (linked) return ["Before", "After"];
  if (mode === "mixed") return [describe(a.r).title, describe(b.r).title];
  if (sameCore && mode === "payments" && fourthPayment(a, b)) {
    return [a, b].map(({ r }) => (r.principal?.refunded === "0" ? "4 sent" : "3 sent"));
  }
  const result = ({ claim }: Column) => {
    if (!claim) return "No claim";
    if (mode === "mission") return claim.outcome === 1 ? "Inside" : "Off route";
    return claim.outcome + " of " + TERMS.count;
  };
  const left = result(a);
  const right = result(b);
  if (left !== right) return [left, right];
  return mode === "mission" ? ["Flight A", "Flight B"] : ["Payment A", "Payment B"];
}

function revision({ r, historical }: Column) {
  return (
    <>
      <small aria-hidden="true">{refName(r)}</small>
      <Link href={"/r/" + r.publicId} className="inline-link comparison-revision">
        Revision {r.revision}
        <span className="sr-only">, {refName(r)}</span>
        <ArrowUpRight size={17} />
      </Link>
      {historical && <small className="muted">Historical</small>}
    </>
  );
}

function PairIssue({ examples }: { examples: boolean }) {
  return (
    <div className="paper">
      <div className="empty-page">
        <h1>Choose two receipts</h1>
        <p role="alert">
          We couldn’t match these receipts. Use two different links from this site, both saved examples
          or both public receipts.
        </p>
        <div className="row">
          <Link className="btn ink" href="/receipts/compare" prefetch={false}>
            Compare by link
          </Link>
          <Link className="btn ghost" href={examples ? "/examples" : "/receipts"} prefetch={false}>
            Choose receipts
          </Link>
        </div>
      </div>
    </div>
  );
}

export function CompareReceipts({ ids, saved }: { ids: string[]; saved?: Revision[] }) {
  if (!validPairIds(ids) || (!saved && archiveOnly))
    return <PairIssue examples={archiveOnly || !!saved} />;
  if (!saved) return <PublicComparison ids={ids} />;
  const pair = comparison(ids, saved);
  return pair ? <ComparisonTable pair={pair} saved /> : <PairIssue examples />;
}

function PublicComparison({ ids }: { ids: string[] }) {
  const { api } = useWorkspace();
  const { data, isError } = useQuery({
    queryKey: ["public", "compare", ids],
    queryFn: async () => comparison(ids, await publicPair(ids, api)),
    retry: false,
  });
  if (isError || data === null) return <PairIssue examples={false} />;
  if (!data)
    return (
      <div className="paper">
        <div className="empty-page">
          <p role="status" className="row">
            <Spinner />
            Opening both receipts…
          </p>
        </div>
      </div>
    );
  return <ComparisonTable pair={data} />;
}

function summary({ mode, a, b, linked, sameCore }: Pair) {
  if (!sameCore)
    return [
      "Different deployments",
      "The network, deployment or settlement contract differs between these receipts.",
    ];
  if (mode === "mission") {
    if (linked)
      return [
        "The route bonus returned",
        `The operator kept the ${xlm(b.r.fees.paid)} XLM delivery fee. The sponsor recovered ${xlm(b.r.fees.refunded)} XLM at close.`,
      ];
    if (a.claim && b.claim && a.claim.outcome !== b.claim.outcome)
      return [
        "Two deliveries, one bonus",
        "Both simulated flights earned 75 XLM for delivery. Only the flight with all 16 samples inside the corridor earned the 25 XLM bonus.",
      ];
    return [
      "Two flights",
      "Each handoff earns 75 XLM. The 25 XLM bonus requires all 16 samples to stay within 50 metres of the route.",
    ];
  }
  if (mode === "payments") {
    if (!linked && fourthPayment(a, b))
      return [
        "Why 11 XLM or 1 XLM?",
        "Both providers earned 3 XLM. One left a 10 XLM stipend unsent, so the sponsor got 11 XLM back. The other sent all four but never claimed the last fee. Only 1 XLM came back.",
      ];
    if (linked && b.r.action === "close")
      return [
        "Unused funds returned",
        `The sponsor recovered ${xlm(returnedAmount(b.r))} XLM${b.r.principal ? " (" + returnBreakdown(b.r) + ")" : ""}. The provider kept ${xlm(b.r.fees.paid)} XLM. Completed transfers stayed paid.`,
      ];
    if (linked && a.r.outcome === 3 && b.r.outcome === 4 && b.r.previous === a.r.publicId)
      return [
        "One more match",
        "The count rose from 3 of 4 to 4 of 4. The fourth match released 1 XLM, bringing the total provider fee to 4 XLM.",
      ];
    return linked
      ? [
          "Two payment revisions",
          "The fee paid is cumulative. The new fee shows how much this revision released.",
        ]
      : [
          "Two payment runs",
          "Each agreement pays for distinct matches. The totals belong to separate runs.",
        ];
  }
  return [
    "One settlement contract",
    "Different evidence sets the fee for each job. The same Stellar contract pays the earned amount and returns unused funds at close.",
  ];
}

function flightBonus({ r, claim }: Column) {
  if (!claim) return "No delivery claim";
  if (claim.outcome === 1) return xlm(TERMS.bonus) + " XLM paid";
  return xlm(TERMS.bonus) + (r.action === "close" ? " XLM returned" : " XLM held");
}

const transaction = (r: Receipt) =>
  r.confirmed ? <Transaction hash={r.confirmed.hash} /> : "Local Soroban host";

function ComparisonTable({ pair, saved = false }: { pair: Pair; saved?: boolean }) {
  const { a, b, mode, sameCore } = pair;
  const [title, detail] = summary(pair);
  type Row = [string, (c: Column) => ReactNode];
  const specifics: Row[] =
    mode === "mission"
      ? [
          [
            "Handoff",
            ({ claim }) => (claim ? "Delivered · " + xlm(TERMS.delivery) + " XLM" : "No delivery claim"),
          ],
          [
            "Corridor",
            ({ claim }) =>
              !claim ? "No result" : claim.outcome === 1 ? "All 16 within 50 m" : "Outside 50 m",
          ],
          ["Route bonus", flightBonus],
        ]
      : mode === "payments"
        ? [
            [
              "Distinct matches",
              ({ claim }) => (claim ? claim.outcome + " of " + TERMS.count : "No claim"),
            ],
            ["Fee per match", () => xlm(TERMS.commission) + " XLM"],
          ]
        : [
            [
              "Rule",
              ({ kind }) =>
                kind === "mission" ? "Handoff plus corridor bonus" : "One fee per distinct match",
            ],
          ];
  const closing = [a, b].some(({ r }) => r.action === "close");
  const rows: Row[] = [
    ["Receipt", revision],
    [closing ? "Agreed source" : "Evidence", ({ r }) => describe(r).sourceName],
  ];
  if (closing)
    rows.push([
      "Claim proof",
      ({ r, claim }) =>
        !claim
          ? "No claim"
          : r.action === "close"
            ? "Prior revision " + claim.revision
            : "This revision",
    ]);
  rows.push(
    ...specifics,
    ["Fee funded", ({ r }) => xlm(r.fees.funded) + " XLM"],
    ["Fee paid", ({ r }) => xlm(r.fees.paid) + " XLM"],
    ["Fee held", ({ r }) => xlm(r.fees.held) + " XLM"],
    ["Fee returned", ({ r }) => xlm(r.fees.refunded) + " XLM"],
    ["New fee this revision", ({ r }) => xlm(r.delta) + " XLM"],
  );
  if (mode !== "mission")
    rows.push([
      "Principal sent",
      ({ r }) =>
        r.principal
          ? xlm(r.principal.paid) + " XLM"
          : r.agreement.source === "observer"
            ? "Outside escrow"
            : "No principal",
    ]);
  if (closing && mode !== "mission") {
    rows.push(
      [
        "Principal returned",
        ({ r }) =>
          r.principal
            ? xlm(r.principal.refunded) + " XLM"
            : r.agreement.source === "observer"
              ? "Outside escrow"
              : "No principal",
      ],
      ["Total returned", ({ r }) => xlm(returnedAmount(r)) + " XLM"],
    );
  }
  rows.push(
    ["Correction", ({ r }) => constraint(r)],
    ["Work deadline", ({ r }) => mediumDate(r.agreement.workEnd)],
    ["Claim deadline", ({ r }) => mediumDate(r.agreement.claimEnd)],
    [
      "Core",
      ({ r }) => (
        <CopyValue
          label={`core contract for ${refName(r)}, revision ${r.revision}`}
          value={r.agreement.core}
        />
      ),
    ],
    [
      "Verifier",
      ({ r }) => (
        <CopyValue
          label={`verifier for ${refName(r)}, revision ${r.revision}`}
          value={r.agreement.verifier}
        />
      ),
    ],
    ["Network", ({ r }) => describe(r).network],
    ["Settlement", ({ r }) => transaction(r)],
  );
  if ([a, b].some(({ r, claim }) => r.action === "close" && claim))
    rows.push([
      "Prior claim",
      ({ r, claim }) => (r.action === "close" && claim ? transaction(claim) : "—"),
    ]);
  return (
    <div className="paper compare">
      <div className="crumb">
        <Link href={saved ? "/examples" : "/receipts"} prefetch={false}>
          {saved ? "Testnet examples" : "Receipts"}
        </Link>
        <span>/</span>
        <strong>Compare</strong>
      </div>
      <div className="index-heading">
        <div>
          <h1>{title}</h1>
          <p>{detail}</p>
        </div>
        <div className="receipt-options">
          <button type="button" className="btn ghost" onClick={() => window.print()}>
            <Printer />
            Print
          </button>
          <Link className="inline-link" href="/receipts/compare" prefetch={false}>
            New comparison <ArrowUpRight size={16} />
          </Link>
        </div>
      </div>
      <p className="comparison-note fine">
        {sameCore && mode !== "mixed" && <strong>Same settlement contract. </strong>}
        {a.r.agreement.network === "local" || b.r.agreement.network === "local"
          ? "Local rehearsals have no Stellar transactions. Open each receipt for its settlement checks."
          : closing
            ? "These figures come from the selected revisions. Open each receipt to check its ledger record and any claim proofs."
            : "These figures come from the selected revisions. Open each receipt to check its proof and ledger record."}
      </p>
      <table
        aria-label={
          mode === "mission"
            ? "Flight settlement comparison"
            : mode === "payments"
              ? "Payment settlement comparison"
              : "Delivery and disbursement settlement comparison"
        }
      >
        <thead>
          <tr>
            <th scope="col">Agreement</th>
            {columnTitles(pair).map((label) => (
              <th scope="col" key={label}>
                <span className="comparison-title">{label}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, cell]) => (
            <tr key={label} className={label === "Fee paid" ? "paid-total" : undefined}>
              <th scope="row">{label}</th>
              <td>{cell(a)}</td>
              <td>{cell(b)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
