"use client";
import { moneyOf } from "@steed/sdk/shipment";
import type { Shipment } from "@steed/sdk/shipment-wire";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useSyncExternalStore } from "react";
import { boxAt } from "../../lib/ship/board";
import { EXAMPLE_LINK, EXAMPLE_RECEIPT, RELEASE } from "../../lib/ship/release";
import { isSolo, SOLO, stored, watchStore } from "../../lib/ship/store";
import { clock, STATE_WORDS, xlm } from "../../lib/ship/words";
import type { Pose } from "./chart";
import { CompanyList, Go, PLAYED, PLAYED_SOLO, useOnline, useSetUp } from "./companies";
import { LiveMap } from "./live-map";
import { exampleFacts } from "./map-facts";
import { calledOwn, useOwn, useSignIn } from "./sign-in";
import "./home.css";

/** The finished example of Home: what each trip paid, and what it proved. The map above it draws the same three trips. */
const trips = [
  { by: "Brine Line Marine", how: "Boat", way: "cold", end: STATE_WORDS.cold, paid: "Paid 80 of 80" },
  {
    by: "Kestrel Freight",
    how: "Truck",
    way: "warm",
    end: STATE_WORDS.warm,
    paid: "Paid 85 of 115. 30 back to the shipper",
  },
  { by: "Swift Wing Air", how: "Drone", way: "cold", end: STATE_WORDS.cold, paid: "Paid 40 of 40" },
] as const;
const exampleMap = exampleFacts();
/**
 * The example is drawn beside the words on a wide window, and between the words and the buttons on a phone. Its three
 * vehicles stand on their lines, to show how each trip went. The page says that it is an example.
 */
const POSE: Pose = {
  view: { x: 1.6, y: 1.4, around: 0.4, over: 1.02, far: 14.8, shift: [0.27, -0.34], clear: [4.3, 5.8] },
  phone: {
    ...{ fits: 1.5, x: 1.35, y: 1.55, around: 0.45, over: 0.98, far: 10.8, shift: [0, -0.06] },
    ...{ scale: 0.62, track: 3.8 },
  },
  tall: {
    ...{ fits: 1, x: 1.35, y: 1.45, around: 0.68, over: 0.86, far: 13.4, shift: [0, 0.01] },
    ...{ scale: 0.72, track: 4.2 },
  },
  names: {
    stops: {
      0: { off: [0, -40], side: "mid" },
      1: { off: [0, -40], side: "left", only: "wide" },
      2: { off: [0, -40], only: "wide" },
      3: { off: [0, -40], side: "left" },
    },
    legs: {
      1: { off: [0, 52], side: "mid", gap: 24, only: "wide" },
      2: { off: [0, 58], side: "mid", gap: 26 },
      3: { off: [0, -60], side: "mid", only: "wide" },
    },
  },
  crafts: { 1: 0.44, 2: 0.52, 3: 0.5 },
  words: ".home-words > *, .home-act, .home-foot",
  pad: 20,
  intro: true,
};

