"use client";
import { moneyOf } from "@steed/sdk/shipment";
import type { Shipment } from "@steed/sdk/shipment-wire";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useSyncExternalStore } from "react";
import { boxAt } from "../../lib/ship/board";
import { EXAMPLE_LINK, EXAMPLE_RECEIPT, RELEASE } from "../../lib/ship/release";
import { isSolo, SOLO, stored, watchStore } from "../../lib/ship/store";
import { clock, xlm } from "../../lib/ship/words";
import { CompanyList, Go, PLAYED, PLAYED_SOLO, useOnline, useSetUp } from "./companies";
import { LiveMap, useFits } from "./live-map";
import { exampleFacts } from "./map-facts";
import { calledOwn, useOwn, useSignIn } from "./sign-in";
import "./tokens.css";
import "./home.css";

const chain = [
  { stop: "Factory", at: "Sorrel Biologics" },
  {
    trip: "Trip 1",
    by: "Boat · Brine Line Marine",
    pay: ["10", "50", "20"],
    end: "Proven sealed and cold.",
    paid: "Paid 80 of 80.",
  },
  { stop: "Port hub", at: "Pier 9 Cold Store" },
  {
    trip: "Trip 2",
    by: "Truck · Kestrel Freight",
    pay: ["15", "70", "30"],
    back: true,
    end: "Proven opened or out of range.",
    paid: "Paid 85 of 115.",
  },
  { stop: "City depot", at: "Bayline Depot" },
  {
    trip: "Trip 3",
    by: "Drone · Swift Wing Air",
    pay: ["5", "25", "10"],
    end: "Proven sealed and cold.",
    paid: "Paid 40 of 40.",
  },
  { stop: "Clinic", at: "Harbor Street Clinic" },
];

// The map on Home draws the same finished example as the three tickets under it.
const exampleMap = exampleFacts();
// The same windows as home.css: wide and high enough for the map to stand beside the words.
const MAP_BESIDE =
  "(min-width: 1200px) and (min-height: 720px), (min-width: 1081px) and (min-height: 810px)";

function Example() {
  return (
    <>
      <ol className="home-chain" aria-label="Order 204 as three trips between four stops">
        {chain.map((part) =>
          part.stop ? (
            <li className="home-stop" key={part.stop}>
              <p>
                <b>{part.stop}</b>
                <span>{part.at}</span>
              </p>
            </li>
          ) : (
            <li className="home-trip" key={part.trip}>
              <p className="home-by">
                <b>{part.trip}</b> · {part.by}
              </p>
              <ul className="home-stubs">
                <li>
                  <b>{part.pay?.[0]}</b>
                  <small>at pickup</small>
                </li>
                <li>
                  <b>{part.pay?.[1]}</b>
                  <small>at delivery</small>
                </li>
                <li className={part.back ? "home-back" : undefined}>
                  <b>{part.pay?.[2]}</b>
                  <small>{part.back ? "back to the shipper" : "if it stays sealed and cold"}</small>
                </li>
              </ul>
              <p className="home-end">
                <b>{part.end}</b> <span>{part.paid}</span>
              </p>
            </li>
          ),
        )}
      </ol>
      <p className="home-total">
        <b>205 XLM to three carriers + 30 back to the shipper = 235 XLM.</b> Example. Order 204, 400
        vaccine doses, 2 to 8 °C.
      </p>
    </>
  );
}
function OneTrip() {
  return (
    <ol className="home-chain home-one" aria-label="One trip between two stops">
      <li className="home-stop">
        <p>
          <b>Factory</b>
          <span>Sorrel Biologics</span>
        </p>
      </li>
      <li className="home-trip">
        <p className="home-by">
          <b>One trip</b> · Boat · Brine Line Marine
        </p>
        <ul className="home-stubs">
          <li>
            <b>10</b>
            <small>when both sign the pickup</small>
          </li>
          <li>
            <b>50</b>
            <small>when the receiver signs for the box</small>
          </li>
          <li>
            <b>20</b>
            <small>if the box stays sealed, and between 2 and 8 °C</small>
          </li>
        </ul>
      </li>
      <li className="home-stop">
        <p>
          <b>Port hub</b>
          <span>Pier 9 Cold Store</span>
        </p>
      </li>
    </ol>
  );
}

