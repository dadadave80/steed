"use client";
// Setting up the browser's companies, as Home shows it and the sign-in starts it.
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { keepActing } from "../../lib/ship/acting";
import { SEATS } from "../../lib/ship/sample";
import type { SetupRow } from "../../lib/ship/setup";
import type { Seat } from "../../lib/ship/types";
import { useInteractive } from "../parts";

const words: Record<SetupRow["step"], string> = {
  key: "Key made",
  account: "Account made",
  "signed in": "Signed in",
  invited: "Invited",
  accepted: "Accepted",
};
const order = Object.keys(words) as SetupRow["step"][];
/** The furthest step of each company. Accounts and sign-ins land in either order. */
export function latest(rows: readonly SetupRow[]): Map<Seat["n"], SetupRow["step"]> {
  const far = new Map<Seat["n"], SetupRow["step"]>();
  for (const { seat, step } of rows) {
    const now = far.get(seat);
    if (!now || order.indexOf(step) > order.indexOf(now)) far.set(seat, step);
  }
  return far;
}

/** What the set-up waits for now, and how much of it is done. Only steps that have landed count. */
export function underWay(
  rows: readonly SetupRow[],
  seats: readonly Seat["n"][],
  solo: boolean,
): { now: string; part: number } {
  const count = (step: SetupRow["step"]) =>
    seats.filter((n) => rows.some((row) => row.seat === n && row.step === step)).length;
  const steps = solo ? (["key", "account"] as const) : order;
  const part = steps.reduce((sum, step) => sum + count(step), 0) / (steps.length * seats.length);
  const [all, signed, accepted] = [seats.length, count("signed in"), count("accepted")];
  // Every company but the shipper is invited.
  const now = !count("account")
    ? "Stellar's test faucet is sending the money."
    : count("account") < all
      ? "Stellar is opening the accounts."
      : solo
        ? "Opening the trip."
        : signed < all
          ? `Signing in the companies, ${signed} of ${all}.`
          : accepted < all - 1
            ? `The companies accept the order, ${accepted} of ${all - 1}.`
            : "Opening the plan.";
  return { now, part };
}

/** The wait, in words, in time and in length. The seconds are for the eye only. */
export function Progress({
  setup,
  seats,
  solo,
}: {
  setup: SetUp;
  seats: readonly Seat["n"][];
  solo: boolean;
}) {
  const [secs, setSecs] = useState(0);
  useEffect(() => {
    const from = performance.now();
    const timer = setInterval(() => setSecs(Math.floor((performance.now() - from) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  const { now, part } = underWay(setup.rows, seats, solo);
  return (
    <div className="under-way">
      <p>
        <b>{now}</b>
        <span aria-hidden="true">{secs} s</span>
      </p>
      <progress value={part} max={1} aria-label="Setting up the companies" />
      <p>
        {secs < 30
          ? "Usually about 20 seconds."
          : "Slower than usual. The test faucet can take a minute. You do not have to do anything."}
      </p>
    </div>
  );
}

export type SetUp = {
  state: "idle" | "working" | "done";
  rows: SetupRow[];
  addresses: Map<Seat["n"], string>;
  /** What stopped it: a headline, a line and the button's words. */
  stopped: readonly [string, string, string] | null;
  begin(): void;
};
/** Runs the set-up once a press, then opens the plan. One press starts one run, however fast the second one comes. */
export function useSetUp(solo: boolean): SetUp {
  const router = useRouter();
  const running = useRef(false);
  const [state, setState] = useState<SetUp["state"]>("idle");
  const [rows, setRows] = useState<SetupRow[]>([]);
  const [addresses, setAddresses] = useState<SetUp["addresses"]>(new Map());
  const [stopped, setStopped] = useState<SetUp["stopped"]>(null);
  const begin = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    setState("working");
    setStopped(null);
    setRows([]);
    try {
      const [{ setUp }, { browserAddresses }] = await Promise.all([
        import("../../lib/ship/setup"),
        import("../../lib/ship/wallet"),
      ]);
      const run = setUp(solo);
      for (;;) {
        const next = await run.next();
        if (next.done) {
          // The demo starts with its shipper, on every screen.
          keepActing(1);
          setState("done");
          router.push(solo ? "/waybill" : `/shipments/${encodeURIComponent(next.value)}/plan`);
          return;
        }
        const row = next.value;
        if (row.step === "key") setAddresses(browserAddresses());
        setRows((all) => [...all, row]);
      }
    } catch (error) {
      const said = await import("../../lib/ship/setup").then(
        ({ setupWords }) => setupWords(error),
        () =>
          [
            "This page did not load fully.",
            "Nothing was sent. Load the page again.",
            "Try again",
          ] as const,
      );
      setStopped(said);
      setState("idle");
      running.current = false;
    }
  }, [router, solo]);
  return { state, rows, addresses, stopped, begin };
}

const listen = (heard: () => void) => {
  addEventListener("online", heard);
  addEventListener("offline", heard);
  return () => {
    removeEventListener("online", heard);
    removeEventListener("offline", heard);
  };
};
export const useOnline = () =>
  useSyncExternalStore(
    listen,
    () => navigator.onLine,
    () => true,
  );

/** One row for each company the browser makes: its name, what it is, its address and how far it is. */
export function CompanyList({ setup, seats }: { setup: SetUp; seats: readonly Seat["n"][] }) {
  const far = latest(setup.rows);
  return (
    <ol className="companies" aria-label="The companies this browser makes">
      {seats.map((n) => {
        const { name, what } = SEATS[n - 1] as (typeof SEATS)[number];
        const step = far.get(n);
        const address = setup.addresses.get(n);
        return (
          <li key={n} data-step={step}>
            <p>
              <b>{name}</b>
              <span>{what}</span>
            </p>
            <p>
              <b>{step ? words[step] : "Waiting"}</b>
              {address && (
                <span title={address}>
                  {address.slice(0, 4)}…{address.slice(-4)}
                </span>
              )}
            </p>
          </li>
        );
      })}
    </ol>
  );
}
export const PLAYED: readonly Seat["n"][] = [1, 5, 2, 6, 3, 7, 4, 8];
export const PLAYED_SOLO: readonly Seat["n"][] = [1, 5, 2, 6];

/** A button of Home. It keeps its place and the focus while its words change. */
export function Go({
  children,
  main = false,
  off = false,
  busy = false,
  opens,
  onPress,
}: {
  children: React.ReactNode;
  main?: boolean;
  /** Pressing does nothing now, and says so to a screen reader. */
  off?: boolean;
  busy?: boolean;
  opens?: "dialog";
  onPress(): void;
}) {
  // The words are there before any script runs. A press counts once the page can answer it.
  const ready = useInteractive();
  return (
    <button
      type="button"
      className={main ? "press main" : "press"}
      disabled={!ready}
      aria-disabled={off || undefined}
      aria-busy={busy || undefined}
      aria-haspopup={opens}
      onClick={() => !off && onPress()}
    >
      {busy && <i className="wait" aria-hidden="true" />}
      {children}
    </button>
  );
}
