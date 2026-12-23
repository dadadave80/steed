"use client";
import { useQueryClient } from "@tanstack/react-query";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { type ClaimSample, Clicks, claimSample, type Files, files, optedIn } from "../lib/diagnostics";

// A layout sibling, mounted only in the opt-in local build. Never request or persist data.
export const Diagnostics =
  process.env.NEXT_PUBLIC_STEED_LOCAL_DIAGNOSTICS === "1" &&
  process.env.NEXT_PUBLIC_SPLIT_PROOFS !== "1" &&
  process.env.NEXT_PUBLIC_STEED_ARCHIVE !== "1"
    ? OptIn
    : () => null;

function OptIn() {
  const [active, setActive] = useState(false);
  useEffect(() => {
    if (!optedIn(window.location)) return;
    // Remove only the exact opt-in query. Keep Next's router state and the current fragment.
    history.replaceState(history.state, "", `/${location.hash}`);
    setActive(true);
  }, []);
  return active ? <Panel stop={() => setActive(false)} /> : null;
}

// Both public home actions must have layout, even on a narrow screen where one
// is below the fold. At least one must be reachable without scrolling.
function homeReady() {
  const actions = Array.from(
    document.querySelectorAll<HTMLAnchorElement>(
      '#main .exhibit-actions a[href="/missions"],#main .exhibit-actions a[href="/payments"]',
    ),
  );
  if (actions.length !== 2) return false;
  let reachable = false;
  for (const a of actions) {
    const box = a.getBoundingClientRect();
    const style = getComputedStyle(a);
    if (
      !box.width ||
      !box.height ||
      a.tabIndex < 0 ||
      a.closest('[inert],[aria-disabled="true"],[hidden]') ||
      style.visibility !== "visible" ||
      style.pointerEvents === "none" ||
      style.opacity === "0"
    )
      return false;
    if (a.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)))
      reachable = true;
  }
  return reachable;
}

function observed(group: "home" | "proof", since = 0) {
  const entries = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
  return files(entries, location.origin, group, since);
}

function useMeasurements() {
  const client = useQueryClient();
  const [home, setHome] = useState<{ ms: number; files: Files } | null>(null);
  const [proof, setProof] = useState<{ sample: ClaimSample; files: Files } | null>(null);
  const [samples] = useState(() => new Clicks());
  const [clicks, setClicks] = useState(() => samples.snapshot());
  const [paint, setPaint] = useState(false);
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    let active = true;
    const pending = new Set<number>();
    function frame(callback: () => void) {
      const id = requestAnimationFrame(() => {
        pending.delete(id);
        if (active && !document.hidden) callback();
      });
      pending.add(id);
    }
    function cancel() {
      for (const id of pending) cancelAnimationFrame(id);
      pending.clear();
    }
    function inspect() {
      if (location.pathname !== "/" || performance.now() > 30_000) return;
      if (!homeReady()) return frame(inspect);
      frame(() => {
        if (location.pathname === "/" && homeReady())
          setHome({ ms: performance.now(), files: observed("home") });
      });
    }
    if (!document.hidden) frame(inspect);
    function click(event: MouseEvent) {
      const element = event.target;
      if (
        !event.isTrusted ||
        document.hidden ||
        !(element instanceof Element) ||
        root.current?.contains(element) ||
        !element.closest('a[href],button,summary,input,select,[role="button"],[role="tab"]')
      )
        return;
      const start = event.timeStamp;
      samples.begin(start);
      frame(() =>
        frame(() => {
          samples.frame(start, performance.now());
          setClicks(samples.snapshot());
        }),
      );
    }
    // Click also covers keyboard-activated controls. Never capture keys, targets or their contents.
    document.addEventListener("click", click, true);
    document.addEventListener("visibilitychange", cancel);
    let observer: PerformanceObserver | undefined;
    if (
      typeof PerformanceObserver !== "undefined" &&
      PerformanceObserver.supportedEntryTypes?.includes("event")
    ) {
      try {
        observer = new PerformanceObserver((list) => {
          if (!active || document.hidden) return;
          let changed = false;
          for (const e of list.getEntriesByName("click", "event"))
            if (samples.paint(e.startTime, e.duration)) changed = true;
          if (changed) setClicks(samples.snapshot());
        });
        observer.observe({ type: "event", durationThreshold: 16 } as PerformanceObserverInit);
        setPaint(true);
      } catch {
        observer?.disconnect();
      }
    }
    // Only the existing success event carries the worker and settlement timings.
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "success") return;
      const sample = claimSample(event.query.queryKey, event.action.data);
      if (!sample) return;
      // The Resource Timing buffer can fill. Do not present files from an earlier proof
      // when this claim has no entries. Allow a small handoff between worker and submit.
      const since = Math.max(0, performance.now() - sample.totalMs - sample.confirmationMs - 250);
      setProof({ sample, files: observed("proof", since) });
    });
    return () => {
      active = false;
      document.removeEventListener("click", click, true);
      document.removeEventListener("visibilitychange", cancel);
      cancel();
      observer?.disconnect();
      unsubscribe();
      samples.clear();
    };
  }, [client, samples]);
  return { home, proof, clicks, paint, root };
}