/** What the slip says about a shipment that was already under way, and where to go on. null: it has ended. */
export function underWay(s: Shipment): { who: string; where: string; href: string | null } | null {
  const trips = s.trips.filter((t) => t.live).sort((a, b) => a.position - b.position);
  const at = `/shipments/${encodeURIComponent(s.id)}`;
  const now = s.ledger.at ?? 0;
  const locked = moneyOf(s.trips).locked;
  const open = trips.find((t) => !["cold", "warm", "refunded"].includes(t.status));
  if (!open) return null;
  if (!s.shipmentId)
    return { who: "Welcome back.", where: "The companies are not all set up yet.", href: null };
  const who =
    locked > 0n
      ? `Welcome back. ${xlm(locked)} XLM is still locked.`
      : "Welcome back. Nothing is locked yet.";
  const href =
    trips.some((t) => t.status === "planned" || t.status === "waiting") &&
    !trips.some((t) => t.pickedAt !== null)
      ? `${at}/plan`
      : `${at}/trips/${open.position}`;
  // Also from a try that is over: a carrier that missed its delivery still has the box.
  const last = boxAt(s)?.trip;
  const stop = s.stops.find((x) => x.position === last?.position)?.name ?? "the next stop";
  const carrier = last?.carrier?.name ?? "the carrier";
  const where = !last
    ? `Order ${s.number} has not started.`
    : last.deliveredAt !== null
      ? `The box is at ${stop}.`
      : last.status === "moving"
        ? `The box is on trip ${last.position} of ${s.tripCount}, with ${carrier} since ${clock(last.pickedAt ?? 0, now)}.`
        : `The box is with ${carrier} since ${clock(last.pickedAt ?? 0, now)}. It was never signed for.`;
  return { who, where, href };
}

/** The shipment, or the single trip, that this browser started last. */
export const lastHeld = (solo: boolean) => {
  const ids = Object.keys(stored().shipments);
  return solo ? (ids.includes(SOLO) ? SOLO : null) : (ids.filter((id) => !isSolo(id)).at(-1) ?? null);
};
/** Our own finished sample to read: one receipt, or a whole shipment. Both are on Testnet, where a fake build does not look. */
function example(solo: boolean) {
  if (process.env.NEXT_PUBLIC_STEED_SHIP_FAKE === "1") return null;
  if (solo)
    return {
      href: EXAMPLE_RECEIPT,
      name: "our own finished sample receipt",
      note: " Its logger is simulated.",
    };
  return EXAMPLE_LINK && { href: EXAMPLE_LINK, name: "our own finished sample shipment", note: "" };
}
type Back = { id: string; who: string; where: string; href: string | null; number: string };
/**
 * A page of the demo's shipment, opened as its shipper. Whoever acts now, a wallet or a carrier, has no such shipment,
 * so a link with no seat in it would end on "There is no shipment here".
 */
export const asShipper = (href: string) => `${href}?seat=1`;
/** The shipment this browser has under way, read again from the Steed server. */
function useBack(solo: boolean): Back | null {
  const id = useSyncExternalStore(
    watchStore,
    () => lastHeld(solo),
    () => null,
  );
  const [read, setRead] = useState<{ id: string; back: Back | null } | null>(null);
  useEffect(() => {
    if (!id || solo) return;
    let gone = false;
    (async () => {
      const [{ mySeats }, { shipApi }, { carryOn }] = await Promise.all([
        import("../../lib/ship/setup"),
        import("../../lib/ship/client"),
        import("../../lib/ship/next"),
      ]);
      const seats = await mySeats();
      const shipper = seats.find((s) => s.n === 1);
      const shipment = shipper && (await shipApi(shipper).get(id));
      const found = shipment ? underWay(shipment) : null;
      // The slip says who is next, and its one button opens the screen where that press is, as that company. Home
      // does not know who acts on the next screen, so every address names its company.
      const step = shipment && found?.href ? carryOn(shipment, shipment.ledger.at ?? 0, seats) : null;
      const next = step
        ? { where: step.line, href: step.href }
        : { href: found?.href ? asShipper(found.href) : null };
      if (!gone)
        setRead({ id, back: found && { id, number: shipment?.number ?? "", ...found, ...next } });
    })().catch(async (error: unknown) => {
      const { faultWords } = await import("../../lib/ship/client");
      const none = (error as { code?: string }).code === "NOT_FOUND";
      const where = faultWords(error)[0];
      const back = {
        id,
        who: "Welcome back.",
        where,
        href: asShipper(`/shipments/${encodeURIComponent(id)}`),
        number: "204",
      };
      if (!gone) setRead({ id, back: none ? null : back });
    });
    return () => {
      gone = true;
    };
  }, [id, solo]);
  if (!id) return null;
  if (solo)
    return {
      id,
      who: "Welcome back.",
      where: "Your last trip is still here.",
      href: "/waybill",
      number: "",
    };
  if (read?.id === id) return read.back;
  return {
    id,
    who: "Welcome back.",
    where: "",
    href: asShipper(`/shipments/${encodeURIComponent(id)}`),
    number: "204",
  };
}

