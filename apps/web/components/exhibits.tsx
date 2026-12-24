"use client";
import { type Kind, xlm } from "@steed/schema";
import {
  ArrowRight,
  ArrowUpRight,
  ChevronRight,
  Fingerprint,
  FileCheck2,
  FileSearch,
  ScanLine,
  ShieldCheck,
  Wallet,
} from "lucide-react";
import { motion } from "motion/react";
import Image from "next/image";
import Link from "next/link";
import { archiveOnly } from "../lib/mode";
import { returnedAmount } from "../lib/receipts";
import { ExhibitViewer } from "./exhibit-viewer";
import { StartRecovery } from "./start-recovery";
import { type DeskRun, runLink, useList, useWorkspace } from "./workspace";
import "./exhibits.css";

const stories = {
  mission: {
    title: "Bay delivery",
    story: "A simulated drone carries a parcel across San Francisco Bay.",
    action: "Dispatch a drone",
    href: "/missions",
    asset: "dispatch",
    alt: "A Steed drone carrying a parcel above port cranes and a marked flight corridor",
  },
  payments: {
    title: "Stipend payments",
    story: "An agent bills for four transfers. Two point to the same payment.",
    action: "Run payment agent",
    href: "/payments",
    asset: "disbursement",
    alt: "A thermal printer routing two invoice lines to the same payment terminal",
  },
} as const;
// The list contains the last committed state. Open the case to reconcile any in-flight claim.
function filingEnded(run: DeskRun, now: number) {
  return !run.terminal && !!run.state && now >= run.state.agreement.claimEnd;
}
function details(run: DeskRun, now: number) {
  const s = run.state;
  if (!s) return "Checking funding on Stellar…";
  if (s.stage === "returned") return xlm(returnedAmount(s)) + " XLM returned";
  if (filingEnded(run, now)) return "Claims closed · Check settlement";
  if (s.stage === "revoked") return "Authority revoked";
  if (s.stage === "executing") return s.mission ? "Simulated flight underway" : "Processing payments";
  if (s.stage === "provable") return "Evidence ready to prove";
  return (
    xlm(s.fees.paid) + " XLM paid" + (s.fees.held !== "0" ? " · " + xlm(s.fees.held) + " held" : "")
  );
}
type StoryMode = "loading" | "review" | "ready";
type StoryProps = { kind: Kind; run?: DeskRun; desk: boolean; mode: StoryMode; now: number };

function Story({ kind, run, desk, mode, now }: StoryProps) {
  const entry = stories[kind];
  const flying = kind === "mission";
  const s = run?.state;
  const link = run ? runLink(run) : entry.href;
  const actionStyle = "btn " + (flying ? "primary" : "ghost");
  const action = () => {
    if (run) return run.terminal ? "View case" : "Resume";
    if (archiveOnly) return flying ? "Explore the flight" : "Trace payments";
    if (mode === "review") return flying ? "Review flight terms" : "Review payment terms";
    return entry.action;
  };
  return (
    <section className="exhibit">
      <motion.div
        className="product-object"
        initial={{ y: 12, opacity: 0.88 }}
        animate={{ y: 0, opacity: 1 }}
        transition={{ ease: [0.2, 0.72, 0.16, 1], duration: 0.8, delay: flying ? 0 : 0.06 }}
      >
        <span className="object-label">{flying ? "01 / Physical" : "02 / Digital"}</span>
        <Link tabIndex={-1} aria-hidden inert={mode === "loading"} href={link}>
          <Image
            width={1200}
            height={900}
            unoptimized
            priority
            draggable={false}
            src={"/exhibits/" + entry.asset + ".webp"}
            alt={entry.alt}
          />
        </Link>
        <ExhibitViewer asset={entry.asset} />
      </motion.div>
      <div className="exhibit-copy">
        <div>
          <h2>{s ? s.reference : entry.title}</h2>
          <p>
            {run
              ? details(run, now)
              : desk
                ? flying
                  ? "Simulated flight · 100 XLM reserve"
                  : "Four stipends · 40 XLM + 4 XLM fees"
                : flying
                  ? "A simulated flight earns 75 XLM. Why hold back 25?"
                  : "Four invoice lines, three transfers. What earns the last fee?"}
          </p>
        </div>
        <div className="exhibit-actions">
          {mode === "loading" ? (
            <button type="button" disabled className={actionStyle}>
              {flying ? "Loading mission…" : "Loading payments…"}
            </button>
          ) : (
            <Link className={actionStyle} href={link}>
              {action()}
              <ArrowRight />
            </Link>
          )}
          {!run && !desk && (
            <Link
              href={flying ? "/examples/delivery?revision=1" : "/examples/payments?revision=1"}
              className="story-saved"
            >
              <span>{flying ? "Flight receipt" : "Payment receipt"}</span>
              <ArrowUpRight size={16} aria-hidden />
            </Link>
          )}
          {run && (
            <Link href={entry.href} className="text-btn">
              New run
            </Link>
          )}
        </div>
      </div>
    </section>
  );
}
export function Exhibits({ desk = false }: { desk?: boolean }) {
  const workspace = useWorkspace();
  const list = useList();
  // A successful poll refreshes this timestamp even when all balances stayed the same.
  const asOf = desk && list.dataUpdatedAt && workspace.network ? workspace.clock() : 0;
  return <ExhibitHall desk={desk} workspace={workspace} list={list} asOf={asOf} />;
}