/** One trip's three payments. The one-trip release has them in place of the map. */
function OneTrip() {
  return (
    <section className="home-one" aria-label="One trip between two stops">
      <p>Boat, Brine Line Marine. From Sorrel Biologics to Pier 9 Cold Store.</p>
      <ul>
        <li>
          <b>10 XLM</b> when both sign the pickup
        </li>
        <li>
          <b>50 XLM</b> when the receiver signs for the box
        </li>
        <li>
          <b>20 XLM</b> if the box stays sealed, and between 2 and 8&nbsp;°C
        </li>
      </ul>
    </section>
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

const DEMO = "Try the demo";

/**
 * What to do now. A visitor makes a company or tries the demo. A person's own company comes before the demo, and a demo
 * that is under way goes on where it was. Every address names the company's seat, because another may have acted last.
 */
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
  const signIn = useSignIn();
  const back = useBack(solo);
  const { state, stopped, begin } = setup;
  const finished = example(solo);
  const working = state !== "idle";
  let who = "";
  let action = solo ? "Move the box" : DEMO;
  let press = begin;
  let fine = solo
    ? "You play every role, including the cheat. No account, no wallet. About two minutes."
    : "The demo needs no account. Test money only.";
  if (working) {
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
  }
  const label = own ? "Your company" : solo ? "Start a trip" : "Start a shipment";
  if (own && !solo && !working && !stopped)
    return (
      <section className="home-act home-slip" aria-label={label}>
        <p className="home-who">{calledOwn(own)} is signed in.</p>
        <Link className="press main" href="/orders/new?seat=9">
          Write an order
        </Link>
        <Link className="press" href="/board?seat=9">
          Open Shipping
        </Link>
        <p className="home-fine">
          Or{" "}
          <button type="button" aria-disabled={!online || undefined} onClick={() => online && press()}>
            {back && online ? `carry on with Order ${back.number}` : "try the demo"}
          </button>
          {back && online ? " in the demo." : ". It needs no account."}
        </p>
      </section>
    );
  // A visitor's own company is the main thing to press, unless a demo is under way or cannot go on.
  const visitor = !solo && !working && !stopped && !back && online;
  return (
    <section className="home-act home-slip" aria-label={label}>
      {who && (
        <p className="home-who" role={stopped && !working ? "alert" : undefined}>
          {who}
        </p>
      )}
      {visitor && (
        <Go main onPress={() => void signIn("new")} opens="dialog">
          {START}
        </Go>
      )}
      <Go main={!visitor} off={working || !online} busy={working} onPress={press}>
        {action}
      </Go>
      {!solo && !working && (back || stopped) && online && (
        <Go onPress={() => void signIn("new")} opens="dialog">
          {START}
        </Go>
      )}
      <p className="home-fine">
        {fine}
        {back?.href && !stopped && !working && online && (
          <>
            {" "}
            <button type="button" onClick={begin}>
              or start again
            </button>
          </>
        )}
        {stopped && !working && action === stopped[2] && finished && (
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
const START = "Get started";

function Below() {
  return (
    <>
      <section>
        <h2>One signature at the end cannot tell you.</h2>
        <p>
          Cold medicine can pass through several carriers before it reaches a clinic. If the box arrives
          opened or warm, the last signature says only that it arrived. The shipper is left to hold back
          everyone’s pay, or to pay for the trip that failed.
        </p>
      </section>
      <section>
        <h2>So every trip answers for itself.</h2>
        <p>
          Each trip has its own locked money, its own signed record and its own result. If something goes
          wrong, it is about one trip. The other carriers keep their pay.
        </p>
      </section>
      <section className="home-wide">
        <h2>Each carrier is paid for its own trip.</h2>
        <p>
          The money is locked before the pickup. Part is paid at the pickup, part the moment the next
          stop signs, and the rest when the proof passes. Nothing that happens on another trip can take
          it back.
        </p>
        <ol className="home-trips" aria-label="What each trip of the example paid">
          {trips.map(({ by, how, way, end, paid }) => (
            <li key={by}>
              <p>
                <b>{by}</b> {how}
              </p>
              <p>
                <i className={`way ${way}`} aria-hidden="true" />
                {end}
              </p>
              <p>{paid}</p>
            </li>
          ))}
        </ol>
        <p className="home-total">
          205 XLM to three carriers + 30 back to the shipper = 235 XLM. Example. Order 204, 400 vaccine
          doses, 2 to 8&nbsp;°C.
        </p>
      </section>
      <section>
        <h2>Three results, never two.</h2>
        <p>
          {STATE_WORDS.cold}. {STATE_WORDS.warm}. {STATE_WORDS.noProof}. A missing proof is not called a
          broken seal.
        </p>
      </section>
      <section>
        <h2>You get the answer, not the file.</h2>
        <p>
          A carrier keeps its temperature readings. The goods, names and places of your order are locked
          in your browser before they are sent. Addresses, amounts and times are public on Stellar.
        </p>
      </section>
      <section className="home-wide">
        <h2>What nobody can check.</h2>
        <p>
          A proof covers the record, not the box. No seal and no record covers a box while it sits at a
          stop. Fool the sensor, or cut into the box without opening the seal, and the proof still
          passes. A seal says the box was opened. It does not say by whom, why, or what was taken.
        </p>
      </section>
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
  return (
    <div className="home-page" data-solo={solo || undefined}>
      <div className="home-hero" data-working={working || undefined}>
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
              <h1>
                <span>Prove every{"\u00a0"}trip.</span> <span>Pay every{"\u00a0"}carrier.</span>
              </h1>
              <p className="home-lead">
                Steed pays each carrier for its own trip. When a box arrives opened or warm, it shows
                which trip that was.
              </p>
              <p className="home-what">Supply chain and delivery on Stellar.</p>
            </>
          )}
        </div>
        {solo && !working && <OneTrip />}
        <Slip solo={solo} setup={setup} own={own} />
        {!solo && (
          <>
            <LiveMap
              className="home-map"
              facts={exampleMap}
              pose={POSE}
              full
              caption={
                <span className="home-foot">
                  <span>Example: Order 204, 400 vaccine doses, 2 to 8&nbsp;°C.</span>{" "}
                  <span>Trips, seals and loggers are simulated. Map data: U.S. Geological Survey.</span>
                </span>
              }
            >
              <div className="home-still" aria-hidden="true" />
            </LiveMap>
            <ul className="home-key" aria-label="What the colours mean">
              <li>
                <i className="way cold" aria-hidden="true" />
                {STATE_WORDS.cold}
              </li>
              <li>
                <i className="way warm" aria-hidden="true" />
                {STATE_WORDS.warm}
              </li>
            </ul>
          </>
        )}
      </div>
      <p className="vh" role="status">
        {setup.state === "working"
          ? "Getting Testnet XLM. The companies are being set up. This can take 10 seconds."
          : setup.state === "done"
            ? `Every company is set up. Opening the ${solo ? "trip" : "plan"}.`
            : ""}
      </p>
      <div className="home-more">
        {solo ? <BelowOne /> : <Below />}
        <p className="home-links">
          {finished && (
            <span>
              <a href={finished.href}>Read {finished.name}</a>
              {finished.note && <small>{finished.note}</small>}
            </span>
          )}
          <Link href="/docs">How the contract works</Link>
        </p>
        <p className="home-limits">
          Stellar Testnet only, so the money is worthless. The contract is unaudited. Trips, seals and
          loggers are simulated.
          {!solo && " The places are invented names on a real bay. Map data: U.S. Geological Survey."}{" "}
          The proving key came from a test setup with one contributor. No customer has been interviewed.
        </p>
      </div>
    </div>
  );
}