/**
 * A person's own company comes first: its next step, and the demo as the quiet way under it. Every address names the
 * company's seat, because a company of the demo may have acted last.
 */
function OwnSlip({ name, demo }: { name: string; demo: { action: string; press(): void } | null }) {
  const online = useOnline();
  return (
    <section className="home-slip" aria-label="Your company">
      <p className="home-who">{name} is signed in.</p>
      <Link className="home-go" href="/orders/new?seat=9">
        Write an order
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M5 12h14M13 6l6 6-6 6" />
        </svg>
      </Link>
      <Link className="home-second" href="/board?seat=9">
        Open the board
      </Link>
      {demo && (
        <p className="home-fine">
          Or see how it works:{" "}
          <button
            type="button"
            aria-disabled={!online || undefined}
            onClick={() => online && demo.press()}
          >
            {demo.action}
          </button>
          {demo.action === SHIP ? " in the demo" : ""}.
        </p>
      )}
    </section>
  );
}
const SHIP = "ship Order 204";

export function Slip({
  solo,
  setup,
  own = null,
}: {
  solo: boolean;
  setup: ReturnType<typeof useSetUp>;
  /** The person's own company, when it is signed in. */
  own?: { name: string | null; address: string } | null;
}) {
  const router = useRouter();
  const online = useOnline();
  const back = useBack(solo);
  const { state, stopped, begin } = setup;
  const finished = example(solo);
  let who = solo ? "80 XLM to move one box" : "235 XLM for three trips";
  let action = solo ? "Move the box" : "Ship Order 204";
  let press = begin;
  let again = false;
  let fine = solo
    ? "You play every role, including the cheat. No account, no wallet. About two minutes."
    : "You play all eight companies, including the cheat. No account, no wallet. About four minutes.";
  if (state !== "idle") {
    who = "Getting Testnet XLM";
    action =
      state === "done" ? (solo ? "Opening the trip" : "Opening the plan") : "Setting up the companies";
    fine = `${solo ? "Four" : "Eight"} new companies are being set up. This can take 10 seconds.`;
  } else if (!online) {
    who = "You are offline.";
    action = "Needs a connection";
    fine = "Nothing is sent while you are.";
  } else if (stopped) {
    [who, fine, action] = stopped;
  } else if (back) {
    who = back.who;
    action = solo ? "Carry on with your box" : `Carry on with Order ${back.number}`;
    fine = back.where;
    const { href } = back;
    if (href) press = () => router.push(href);
    again = true;
  }
  if (own && !solo && state === "idle" && !stopped)
    return (
      <OwnSlip
        name={calledOwn(own)}
        demo={{ action: back ? `carry on with Order ${back.number}` : SHIP, press }}
      />
    );
  return (
    <section className="home-slip" aria-label={solo ? "Start a trip" : "Start a shipment"}>
      <p className="home-who" role={stopped && state === "idle" ? "alert" : undefined}>
        {who}
      </p>
      <Go off={state !== "idle" || !online} onPress={press}>
        {action}
      </Go>
      <p className="home-fine">
        {fine}
        {again && back?.href && (
          <>
            {" "}
            <button type="button" onClick={begin}>
              or start again
            </button>
          </>
        )}
        {stopped && action === stopped[2] && finished && (
          <>
            {" "}
            {action === "Try the faucet again" ? (
              <>
                You can read <a href={finished.href}>{finished.name}</a> while it recovers.
              </>
            ) : (
              <a href={finished.href}>Read {finished.name}</a>
            )}
            {finished.note}
          </>
        )}
      </p>
    </section>
  );
}

/** Opens the sign-in over this page. A company that is signed in has its own slip instead. */
export function SignInLink({ own }: { own: { address: string } | null }) {
  const signIn = useSignIn();
  return own ? null : (
    <button type="button" aria-haspopup="dialog" onClick={() => void signIn()}>
      Sign in as your company
    </button>
  );
}