type HallProps = {
  asOf?: number;
  desk: boolean;
  workspace: Pick<ReturnType<typeof useWorkspace>, "network" | "offline" | "retry" | "session">;
  list: Pick<
    ReturnType<typeof useList>,
    "data" | "isError" | "isFetching" | "isPaused" | "errorUpdatedAt" | "refetch"
  >;
};

export function ExhibitHall({ desk, workspace, list, asOf = 0 }: HallProps) {
  const { network, offline, retry, session } = workspace;
  const active = desk && !archiveOnly;
  const runs = active && session ? (list.data ?? []).filter((r) => r.state || !r.terminal) : [];
  // A retry with no cached data returns to pending until it succeeds or fails.
  const failed = active && !!session && (list.isError || (!list.data && list.errorUpdatedAt > 0));
  const paused = active && !!session && list.isPaused;
  const waiting = active && (session === undefined || (!!session && !list.data && !failed && !paused));
  const retrying = failed && list.isFetching;
  const mode = waiting ? "loading" : failed || paused ? "review" : "ready";
  const now = offline || failed || paused ? 0 : asOf;
  const message = () => {
    if (archiveOnly) return "Review saved Testnet runs here. Start a new delivery from your terminal.";
    if (waiting) return "Loading your workspace…";
    if (paused)
      return runs.length
        ? "Waiting for a connection. These runs may be out of date."
        : "Your runs will load when you reconnect.";
    if (retrying)
      return runs.length
        ? "Refreshing runs. These details may be out of date."
        : "Trying to load your runs again…";
    if (failed)
      return runs.length
        ? "We couldn’t refresh your runs. These details may be out of date."
        : "We couldn’t load your runs. Check again before starting a new one.";
    if (!session) return "Choose a case to review the terms.";
    if (runs.some((run) => filingEnded(run, now)))
      return "Open the case with closed claims to check for a refund.";
    return runs.length
      ? "Resume a case or fund a new agreement."
      : "No runs yet. Choose a case to review the terms.";
  };
  const mission = runs.find((r) => r.kind === "mission");
  const payment = runs.find((r) => r.kind === "payments");
  const receiptIds = runs.flatMap((r) => r.state?.receipts.at(-1)?.publicId ?? []).slice(0, 2);
  const recent = [...runs].filter((r) => r.runId !== mission?.runId && r.runId !== payment?.runId);
  return (
    <>
      <div className="hall">
        <div className="hall-content">
          {desk ? (
            <div className="hall-title in-desk">
              <div>
                <h1>Execution desk</h1>
                <p>
                  <span
                    role={failed && !retrying ? "alert" : "status"}
                    className={failed || paused ? "warn" : undefined}
                  >
                    {message()}
                  </span>
                  {failed && !paused && (
                    <>
                      {" "}
                      <button
                        type="button"
                        className="text-btn min-h-11"
                        aria-disabled={retrying}
                        onClick={() => {
                          if (!retrying) void list.refetch({ cancelRefetch: false });
                        }}
                      >
                        Retry loading runs
                      </button>
                    </>
                  )}
                </p>
              </div>
              <Link className="inline-link" href={archiveOnly ? "/docs#fresh-delivery" : "/receipts"}>
                {archiveOnly ? "Run a fresh delivery" : "Your receipts"}
                <ArrowUpRight size={17} />
              </Link>
            </div>
          ) : (
            <div className="hall-title">
              <h1>Pay for work you can prove.</h1>
              <p>
                Steed holds funds on Stellar and pays operators and AI agents when the evidence meets
                your terms.
              </p>
            </div>
          )}
          {desk && <StartRecovery />}
          <div className="pair">
            <Story kind="mission" run={mission} desk={desk} mode={mode} now={now} />
            <Story kind="payments" run={payment} desk={desk} mode={mode} now={now} />
          </div>
        </div>
        <div className="hall-edge">
          <div>
            <div className="process">
              <span>
                <ScanLine />
                Evidence
              </span>
              <ChevronRight />
              <span>
                <ShieldCheck />
                Proof
              </span>
              <ChevronRight />
              <span>
                <Wallet />
                Settlement
              </span>
            </div>
            <div className="hall-links">
              {desk && receiptIds.length >= 2 ? (
                <Link href={"/receipts/compare?ids=" + receiptIds.join(",")}>
                  <FileSearch />
                  Compare receipts
                </Link>
              ) : (
                <Link href="/verify">
                  <FileCheck2 />
                  Verify receipt
                </Link>
              )}
              {archiveOnly ? (
                <Link href="/docs#fresh-delivery">
                  Run a fresh delivery <ArrowUpRight aria-hidden />
                </Link>
              ) : (
                <Link href="/lab">
                  <Fingerprint aria-hidden />
                  Test a payout
                </Link>
              )}
              <Link href="/examples">
                Testnet examples
                <ArrowUpRight />
              </Link>
            </div>
          </div>
        </div>
      </div>
      {offline && (
        <p className="offline-strip" role="alert">
          The settlement service is offline.{" "}
          <button className="text-btn" type="button" onClick={retry}>
            Reconnect
          </button>
        </p>
      )}
      {desk && recent.length > 0 && (
        <section className="recent">
          <h2>Earlier runs</h2>
          {recent.map((r) => (
            <Link key={r.runId} href={runLink(r)}>
              <span>{r.state?.reference ?? stories[r.kind].title}</span>
              <span>{details(r, now)}</span>
              <ArrowUpRight size={19} />
            </Link>
          ))}
        </section>
      )}
      {desk && network?.network === "local" && (
        <p className="offline-strip muted">
          Local rehearsal uses the Soroban host with simulated transaction authorization. No Testnet
          funds move.
        </p>
      )}
    </>
  );
}
