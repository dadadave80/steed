"use client";
import { type Kind, xlm } from "@steed/schema";
import {
  ArrowRight,
  ArrowUpRight,
  ChevronRight,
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
import { ExhibitViewer } from "./exhibit-viewer";
import { type DeskRun, runLink, useList, useWorkspace } from "./workspace";
import "./exhibits.css";

const stories = {
  mission: {
    title: "Bay delivery",
    story: "A drone delivers a parcel across San Francisco Bay.",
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
function details(run: DeskRun) {
  const s = run.state;
  if (!s) return "Checking funding on Stellar…";
  if (s.stage === "returned") return xlm(s.fees.refunded) + " XLM returned";
  if (s.stage === "revoked") return "Authority revoked";
  if (s.stage === "executing") return s.mission ? "Simulated flight underway" : "Processing payments";
  if (s.stage === "provable") return "Evidence ready to prove";
  return (
    xlm(s.fees.paid) + " XLM paid" + (s.fees.held !== "0" ? " · " + xlm(s.fees.held) + " held" : "")
  );
}
function Story({ kind, run, desk }: { kind: Kind; run?: DeskRun; desk: boolean }) {
  const entry = stories[kind];
  const flying = kind === "mission";
  const s = run?.state;
  const link = run ? runLink(run) : entry.href;
  return (
    <section className="exhibit">
      <motion.div
        className="product-object"
        initial={{ y: 12, opacity: 0.88 }}
        animate={{ y: 0, opacity: 1 }}
        transition={{ ease: [0.2, 0.72, 0.16, 1], duration: 0.8, delay: flying ? 0 : 0.06 }}
      >
        <Link tabIndex={-1} aria-hidden href={link}>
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
              ? details(run)
              : desk
                ? flying
                  ? "Simulated flight · 100 XLM reserve"
                  : "Four stipends · 40 XLM + 4 XLM fees"
                : flying
                  ? "The parcel arrived. Why hold back 25 XLM?"
                  : "Four bills. Did everyone get paid?"}
          </p>
        </div>
        <div className="exhibit-actions">
          <Link className={"btn " + (flying ? "primary" : "ghost")} href={link}>
            {run
              ? run.terminal
                ? "View case"
                : "Resume"
              : archiveOnly
                ? flying
                  ? "Explore the flight"
                  : "Trace payments"
                : entry.action}
            <ArrowRight />
          </Link>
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
  const { network, offline, retry, session } = useWorkspace();
  const data = useList();
  const runs = desk ? (data.data ?? []).filter((r) => r.state || !r.terminal) : [];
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
                  {archiveOnly
                    ? "Review the two saved Testnet cases. New funding is disabled in this preview."
                    : session && data.isLoading
                      ? "Loading your workspace…"
                      : runs.length
                        ? "Resume a case or fund a new agreement."
                        : "No runs yet. Choose a case to review the terms."}
                </p>
              </div>
              <Link className="inline-link" href="/receipts">
                Your receipts
                <ArrowUpRight size={17} />
              </Link>
            </div>
          ) : (
            <div className="hall-title">
              <h1>Settlement for autonomous work</h1>
              <p>
                {archiveOnly
                  ? "Explore two saved Stellar Testnet runs. Verify what each operator earned."
                  : "Set the terms. Prove what happened. Pay the earned fee on Stellar."}
              </p>
            </div>
          )}
          <div className="pair">
            <Story kind="mission" run={mission} desk={desk} />
            <Story kind="payments" run={payment} desk={desk} />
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
              <span>{details(r)}</span>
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