function Below() {
  return (
    <>
      <section>
        <h2>One board for every box and every XLM.</h2>
        <p>See which trip is late, which money can come back, and which proof is due.</p>
      </section>
      <section>
        <h2>Each carrier is paid for its own trip.</h2>
        <p>
          Pay at pickup. Pay again the moment the next stop signs. Nothing that happens on another trip
          can take it back.
        </p>
      </section>
      <section>
        <h2>Three words, never two.</h2>
        <p>
          Proven sealed and cold. Proven opened or out of range. No proof filed. A carrier keeps its
          readings. You get the answer.
        </p>
      </section>
      <p className="home-wide">
        <b>What nobody can check.</b> A proof covers the record, not the box. No seal and no record
        covers a box while it sits at a stop. Fool the sensor, or cut into the box without opening the
        seal, and the proof still passes. A seal says the box was opened. It does not say by whom, why,
        or what was taken.
      </p>
    </>
  );
}
function BelowOne() {
  return (
    <>
      <section className="home-wide">
        <h2>Whoever pays learns one thing: sealed and cold, or not.</h2>
        <p>
          If you pay a carrier to move cold goods, a signature tells you the box arrived. It says nothing
          about the journey. Ask for the carrier’s file and you hold a file somebody could have edited.
        </p>
        <p>
          Here a logger in the box signs its record of the seal and the temperature when the box arrives.
          A zero-knowledge proof then shows whether every reading in that record passed. The readings
          stay with the carrier.
        </p>
      </section>
      <section>
        <h2>What the carrier has</h2>
        <p>16 readings across the journey.</p>
      </section>
      <section>
        <h2>What everyone else gets</h2>
        <p>
          At least one of the 16 readings failed the check. Proven from the record the logger signed. No
          readings attached.
        </p>
      </section>
    </>
  );
}

/** signIn: the page an old link to the sign-in leads to. It is Home, with the dialog open over it. */
export function Home({
  solo = RELEASE === "trip",
  signIn = false,
}: {
  solo?: boolean;
  signIn?: boolean;
}) {
  const setup = useSetUp(solo);
  const own = useOwn();
  const open = useSignIn();
  useEffect(() => {
    if (signIn) void open("mine");
  }, [signIn, open]);
  const working = setup.state !== "idle";
  const finished = example(solo);
  // Beside the words on a large window, and a block of its own under the first screen on any other.
  const beside = useFits(MAP_BESIDE);
  const shown = { facts: exampleMap, note: "Example. Order 204.", credit: true };
  return (
    <div className="home">
      <div className="home-hero" data-map={solo ? undefined : ""}>
        <div className="home-words">
          {working ? (
            <>
              <h1 className="home-making">
                This browser is setting up {solo ? "four" : "eight"} Testnet companies.
              </h1>
              <p className="home-lead">Their keys stay in this browser.</p>
              <CompanyList setup={setup} seats={solo ? PLAYED_SOLO : PLAYED} />
            </>
          ) : (
            <>
              <h1>The box was opened. Whose trip was it?</h1>
              <p className="home-lead">
                Goods pass through several companies before they arrive. When a box was opened or got
                warm on the way, nobody can show on which trip.
              </p>
              <p className="home-claim">
                Steed is supply chain and delivery on Stellar. It pays each carrier for its own trip, and
                shows which trip has no proof that the box stayed sealed and cold.
              </p>
            </>
          )}
        </div>
        {!solo && beside && <LiveMap className="home-map" {...shown} />}
        {solo ? <OneTrip /> : <Example />}
        <Slip solo={solo} setup={setup} own={own} />
      </div>
      <p className="sr-only" role="status">
        {setup.state === "working"
          ? "Getting Testnet XLM. The companies are being set up. This can take 10 seconds."
          : setup.state === "done"
            ? `Every company is set up. Opening the ${solo ? "trip" : "plan"}.`
            : ""}
      </p>
      {/* In the page from the first paint, with a still picture in it. The style sheet hides it on a large window. */}
      {!solo && !beside && (
        <LiveMap className="home-map-under" {...shown} place>
          <img src="/ship/bay-wide.webp" alt="" loading="lazy" />
        </LiveMap>
      )}
      <div className="home-more">
        {solo ? <BelowOne /> : <Below />}
        <p className="home-links">
          {finished && (
            <span>
              <a href={finished.href}>Read {finished.name}</a>
              {finished.note && <small>{finished.note}</small>}
            </span>
          )}
          {!solo && <SignInLink own={own} />}
          <Link href="/docs">How the contract works</Link>
          <Link href="/app">Earlier demos</Link>
          <a href="https://github.com/dadadave80/steed">Source on GitHub</a>
        </p>
        <p className="home-limits">
          Stellar Testnet only, so the money is worthless. The contract is unaudited. Trips, seals and
          loggers are simulated. The proving key came from a test setup with one contributor. No customer
          has been interviewed.
        </p>
      </div>
    </div>
  );
}