const row: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  gap: "10px",
  flexWrap: "wrap",
};
const value: CSSProperties = {
  fontFamily: "var(--mono)",
  fontSize: "0.94em",
  marginInlineStart: "auto",
};
const heading: CSSProperties = {
  ...row,
  marginBlock: "12px 5px",
  paddingTop: 9,
  borderTop: "1px solid var(--line)",
  fontWeight: 660,
};
const ms = (n?: number) => (n === undefined ? "—" : `${Math.round(n)} ms`);
function FileCount({ counts }: { counts: Files }) {
  const { transferred, reused, unknown, bytes } = counts;
  return (
    <p style={{ color: "var(--muted)" }}>
      {transferred + reused + unknown === 0
        ? "No files observed"
        : `${transferred} transferred · ${reused} reused · ${unknown} unknown`}
      {bytes > 0 && <> · {(bytes / 1_048_576).toFixed(2)} MiB decoded</>}
    </p>
  );
}

function Panel({ stop }: { stop: () => void }) {
  const { home, proof, clicks, paint, root } = useMeasurements();
  return (
    <aside
      ref={root}
      aria-label="Local performance"
      style={{
        position: "fixed",
        insetInlineEnd: 12,
        bottom: "max(12px, env(safe-area-inset-bottom))",
        // Keep dialogs, including their backdrop, above the diagnostic controls.
        zIndex: 80,
        maxWidth: "calc(100vw - 24px)",
        color: "var(--text)",
        background: "var(--panel)",
        fontSize: "0.875rem",
        lineHeight: 1.5,
        borderRadius: 12,
        border: "1px solid var(--line)",
      }}
    >
      <details>
        <summary style={{ padding: "11px 15px", fontWeight: 660, color: "var(--lime)" }}>
          Local timings
        </summary>
        <div
          style={{
            width: "min(330px, calc(100vw - 28px))",
            padding: "0 15px 12px",
            maxHeight: "calc(100dvh - 92px)",
            overflowY: "auto",
          }}
        >
          <dl>
            <div style={row}>
              <dt>Home ready, estimated</dt>
              <dd style={value}>{ms(home?.ms)}</dd>
            </div>
          </dl>
          {home ? (
            <FileCount counts={home.files} />
          ) : (
            <p style={{ color: "var(--muted)" }}>
              Open the home page in a foreground tab to measure it.
            </p>
          )}
          <div style={heading}>Control response</div>
          <table
            aria-label="Control response in milliseconds"
            style={{ width: "100%", textAlign: "right" }}
          >
            <thead>
              <tr>
                <th style={{ textAlign: "left" }} scope="col">
                  ms
                </th>
                <th scope="col">Last</th>
                <th scope="col">Median</th>
                <th scope="col">Max</th>
              </tr>
            </thead>
            <tbody>
              {(
                [
                  ["Frame", clicks.frames, clicks.latestFrame],
                  ["Paint", clicks.paints, clicks.latestPaint],
                ] as const
              ).map(([label, stats, last]) => (
                <tr key={label}>
                  <th scope="row" style={{ textAlign: "left", fontWeight: 500 }}>
                    {label} ({stats?.count ?? 0})
                  </th>
                  {[last, stats?.median, stats?.worst].map((v, i) => (
                    <td key={["last", "middle", "worst"][i]} style={value}>
                      {v === undefined ? "—" : Math.round(v)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <p style={{ color: "var(--muted)", marginTop: 5 }}>
            Frame estimates cover up to 50 clicks.{" "}
            {paint ? "The browser reports paint times from 16 ms." : "Paint timing is unavailable here."}
          </p>
          <div style={heading}>Latest settled proof</div>
          {proof ? (
            <>
              <dl>
                {(
                  [
                    ["Files", proof.sample.loadMs],
                    ["Witness", proof.sample.witnessMs],
                    ["Proving", proof.sample.proveMs],
                    ["Verification", proof.sample.verifyMs],
                    ["Browser total", proof.sample.totalMs],
                    ["Settlement", proof.sample.confirmationMs],
                  ] as const
                ).map(([label, n]) => (
                  <div key={label} style={row}>
                    <dt>{label}</dt>
                    <dd style={value}>{ms(n)}</dd>
                  </div>
                ))}
              </dl>
              <FileCount counts={proof.files} />
            </>
          ) : (
            <p style={{ color: "var(--muted)" }}>Settle a claim to see its timing.</p>
          )}
          <div style={{ ...heading, alignItems: "center", fontWeight: 500 }}>
            <span>Only in this tab</span>
            <button
              type="button"
              onClick={stop}
              style={{ minHeight: 44, color: "var(--lime)", fontWeight: 650 }}
            >
              Stop and clear
            </button>
          </div>
        </div>
      </details>
    </aside>
  );
}
