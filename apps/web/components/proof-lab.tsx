"use client";
import type { Policy, ProofBundle } from "@steed/prover/signals";
import { entitlement, feeCap, TERMS, xlm } from "@steed/schema";
import {
  ArrowRight,
  Check,
  Download,
  Fingerprint,
  Minus,
  Plane,
  RotateCcw,
  Send,
  ShieldCheck,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { archiveOnly, protectedPreview } from "../lib/mode";
import { changedOutcome, distances, type Experiment, labRequest, projection } from "../lib/proof-lab";
import { Spinner, useInteractive } from "./parts";
import "./proof-lab.css";

const x = (index: number) => 32 + index * 42;
const y = (metres: number) => 226 - metres * 1.98;
const selected = TERMS.deviationIndex - 1;
function FlightPlot({ metres }: { metres: number }) {
  const points = distances(metres);
  const line = points.map((value, i) => x(i) + "," + y(value)).join(" ");
  const limit = y(TERMS.tolerance);
  return (
    <figure className="lab-plot">
      <figcaption>
        <span>Distance from each checkpoint</span>
        <span>16 samples · 30 s apart</span>
      </figcaption>
      <svg
        viewBox="0 0 690 268"
        role="img"
        aria-label={
          "Sample 11 is " +
          metres +
          " metres from its checkpoint. All other samples are within ten metres."
        }
      >
        <defs>
          <linearGradient id="lab-light" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="currentColor" stopOpacity=".36" />
            <stop offset="1" stopColor="currentColor" stopOpacity=".02" />
          </linearGradient>
          <pattern
            id="lab-hatch"
            width="8"
            height="8"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <path d="M0 0v8" stroke="#d3bca1" strokeWidth="1.5" opacity=".16" />
          </pattern>
        </defs>
        <rect x="32" width="630" y={y(100)} height={limit - y(100)} fill="url(#lab-hatch)" />
        {[0, 25, 75, 100].map((v) => (
          <path key={v} stroke="#414643" d={"M32 " + y(v) + "h630"} />
        ))}
        <path stroke="#c0c6bc" strokeDasharray="4 6" d={"M32 " + limit + "h630"} />
        <text x="42" y={limit - 10} fill="#e6e5d9">
          50 m limit
        </text>
        {points.map((_, i) => (
          <g key={x(i)}>
            <path
              d={"M" + x(i) + " 28V226"}
              stroke={i === selected ? "currentColor" : "#383e3a"}
              strokeDasharray={i === selected ? "3 3" : undefined}
            />
            <text
              textAnchor="middle"
              fill={i === selected ? "currentColor" : "#a1aca4"}
              x={x(i)}
              y={252}
            >
              {String(i + 1).padStart(2, "0")}
            </text>
          </g>
        ))}
        <polygon points={"32,226 " + line + " 662,226"} fill="url(#lab-light)" />
        <polyline
          fill="none"
          stroke="currentColor"
          strokeWidth="2.6"
          points={line}
          strokeLinejoin="round"
        />
        {points.map((value, i) => (
          <circle
            cx={x(i)}
            cy={y(value)}
            key={x(i)}
            r={i === selected ? 7 : 4}
            fill={i === selected ? "currentColor" : "#171c19"}
            stroke="currentColor"
            strokeWidth="2"
          />
        ))}
        <circle cx={x(selected)} cy={y(metres)} r="15" fill="none" stroke="currentColor" opacity=".55" />
        <text x={x(selected) + 23} y={y(metres) - 5} className="lab-cursor" fill="currentColor">
          {metres} m
        </text>
      </svg>
    </figure>
  );
}
function Tickets({
  confirmed,
  change,
}: {
  confirmed: readonly boolean[];
  change: (value: boolean[]) => void;
}) {
  const ready = useInteractive();
  return (
    <fieldset className="lab-tickets" disabled={!ready}>
      <legend>Which transfers have evidence?</legend>
      {confirmed.map((active, i) => (
        <button
          type="button"
          key={"ticket-" + x(i)}
          aria-pressed={active}
          onClick={() => change(confirmed.map((entry, j) => (j === i ? !entry : entry)))}
        >
          <span className="lab-ticket-icon" aria-hidden>
            {active ? <Check size={17} /> : <Minus size={17} />}
          </span>
          <strong>Ticket 0{i + 1}</strong>
          <span>10 XLM</span>
          <span>{active ? "Recorded" : "Missing"}</span>
        </button>
      ))}
    </fieldset>
  );
}

type Finished = { bundle: ProofBundle; total: number; changed: string };
function downloadProof(bundle: ProofBundle) {
  const link = document.createElement("a");
  const body = JSON.stringify({ format: "steed-lab-proof-v1", synthetic: true, bundle }, null, 2);
  const url = URL.createObjectURL(new Blob([body], { type: "application/json" }));
  link.href = url;
  link.download = "steed-lab-" + bundle.policy + "-proof.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ProofLab({ policy }: { policy: Policy }) {
  const ready = useInteractive();
  const flight = policy === "mission";
  const [metres, setMetres] = useState(51);
  const [tickets, setTickets] = useState([true, true, true, false]);
  const [status, setStatus] = useState("");
  const [finished, setFinished] = useState<Finished>();
  const [issue, setIssue] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      active.current?.abort();
    },
    [],
  );
  function clear() {
    active.current?.abort();
    active.current = null;
    setStatus("");
    setFinished(undefined);
    setIssue(false);
  }
  function adjust(n: number) {
    if (n === metres) return;
    clear();
    setMetres(n);
  }
  const input: Experiment = flight
    ? { policy: "mission", metres }
    : { policy: "payments", confirmed: tickets };
  const { fee, held, result } = projection(input);
  const link = flight
    ? held
      ? "/examples/delivery?revision=1"
      : "/examples/clean"
    : result === 4
      ? "/examples/payments"
      : "/examples/payments?revision=1";
  const expanded = Number(held) > 0;
  const note = flight
    ? expanded
      ? "One sample exceeds the limit by " +
        (metres - TERMS.tolerance) +
        " m. The route bonus stays in escrow."
      : "All 16 samples meet the limit. The operator earns the full route bonus."
    : result + " of 4 distinct tickets match. Each earns 1 XLM in fees.";
  async function prove() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setStatus("Loading proof tools…");
    setFinished(undefined);
    setIssue(false);
    try {
      const started = performance.now();
      const [{ proveInWorker, verifyInWorker }, { proofInputs }] = await Promise.all([
        import("@steed/prover-worker"),
        import("@steed/prover"),
      ]);
      if (signal.aborted) return;
      const request = labRequest(input);
      const expected = proofInputs(request);
      const options = {
        manifestSha256: process.env.NEXT_PUBLIC_PROOFS_HASH!,
        protectedPreview: protectedPreview(),
        splitLargeAssets: process.env.NEXT_PUBLIC_SPLIT_PROOFS === "1",
        signal,
      };
      const bundle = await proveInWorker(request, {
        ...options,
        onProgress: ({ phase, loaded, total }) => {
          if (signal.aborted) return;
          if (phase === "loading")
            setStatus(
              "Loading proof tools" + (total ? " · " + Math.floor((loaded * 100) / total) + "%" : "…"),
            );
          if (phase === "proving") setStatus("Generating proof…");
          if (phase === "verifying") setStatus("Checking proof…");
        },
      });
      if (signal.aborted) return;
      if (
        bundle.policy !== policy ||
        bundle.publicSignals[0] !== String(result) ||
        !bundle.publicSignals.every((value, i) => expected.publicSignals[i] === value)
      )
        throw Error("Unexpected proof statement");
      setStatus("Checking an altered fee…");
      const altered = changedOutcome(bundle);
      const invalid = await verifyInWorker(altered, options);
      if (signal.aborted) return;
      if (invalid || !(await verifyInWorker(bundle, options))) throw Error("Unexpected proof result");
      if (!signal.aborted)
        setFinished({
          bundle,
          total: Math.round(performance.now() - started),
          changed: xlm(entitlement(policy, Number(altered.publicSignals[0]))),
        });
    } catch {
      if (!signal.aborted) setIssue(true);
    } finally {
      if (!signal.aborted) {
        active.current = null;
        setStatus("");
      }
    }
  }

  return (
    <div className="proof-lab" data-held={expanded}>
      <div className="lab-heading">
        <div>
          <p className="lab-tag">
            <Fingerprint size={16} aria-hidden /> Proof lab
          </p>
          <h1>{flight ? "What’s one metre worth?" : "Which tickets earn a fee?"}</h1>
          <p>
            {flight
              ? "Move one flight sample across the 50 m limit. Prove what the operator earned."
              : "Change the records for four payments. Prove how much the agent earned."}
          </p>
        </div>
        <nav className="lab-switch" aria-label="Lab experiment">
          <Link href="/lab" aria-current={flight ? "page" : undefined}>
            <Plane size={16} aria-hidden />
            Flight
          </Link>
          <Link href="/lab?case=payments" aria-current={flight ? undefined : "page"}>
            <Send size={16} aria-hidden />
            Payments
          </Link>
        </nav>
      </div>
      <div className="lab-bench">
        <section aria-label="Edit the evidence" className="lab-scene">
          {flight ? (
            <>
              <FlightPlot metres={metres} />
              <div className="lab-control">
                <label htmlFor="lab-slider">
                  Sample 11 <span>· 05:00</span>
                </label>
                <output htmlFor="lab-slider">{metres} m</output>
              </div>
              <input
                id="lab-slider"
                disabled={!ready}
                type="range"
                min={0}
                max={100}
                step={1}
                aria-label="Distance at sample 11"
                aria-valuetext={metres + " metres"}
                value={metres}
                onChange={(e) => adjust(e.currentTarget.valueAsNumber)}
              />
              <div className="lab-presets">
                {[0, 50, 51, 75].map((v) => (
                  <button
                    type="button"
                    disabled={!ready}
                    key={v}
                    onClick={() => adjust(v)}
                    aria-pressed={metres === v}
                  >
                    {v} m
                  </button>
                ))}
              </div>
            </>
          ) : (
            <Tickets
              confirmed={tickets}
              change={(arr) => {
                clear();
                setTickets(arr);
              }}
            />
          )}
          <p className="lab-caption">
            {flight
              ? "Assumes a signed handoff worth 75 XLM. Only the sixteen measurements count toward the 25 XLM bonus."
              : "Each row represents a different ticket. Repeating an invoice line cannot create another confirmed transfer. The 40 XLM principal is separate from the fee."}
          </p>
        </section>
        <section className="lab-result" aria-labelledby="lab-title">
          <h2 className="lab-tag" id="lab-title">
            Projected fee
          </h2>
          <div aria-live="polite" aria-atomic="true">
            <div className="lab-output">
              {xlm(fee)} <span>of {xlm(feeCap(policy))} XLM</span>
            </div>
            <div className="lab-balance" aria-hidden>
              <span style={{ width: Number((fee * 100n) / feeCap(policy)) + "%" }} />
            </div>
            <div className="lab-split">
              <span>{xlm(fee)} earned</span>
              <span>{xlm(held)} held</span>
            </div>
            <p className="lab-note">{note}</p>
          </div>
          {finished ? (
            <div className="lab-done" role="status">
              <strong>
                <ShieldCheck aria-hidden size={21} />
                Proof verified
              </strong>
              <p>
                The verifier accepted {xlm(fee)} XLM and rejected the same proof with the outcome changed
                to {finished.changed} XLM.
              </p>
              <span>{(finished.total / 1000).toFixed(2)} s in this browser</span>
            </div>
          ) : (
            <p className="lab-boundary">
              Generate a proof, then test it against an altered fee. Synthetic data stays on this device.
              No funds move.
            </p>
          )}
          {issue && (
            <p className="lab-error" role="alert">
              The browser couldn’t confirm both checks. Reconnect and retry, or open a saved example.
            </p>
          )}
          {status ? (
            <>
              <p role="status" className="lab-progress">
                <Spinner />
                {status}
              </p>
              <button type="button" className="btn secondary" onClick={clear}>
                Cancel
              </button>
            </>
          ) : finished ? (
            <div className="lab-actions">
              <button
                type="button"
                className="btn secondary"
                onClick={() => downloadProof(finished.bundle)}
              >
                <Download aria-hidden size={16} />
                Save lab proof
              </button>
              <button type="button" className="btn ghost" onClick={prove}>
                <RotateCcw aria-hidden size={16} />
                Repeat
              </button>
            </div>
          ) : (
            <button type="button" className="btn primary" disabled={!ready} onClick={prove}>
              {issue ? "Try again" : "Generate & check proof"} <ArrowRight aria-hidden size={18} />
            </button>
          )}
        </section>
      </div>
      <div className="lab-links">
        <div>
          <strong>Try the same rule on Stellar</strong>
          <p>
            A lab proof has no funded agreement. Each Testnet receipt ties a result to actual contract
            activity.
          </p>
        </div>
        <Link href={link}>
          Saved {flight ? "delivery" : "payment"} <ArrowRight aria-hidden size={16} />
        </Link>
        <Link href={archiveOnly ? "/docs#fresh-delivery" : flight ? "/missions" : "/payments"}>
          {archiveOnly ? "Run a fresh delivery" : flight ? "Open mission control" : "Open payments"}{" "}
          <ArrowRight aria-hidden size={16} />
        </Link>
      </div>
    </div>
  );
}
