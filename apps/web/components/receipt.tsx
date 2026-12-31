"use client";

import { type Deployment, publicId, type Receipt, xlm } from "@steed/schema";
import { archiveReceipt, parseReceipt, type ReceiptArchive, trusted } from "@steed/sdk/check";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  Download,
  Link2,
  LockKeyhole,
  Pause,
  Printer,
  RotateCcw,
  Share2,
} from "lucide-react";
import Link from "next/link";
import { type Ref, useEffect, useId, useRef, useState } from "react";
import { archiveOnly, protectedPreview } from "../lib/mode";
import { describe, returnBreakdown, returnedAmount, sameReceipt, saveFile } from "../lib/receipts";
import { DownloadPin, ManifestDigest } from "./guide-tools";
import { LedgerEvidence, LedgerRevision } from "./ledger-evidence";
import { CopyValue, Details, Drawer, mediumDate, Spinner, Transaction } from "./parts";
import { Checks } from "./receipt-checks";
import { useWorkspace } from "./workspace";
import "./paper.css";

type Props = { pin: Deployment | null };
export function PublicReceipt({ id, pin }: { id: string } & Props) {
  const { api } = useWorkspace();
  const valid = publicId.safeParse(id).success;
  const response = useQuery({
    queryKey: ["public", "receipt", id],
    enabled: valid,
    queryFn: async () => sameReceipt(await api.receipt(id), id),
    staleTime: Infinity,
    retry: 1,
  });
  const r = response.data;
  const history = useQuery({
    queryKey: ["public", "history", id],
    enabled: !!r && !!r.previous,
    queryFn: () => archiveReceipt(r!, api.receipt),
    staleTime: Infinity,
  });
  const latest = useQuery({
    queryKey: ["public", "head", id],
    enabled: !!r,
    queryFn: async () => {
      const latest = parseReceipt(await api.latestReceipt(id));
      if (
        !r ||
        latest.revision < r.revision ||
        JSON.stringify(r.agreement) !== JSON.stringify(latest.agreement) ||
        (latest.revision === r.revision && latest.publicId !== id)
      )
        throw Error("Conflicting revision");
      return latest;
    },
    refetchInterval: (q) => (q.state.data?.fees.held === "0" ? false : 20000),
  });
  if (!valid || response.isError)
    return <ReceiptIssue retry={valid ? () => void response.refetch() : undefined} />;
  if (!r) return <ReceiptIssue loading />;
  const archive: ReceiptArchive = history.data ?? {
    format: "steed-receipt-v1",
    receipt: r,
    history: [],
  };
  return (
    <Statement
      key={r.publicId}
      archive={archive}
      pin={pin}
      head={latest.data}
      headUnavailable={latest.isError || latest.isPaused}
      refresh={() => void latest.refetch()}
      loadingHistory={history.isLoading}
    />
  );
}
export function ReceiptIssue({ retry, loading = false }: { retry?: () => void; loading?: boolean }) {
  return (
    <div className="paper">
      <div className="empty-page">
        <h1>{loading ? "Opening receipt" : "Receipt unavailable"}</h1>
        {loading ? (
          <p className="row" role="status">
            <Spinner />
            Reading the public record…
          </p>
        ) : (
          <>
            <p role="alert">
              Check the public ID or open a saved JSON file. Older releases may no longer be available
              from this host.
            </p>
            <div className="row">
              <Link href="/verify" className="btn ink">
                Verify a file
                <ArrowRight />
              </Link>
              {retry && (
                <button className="btn ghost" type="button" onClick={retry}>
                  Try again
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function Allocation({ r }: { r: Receipt }) {
  const { mission, held, closed } = describe(r);
  const id = useId().replaceAll(":", "");
  const paid = Number((BigInt(r.fees.paid) * 100n) / BigInt(r.fees.funded));
  const rest = closed ? r.fees.refunded : r.fees.held;
  const left = 100 - paid;
  const part = (n: number, label: string, money: string, kind: string) =>
    n > 0 ? (
      <div className={"band-part " + kind} style={{ width: n + "%" }}>
        <span>{label}</span>
        <strong>
          {xlm(money)} <small>XLM</small>
        </strong>
      </div>
    ) : null;
  return (
    <figure className="allocation">
      <figcaption>
        <h2>{mission ? "Flight fee" : "Provider fee"}</h2>
        <span>{xlm(r.fees.funded)} XLM funded</span>
      </figcaption>
      <div className="bands">
        {part(paid, "Paid", r.fees.paid, "settled")}
        {part(left, held ? "Held" : "Returned", rest, closed ? "returned" : "withheld")}
        <svg viewBox="0 0 740 112" preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <clipPath id={id}>
              <rect width={paid * 7.4} height="112" />
            </clipPath>
          </defs>
          <g strokeWidth="1" fill="none" stroke="currentColor">
            {Array.from({ length: 38 }, (_, i) => {
              const t = 4.9 * i;
              return (
                <path
                  key={t}
                  d={
                    "M-5 " +
                    (t - 47) +
                    " C120 " +
                    (t + 51) +
                    " 140 " +
                    (t - 124) +
                    " 283 " +
                    (t - 54) +
                    " S460 " +
                    (t + 75) +
                    " 555 " +
                    (t - 35) +
                    " S650 " +
                    (t - 112) +
                    " 755 " +
                    (t - 36)
                  }
                />
              );
            })}
          </g>
          <g
            stroke="currentColor"
            strokeWidth=".65"
            opacity=".82"
            clipPath={"url(#" + id + ")"}
            fill="none"
          >
            {Array.from({ length: 23 }, (_, i) => {
              const t = 6.1 * i;
              return (
                <path
                  key={t}
                  d={
                    "M-5 " +
                    (t - 32) +
                    " Q116 " +
                    (t - 102) +
                    " 230 " +
                    (t + 6) +
                    " T474 " +
                    (t - 15) +
                    " T755 " +
                    (t + 23)
                  }
                />
              );
            })}
          </g>
        </svg>
      </div>
      <div className="alloc-foot">
        <span>{closed ? "Fee returned at close" : "Released this revision"}</span>
        <strong>{xlm(closed ? r.fees.refunded : r.delta)} XLM</strong>
      </div>
      <Details
        rows={[
          ["Cumulative fee paid", xlm(r.fees.paid) + " XLM"],
          ["Fee held", xlm(r.fees.held) + " XLM"],
          ["Fee returned", xlm(r.fees.refunded) + " XLM"],
        ]}
      />
    </figure>
  );
}
function closeSummary(r: Receipt) {
  const total = xlm(returnedAmount(r));
  const paid = xlm(r.fees.paid);
  if (r.principal)
    return `The closing balances show ${xlm(r.principal.paid)} XLM paid to beneficiaries and ${paid} XLM paid to the provider. The sponsor recovered ${total} XLM (${returnBreakdown(r)}).`;
  if (r.fees.paid === "0")
    return `The sponsor recovered the full ${total} XLM fee reserve. No fee was paid.`;
  if (r.agreement.kind === "mission")
    return `The operator kept the ${paid} XLM delivery fee. The sponsor recovered ${total} XLM at close.`;
  return `The provider kept ${paid} XLM in fees. The sponsor recovered ${total} XLM at close.`;
}

function NextStep({ r, historical, fromFile }: { r: Receipt; historical: boolean; fromFile: boolean }) {
  const { mission, closed, held } = describe(r);
  const end = mediumDate(r.agreement.claimEnd);
  const snapshot = fromFile && held;
  let text: string;
  if (closed) text = closeSummary(r);
  else if (!held) text = "The full fee has been released. No fee remains to claim.";
  else if (snapshot) {
    text = mission
      ? `A signed handoff earns 75 XLM. The 25 XLM bonus requires all 16 samples to pass. The agreement allows a refund of unused fees after ${end}.`
      : `Each distinct payment can earn 1 XLM. The agreement requires transfers before ${mediumDate(r.agreement.workEnd)} and proof before ${end}. Closing returns any unused reserve to the sponsor.`;
  } else {
    text = mission
      ? `A signed handoff earns 75 XLM. The 25 XLM bonus requires all samples to pass, and a recorded flight cannot be changed. The sponsor can recover the balance after ${end}.`
      : `Each distinct payment can earn 1 XLM. Complete transfers before ${mediumDate(r.agreement.workEnd)}. File proof before ${end}. Any unused reserve goes back to the sponsor at close.`;
  }
  return (
    <div className="next-step">
      <h3>
        {historical || snapshot
          ? "Terms at this revision"
          : held
            ? "Why funds are held"
            : "What changed"}
      </h3>
      <p>{text}</p>
    </div>
  );
}
export function localReceiptLink(hostname: string) {
  return /^(?:localhost|(?:[a-z0-9-]+\.)+localhost|127(?:\.\d{1,3}){3}|\[::1\])\.?$/i.test(hostname);
}
export function receiptSharing({
  preview,
  local,
  complete,
  hasManifest,
}: {
  preview: boolean;
  local: boolean;
  complete: boolean;
  hasManifest: boolean;
}) {
  return {
    title: preview ? "Share preview receipt" : local ? "Share local receipt" : "Share public receipt",
    label: preview ? "Preview link" : local ? "Local link" : "Public link",
    access: preview
      ? "Only people with Vercel access to this protected preview can open the link."
      : local
        ? "This link opens on this device. Share the files to review it elsewhere."
        : "Anyone with this link can open the receipt.",
    receipt: complete
      ? "For a portable copy, close this panel and choose Download JSON below Settlement checks."
      : "Download JSON is disabled until all revisions load. If history stays unavailable, ask the issuer for the complete archive.",
    manifest: hasManifest
      ? "Choose Download release manifest at the bottom of the receipt and verify its digest independently."
      : "This site has no matching release manifest. Obtain one from a trusted source.",
  };
}
function Share({
  r,
  sharing,
  close,
}: {
  r: Receipt;
  sharing: ReturnType<typeof receiptSharing>;
  close: () => void;
}) {
  const [copied, set] = useState(false);
  const [manual, reveal] = useState(false);
  const fallback = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (manual) fallback.current?.focus();
  }, [manual]);
  const url = typeof window === "undefined" ? "" : window.location.origin + "/r/" + r.publicId;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      reveal(false);
      set(true);
    } catch {
      set(false);
      if (manual) fallback.current?.focus();
      else reveal(true);
    }
  };
  const rehearsal = r.agreement.network === "local";
  return (
    <Drawer
      open
      title={sharing.title}
      onClose={close}
      footer={
        <button type="button" className="btn primary" onClick={copy}>
          {copied ? (
            <>
              <Check />
              Link copied
            </>
          ) : (
            <>
              <Link2 />
              Copy {sharing.label.toLowerCase()}
            </>
          )}
        </button>
      }
    >
      <div className="stack">
        <p>
          {sharing.access} The receipt shows amounts, agreement terms and any claim proofs. Private
          evidence stays in your workspace.
        </p>
        <p>
          {sharing.receipt} {sharing.manifest}
        </p>
        <p className="muted">
          {rehearsal
            ? "This rehearsal uses a local ledger. You can check the file offline."
            : "Stellar transactions can reveal addresses, amounts and times, including the recipient of an individual transfer."}
        </p>
        {manual && (
          <input
            ref={fallback}
            className="share-url"
            aria-label={sharing.label}
            readOnly
            value={url}
            onFocus={(e) => e.target.select()}
          />
        )}
        <span role="status" className="sr-only">
          {copied ? `${sharing.label} copied` : manual ? "Copy the selected link manually." : ""}
        </span>
      </div>
    </Drawer>
  );
}

type StatementProps = Props & {
  archive: ReceiptArchive;
  head?: Receipt;
  headUnavailable?: boolean;
  refresh?: () => void;
  imported?: boolean;
  samplePath?: string;
  headingRef?: Ref<HTMLHeadingElement>;
  loadingHistory?: boolean;
};
export function Statement({
  archive,
  pin,
  head,
  headUnavailable = false,
  refresh,
  imported = false,
  samplePath,
  headingRef,
  loadingHistory = false,
}: StatementProps) {
  const [share, setShare] = useState(false);
  const warningId = useId();
  const { receipt: r, history } = archive;
  const a = r.agreement;
  const { mission, sourceName, local, network, held, closed, title, heading, explanation, detail } =
    describe(r);
  const latest = head && head.revision > r.revision ? head : null;
  const completeness = r.revision === history.length + 1;
  const fromFile = imported && !samplePath;
  const matchingPin = pin && trusted(r, pin) ? pin : null;
  const mismatch = fromFile && !matchingPin;
  const publicPin = !fromFile && matchingPin && !local && r.confirmed ? matchingPin : null;
  const recovery =
    publicPin && !latest && (closed || held)
      ? samplePath && closed
        ? "/recover?example=" + samplePath.split("/").at(-1)
        : !samplePath && !archiveOnly
          ? "/recover?id=" + a.id
          : null
      : null;
  const fileTransactions = fromFile && !mismatch && !local && completeness;
  const sharing = imported
    ? null
    : receiptSharing({
        preview: protectedPreview(),
        local: local || (typeof window !== "undefined" && localReceiptLink(window.location.hostname)),
        complete: completeness,
        hasManifest: !!matchingPin,
      });
  const Icon = held ? Pause : closed ? RotateCcw : Check;
  const historyRows = [r, ...history];
  const earlier = closed && history[0]?.action === "claim" ? history[0] : undefined;
  const evidence = earlier?.evidence ?? r.evidence;
  return (
    <article className="paper statement">
      <div className="crumb">
        <Link href={samplePath ? "/examples" : imported ? "/verify" : "/receipts"}>
          {samplePath ? "Testnet examples" : imported ? "Verification" : "Receipts"}
        </Link>
        <span>/</span>
        <strong>
          {title} {a.id.slice(0, 6).toUpperCase()}
        </strong>
        <span className="rev">
          Revision {r.revision} · {network}
        </span>
      </div>
      {latest && (
        <p className="superseded" role="status">
          {local || samplePath
            ? "This is a historical receipt."
            : "The host lists this as a historical receipt."}{" "}
          <strong>
            Superseded by revision {latest.revision} ·{" "}
            {latest.action === "close"
              ? xlm(returnedAmount(latest)) + " XLM returned"
              : xlm(latest.fees.paid) + " XLM in fees paid to date"}
          </strong>
          <Link className="inline-link" href={samplePath ?? "/r/" + latest.publicId}>
            See revision {latest.revision}
            <ArrowRight size={16} />
          </Link>
        </p>
      )}
      {publicPin && (
        <p className="receipt-origin" id={warningId}>
          {samplePath && <strong>Saved Testnet run.</strong>}
          <LedgerRevision key={r.publicId} pin={publicPin} receipt={r} />
        </p>
      )}
      {fromFile && (
        <p className="superseded" id={warningId}>
          {mismatch
            ? `Imported archive. Balances reflect revision ${r.revision}. This release cannot verify them.`
            : `Imported archive. Balances reflect revision ${r.revision}. ${closed && !r.previous ? "Check the settlement" : "Check the proof and settlement"} before relying on them.`}
        </p>
      )}
      <div className="headline">
        <h1
          ref={headingRef}
          tabIndex={headingRef ? -1 : undefined}
          aria-describedby={imported ? warningId : undefined}
        >
          <span className={"seal " + (held ? "held" : closed ? "returned" : "")}>
            <Icon size={36} fill={held ? "currentColor" : "none"} />
          </span>
          {heading}
        </h1>
        <div className="row output-tools">
          {publicPin && r.confirmed && (
            <Transaction hash={r.confirmed.hash} label={closed ? "View refund" : "View fee transfer"} />
          )}
          {sharing && (
            <button
              type="button"
              className="btn ghost"
              aria-haspopup="dialog"
              onClick={() => setShare(true)}
            >
              <Share2 />
              {sharing.title}
            </button>
          )}
          <button
            className="icon-btn"
            type="button"
            aria-label="Print or save PDF"
            title="Print or save PDF"
            onClick={() => window.print()}
          >
            <Printer />
          </button>
        </div>
        <p>{explanation}</p>
        {publicPin && !loadingHistory && (
          <nav aria-label="Receipt sections" className="receipt-jump">
            <a className="inline-link" href="#check">
              Check settlement <ArrowRight aria-hidden size={15} />
            </a>
            <a className="inline-link" href="#transactions">
              Trace funds <ArrowRight aria-hidden size={15} />
            </a>
            {r.previous && history[0] && (
              <Link
                className="inline-link"
                href={samplePath ? samplePath + "?revision=" + history[0].revision : "/r/" + r.previous}
              >
                See revision {history[0].revision} <ArrowUpRight aria-hidden size={15} />
              </Link>
            )}
          </nav>
        )}
      </div>
      <div className="receipt-body">
        <div className="receipt-ledger">
          <Allocation r={r} />
          <NextStep r={r} historical={!!latest} fromFile={fromFile} />
          {(recovery || samplePath) && (
            <div className="receipt-paths">
              {recovery && (
                <Link className="inline-link" href={recovery} prefetch={false}>
                  {closed ? "Recheck the refund" : "Check the refund deadline"}{" "}
                  <ArrowUpRight size={16} aria-hidden />
                </Link>
              )}
              {samplePath && (
                <Link className="inline-link" href={mission ? "/lab" : "/lab?case=payments"}>
                  Try the {mission ? "corridor" : "payment"} rule <ArrowUpRight size={16} aria-hidden />
                </Link>
              )}
            </div>
          )}
          {r.principal && (
            <section className="principal-sheet">
              <h3>Beneficiary funds</h3>
              <p>These transfers are separate from the provider fee.</p>
              <Details
                rows={[
                  ["Funded", xlm(r.principal.funded) + " XLM"],
                  ["Transferred", xlm(r.principal.paid) + " XLM"],
                  ["Available at revision", xlm(r.principal.held) + " XLM"],
                  ["Returned", xlm(r.principal.refunded) + " XLM"],
                ]}
              />
            </section>
          )}
          {a.source === "observer" && (
            <p className="muted">
              Beneficiary funds move outside escrow on this path. Only the provider fee is escrowed.
            </p>
          )}
        </div>
        <div className="receipt-result">
          {loadingHistory ? (
            <p className="row" role="status">
              <Spinner />
              Collecting revision history…
            </p>
          ) : (
            <Checks
              key={String(completeness)}
              receipt={r}
              pin={pin}
              prior={history}
              complete={completeness}
              headUnavailable={headUnavailable}
              reportedHead={
                head ? { source: samplePath ? "archive" : "host", revision: head.revision } : undefined
              }
              imported={fromFile}
              onRefresh={refresh}
            />
          )}
          {!completeness && !loadingHistory && (
            <p className="warn">
              Earlier receipts are missing. The full fee history cannot be checked.
              {fromFile && " Ask the sender for the complete JSON archive."}
            </p>
          )}
          <div className="paper-tools">
            <button
              type="button"
              className="inline-link"
              disabled={!completeness}
              onClick={() => saveFile(archive, "receipt-" + r.publicId)}
            >
              <Download size={17} />
              Download JSON
            </button>
            <button type="button" className="inline-link" onClick={() => window.print()}>
              <Printer size={17} />
              Print or save PDF
            </button>
          </div>
        </div>
      </div>
      <div className="disclosure">
        <LockKeyhole size={19} />
        <p>
          {mission
            ? "The receipt omits flight coordinates, sample details and site identities."
            : "The receipt JSON omits the roster and invoice mapping."}
          {local
            ? " This is a local rehearsal."
            : mission
              ? " Stellar shows addresses, amounts and timing."
              : " Stellar shows addresses, amounts and timing. Paid tickets can be linked to their recipients."}
        </p>
      </div>
      {matchingPin && (publicPin || fileTransactions) && (
        <LedgerEvidence
          pin={matchingPin}
          receipt={r}
          history={history}
          saved={!!samplePath}
          fromFile={fromFile}
        />
      )}
      <div className="receipt-body technical">
        <section>
          <h2>Evidence</h2>
          <h3>{closed ? "Deadline close" : sourceName}</h3>
          <p>{detail}</p>
          {earlier && <p>Revision {earlier.revision} contains the most recent claim and its proof.</p>}
          <Details
            rows={[
              ["Policy", (mission ? "Delivery corridor" : "Distinct payments") + " v" + r.version],
              evidence ? ["Proof system", "Groth16 · test setup"] : null,
              evidence
                ? [earlier ? "Prior observation" : "Observed", mediumDate(evidence.observedAt)]
                : null,
              evidence
                ? [
                    earlier ? "Prior evidence root" : "Evidence root",
                    <CopyValue
                      key="root"
                      value={evidence.root}
                      label={earlier ? "prior evidence root" : "evidence root"}
                    />,
                  ]
                : null,
              ["Policy root", <CopyValue key="rule" value={a.policyRoot} label="policy root" />],
              [
                closed ? "Agreed verifier" : "Verifier",
                <CopyValue key="verifier" value={a.verifier} label="verifier address" />,
              ],
              ["Verification key hash", <CopyValue key="hash" value={r.keyHash} label="key hash" />],
            ]}
          />
        </section>
        <section>
          <h2>Settlement</h2>
          <Details
            rows={[
              ["Recorded", mediumDate(r.settledAt)],
              ["Receipt", <CopyValue key="public" value={r.publicId} label="public ID" />],
              ["Agreement", <CopyValue key="id" value={a.id} label="agreement ID" />],
              ["Core contract", <CopyValue key="core" value={a.core} label="core contract" />],
              [closed ? "Agreed source" : "Source", sourceName],
              ["Action", r.action === "claim" ? "Claim" : "Close"],
              r.confirmed
                ? [
                    fromFile ? "Transaction in file" : "Transaction",
                    mismatch ? (
                      <CopyValue key="tx" value={r.confirmed.hash} label="transaction ID from file" />
                    ) : (
                      <Transaction hash={r.confirmed.hash} key="tx" />
                    ),
                  ]
                : null,
              r.confirmed
                ? ["Ledger and event", r.confirmed.ledger + " · " + r.confirmed.eventIndex]
                : null,
              ["Work deadline", mediumDate(a.workEnd)],
              ["Claim deadline", mediumDate(a.claimEnd)],
              ["Deployment", <CopyValue key="epoch" value={a.epoch} label="epoch" />],
              matchingPin
                ? ["Manifest SHA-256", <ManifestDigest key="digest" pin={matchingPin} />]
                : null,
            ]}
          />
        </section>
      </div>
      {r.revision > 1 && (
        <section className="revision-log">
          <h2>Revision history</h2>
          {fileTransactions && (
            <p className="muted fine">
              Links open the transaction IDs in this file on Stellar Expert. Ledger confirmation requires
              a match for every revision.
            </p>
          )}
          {historyRows.map((item) => (
            <div className="revision" key={item.publicId}>
              {fileTransactions && item.confirmed ? (
                <Transaction hash={item.confirmed.hash} label={`Revision ${item.revision}`} />
              ) : fromFile || item === r ? (
                <strong>Revision {item.revision}</strong>
              ) : (
                <Link
                  className="inline-link"
                  href={samplePath ? samplePath + "?revision=" + item.revision : "/r/" + item.publicId}
                >
                  Revision {item.revision}
                  <span className="sr-only">
                    , {title} at {mediumDate(item.settledAt)}
                  </span>
                  <ArrowUpRight size={16} />
                </Link>
              )}
              <span>{mediumDate(item.settledAt)}</span>
              <strong>
                {item.action === "close"
                  ? xlm(returnedAmount(item)) + " XLM returned"
                  : xlm(item.delta) + " XLM released"}
              </strong>
            </div>
          ))}
          {completeness && (!imported || samplePath) && r.previous && (
            <Link
              className="inline-link revision-compare"
              prefetch={false}
              href={`/receipts/compare?ids=${r.previous},${r.publicId}`}
            >
              Compare with the previous revision <ArrowUpRight size={16} />
            </Link>
          )}
          {!completeness && !imported && r.previous && (
            <Link className="inline-link" href={"/r/" + r.previous}>
              Previous revision
            </Link>
          )}
        </section>
      )}
      <div className="paper-foot">
        {(!imported || samplePath) && (
          <Link className="inline-link" href={`/receipts/compare?first=${r.publicId}`} prefetch={false}>
            Compare with another receipt <ArrowUpRight size={16} />
          </Link>
        )}
        <Link href="/docs#verification" className="inline-link">
          {mismatch ? "How to verify with the CLI" : "How to verify with the SDK"}
          <ArrowUpRight size={16} />
        </Link>
        {matchingPin && <DownloadPin pin={matchingPin} />}
      </div>
      {share && sharing && <Share r={r} sharing={sharing} close={() => setShare(false)} />}
    </article>
  );
}
