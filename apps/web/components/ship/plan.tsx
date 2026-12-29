"use client";

import { LADDER, moneyOf, PROVE_SECS } from "@steed/sdk/shipment";
import type { Company, Draft, Shipment, Trip } from "@steed/sdk/shipment-wire";
import { useRouter } from "next/navigation";
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  capital,
  gaps,
  isClock,
  listed,
  liveTrips,
  lockedNow,
  lockWords,
  MODES,
  number,
  planFault,
  plural,
  shortAddress,
  tries,
  tripTotal,
  unlocked,
} from "../../lib/ship/board";
import {
  inviteLink,
  lockedWords,
  type Office,
  pause,
  planAgain,
  returnedWords,
  seatSpare,
  sorryWords,
  staleWords,
  takeBack,
  useOffice,
  useOnline,
  usePolled,
} from "../../lib/ship/office";
import { type Seat, ShipFault, type SlipProps, usePlay } from "../../lib/ship/types";
import { clock, statusTone, statusWords, xlm } from "../../lib/ship/words";
import { Desk } from "./desk";
import { Loading, SignedOut, SorryPage, Stale, useHeader } from "./office-parts";
import { orderLines } from "./order-text";
import { Replace } from "./replace";
import { Field, TripForm } from "./trip-form";

const NEW_STOP = { name: "New stop", place: "Place not set" };
/** A browser's own eight companies are enough for three trips. Real companies may plan six. */
export const mostTrips = (me: Pick<Seat, "n">) => (me.n === 9 ? 6 : 3);

export const draftOf = (shipment: Shipment): Draft => ({
  orderFile: shipment.orderFile ?? "",
  stops: shipment.stops.map(({ name, place }) => ({ name, place })),
  trips: liveTrips(shipment.trips).map(({ mode, terms }) => ({ mode, ...terms })),
});
/** One more stop before the destination, and the trip that leaves it. Its deadlines follow the last trip's. */
export function addTrip(draft: Draft): Draft {
  const last = draft.trips.at(-1);
  const [pickupBy, deliverBy] = LADDER[draft.trips.length] ?? [
    (last?.pickupBy ?? 0) + 900,
    (last?.deliverBy ?? 0) + 900,
  ];
  const trip = {
    pickupFee: "100000000",
    deliveryFee: "500000000",
    bonus: "200000000",
    proveSecs: PROVE_SECS,
    mode: "other" as const,
  };
  return {
    ...draft,
    stops: [...draft.stops.slice(0, -1), NEW_STOP, ...draft.stops.slice(-1)],
    trips: [...draft.trips, { ...trip, ...last, pickupBy, deliverBy }],
  };
}
export const dropTrip = (draft: Draft): Draft => ({
  ...draft,
  stops: [...draft.stops.slice(0, -2), ...draft.stops.slice(-1)],
  trips: draft.trips.slice(0, -1),
});

const minutes = (secs: number) => plural(Math.round(secs / 60), "minute");
/** A plan's deadlines count from the lock. A locked trip's are the ledger's times. */
export function deadlineWords({ terms }: Pick<Trip, "terms">): string {
  const prove = `${minutes(terms.proveSecs)} to prove.`;
  return isClock(terms.pickupBy)
    ? `Pick up by ${clock(terms.pickupBy)}. Deliver by ${clock(terms.deliverBy)}. ${prove}`
    : `Pick up within ${minutes(terms.pickupBy)} of the lock. Deliver within ${minutes(terms.deliverBy)}. ${prove}`;
}

/** The headline and the line under it. locking: a press is on its way, so nothing has failed yet. */
export function planHead(shipment: Shipment, locking: boolean): [string, string] {
  const trips = liveTrips(shipment.trips);
  const open = trips.filter(unlocked);
  const plan: [string, string] = [
    `Order ${shipment.number}. ${capital(number(trips.length))} ${trips.length === 1 ? "trip, one price" : `trips, ${number(trips.length)} prices`}.`,
    "Each trip is its own waybill with its own money. A trip that goes wrong cannot touch the others.",
  ];
  if (open.length === trips.length || locking) return plan;
  const fixed = "Locked terms cannot be edited. To change a trip that has not started, replace it.";
  if (open.length) {
    const done = trips.length - open.length;
    const which = `Trip${open.length === 1 ? "" : "s"} ${listed(open.map((t) => t.position))}`;
    // A trip that is planned again has not been tried yet.
    const why = open.some((t) => t.attempt > 0)
      ? `${open.length === 1 ? "is" : "are"} not locked yet`
      : "did not go through";
    return [
      `${done} of ${trips.length} trips ${done === 1 ? "is" : "are"} locked. ${which} ${why}.`,
      fixed,
    ];
  }
  const back = trips.find((t) => t.status === "refunded" && t.pickedAt === null);
  if (back)
    return [`Trip ${back.position} is not locked now. ${xlm(tripTotal(back))} XLM came back.`, fixed];
  if (trips.every((t) => t.status === "open"))
    return [
      `${xlm(moneyOf(trips).locked)} XLM is locked in ${number(trips.length)} ${trips.length === 1 ? "waybill" : "waybills"}.`,
      fixed,
    ];
  return [plan[0], fixed];
}

export type PlanState = {
  locking: boolean;
  /** Another change is on its way. */
  busy: boolean;
  online: boolean;
  done: string | null;
};
type PlanSlip = Omit<SlipProps, "onPress"> & { does: "lock" | "next" | null };
/** The slip under a plan: what a press would lock, or why nothing can be locked yet. */
export function planSlip(
  shipment: Shipment,
  me: Pick<Seat, "name">,
  now: number,
  at: PlanState,
): PlanSlip {
  const trips = liveTrips(shipment.trips);
  const open = trips.filter(unlocked);
  const slip = (action: string, small: string, does: PlanSlip["does"]): PlanSlip => ({
    who: `You are ${me.name}, the shipper.`,
    action,
    small,
    done: at.done,
    busy: does === null,
    does,
  });
  if (at.locking)
    return slip(
      `Locking ${xlm(moneyOf(open).toLock)} XLM`,
      open.length > 1
        ? `${capital(number(open.length))} waybills, one after another. About ${5 * open.length} seconds.`
        : `Waiting for the next Stellar ledger. About 5 seconds.`,
      null,
    );
  if (!open.length) {
    const back = trips.find((t) => t.status === "refunded" && t.pickedAt === null);
    if (back)
      return slip(
        `Lock trip ${back.position} again`,
        `Choose the carrier, the price and the deadlines for trip ${back.position} above first.`,
        null,
      );
    return slip("Go to the next step", "Every trip is locked.", "next");
  }
  const lock = lockWords(open, open.length === trips.length);
  const wrong = planFault(shipment, now);
  if (wrong) return slip(lock, wrong, null);
  const [gap] = gaps(shipment, now);
  if (gap) {
    const stop = shipment.stops.find((s) => s.position === gap.position)?.name;
    const who = gap.label ?? (gap.kind === "stop" ? stop : `Trip ${gap.position}'s carrier`);
    return slip(
      lock,
      `${who} has not accepted yet. ${
        shipment.shipmentId
          ? "Every company on a trip must accept before that trip is locked."
          : "The first and last stop must accept before anything is locked."
      }`,
      null,
    );
  }
  if (!at.online) return slip(lock, "Needs a connection", null);
  if (at.busy) return slip(lock, "Saving the plan first.", null);
  if (open.length === trips.length)
    return slip(
      lock,
      `You are about to lock money for ${trips.length === 1 ? "this carrier" : `these ${number(trips.length)} carriers`}. Check the names and addresses above. You sign ${
        trips.length === 1 ? "once" : `${times(trips.length)}, once a trip`
      }.`,
      "lock",
    );
  if (open.every((t) => t.attempt > 0))
    return slip(
      lock,
      `Check the carrier's name and address above. You sign ${open.length === 1 ? "once" : times(open.length)}.`,
      "lock",
    );
  return slip(lock, "Sending the same terms again is safe. The contract refuses a second copy.", "lock");
}
const times = (n: number) => (n === 2 ? "twice" : `${number(n)} times`);

export type PlanActions = {
  /** Whether it was saved. The typed terms stay on the page until they are. */
  onDraft(draft: Draft): Promise<boolean>;
  onInvite(slot: string, label: string): Promise<void>;
};
export type PlanProps = PlanActions & {
  shipment: Shipment;
  me: Pick<Seat, "n" | "name">;
  now: number;
  at: PlanState;
  /** Invitation links made on this page, by place. The server keeps no copy of a link. */
  links: Record<string, string>;
  /** What the last change that did not work said. */
  sorry?: string;
  stale?: string;
  /** What a trip that has been locked offers under its terms. */
  extra?(trip: Trip): ReactNode;
};

const Who = ({ company, here }: { company: Company; here?: string }) => (
  <>
    {/* A stop named after its company says the name once. */}
    {company.name !== here && <b>{company.name ?? "No name given"}</b>}{" "}
    <span className="address" title={company.address}>
      {shortAddress(company.address)}
    </span>
  </>
);

function Place(props: {
  slot: string;
  company: Company | null;
  /** The stop's own name. */
  here?: string;
  what: string;
  invite?: { label: string; expiresAt: number };
  link?: string;
  now: number;
  fallback: string;
  busy: boolean;
  onInvite: PlanActions["onInvite"];
}) {
  const { slot, company, here, what, invite, link, now, fallback, busy, onInvite } = props;
  const [label, setLabel] = useState(invite?.label ?? fallback);
  const [copied, setCopied] = useState(false);
  if (company)
    return (
      <p className="holder">
        <Who company={company} here={here} /> <span className="yes">Accepted</span>
      </p>
    );
  const over = !!invite && invite.expiresAt <= now;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setCopied(false);
    if (!busy && label.trim()) onInvite(slot, label.trim());
  };
  return (
    <div className="empty">
      <p className="holder">
        {invite ? (
          <>
            <b>{invite.label}</b>{" "}
            <span className="no">{over ? "The invitation ran out" : "Invited, not accepted yet"}</span>
          </>
        ) : (
          <span className="no">{what}</span>
        )}
      </p>
      {link && !over ? (
        <p className="copy">
          <input readOnly value={link} aria-label="Invitation link" onFocus={(e) => e.target.select()} />
          <button
            type="button"
            className="btn"
            onClick={() =>
              navigator.clipboard.writeText(link).then(
                () => setCopied(true),
                () => setCopied(false),
              )
            }
          >
            {copied ? "Copied" : "Copy the invitation link"}
          </button>
        </p>
      ) : (
        <form className="asks" onSubmit={submit}>
          <Field label="Company" value={label} onChange={setLabel} max={60} />
          <button type="submit" className="btn" aria-disabled={busy || !label.trim()}>
            {invite ? "Make a new invitation link" : "Make an invitation link"}
          </button>
          {invite && !over && <small className="hint">The old link stops working.</small>}
        </form>
      )}
    </div>
  );
}

function StopForm(props: {
  stop: { name: string; place: string };
  busy: boolean;
  onSave(stop: { name: string; place: string }): void;
  onCancel(): void;
}) {
  const [name, setName] = useState(props.stop.name);
  const [place, setPlace] = useState(props.stop.place);
  const ready = !!name.trim() && !!place.trim();
  return (
    <form
      className="edit"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && !props.busy) props.onSave({ name: name.trim(), place: place.trim() });
      }}
    >
      <Field label="Stop" value={name} onChange={setName} max={60} focus />
      <Field label="Place" value={place} onChange={setPlace} max={80} />
      <p className="ways">
        <button type="submit" className="btn main" aria-disabled={props.busy || !ready}>
          {props.busy ? "Saving" : "Save this stop"}
        </button>
        <button type="button" className="link" onClick={props.onCancel}>
          Cancel
        </button>
      </p>
    </form>
  );
}

/** The plan as a list: a stop, the trip that leaves it, the next stop. */
export function PlanView(props: PlanProps) {
  const { shipment, me, now, at, links, sorry, stale, extra, onDraft, onInvite } = props;
  const [editing, setEditing] = useState<string | null>(null);
  const trips = liveTrips(shipment.trips);
  const [head, line] = planHead(shipment, at.locking);
  const order = orderLines(shipment);
  // Prices and stops can be typed over until the first waybill is made.
  const draft =
    !shipment.shipmentId && trips.every((t) => t.status === "planned" && t.attempt === 0) && !at.locking;
  const asked = !!shipment.invites?.length || shipment.stops.some((s) => s.company);
  const most = mostTrips(me);
  const invite = (slot: string) => shipment.invites?.find((i) => i.slot === slot && !i.acceptedBy);
  const change = async (to: Draft) => {
    if (await onDraft(to)) setEditing(null);
  };
  const plan = draftOf(shipment);
  return (
    <div className="office plan" data-still={(!at.locking && !at.busy) || undefined}>
      {stale && <Stale>{stale}</Stale>}
      <h1>{head}</h1>
      <p className="you">{line}</p>
      <div className="order">
        {order.map((words) => (
          <p key={words}>{words}</p>
        ))}
      </div>
      {sorry && (
        <p className="fault" role="alert">
          {sorry}
        </p>
      )}
      <ol className="route" aria-label="Stops and trips, in order">
        {shipment.stops.map((stop, n) => {
          const trip = trips.find((t) => t.position === stop.position + 1);
          const [here, there] = [`stop:${stop.position}`, `carrier:${stop.position + 1}`];
          return [
            <li key={here} className="halt">
              <div className="name">
                <h2>{stop.name}</h2>
                <p>{stop.place}</p>
              </div>
              {editing === here ? (
                <StopForm
                  stop={stop}
                  busy={at.busy}
                  onCancel={() => setEditing(null)}
                  onSave={(to) =>
                    change({ ...plan, stops: plan.stops.map((s, i) => (i === n ? { ...s, ...to } : s)) })
                  }
                />
              ) : (
                <div className="holds">
                  <Place
                    slot={here}
                    here={stop.name}
                    company={stop.company}
                    what="Nobody has been invited yet."
                    invite={invite(here)}
                    link={links[here]}
                    now={now}
                    fallback={stop.name === NEW_STOP.name ? "" : stop.name}
                    busy={at.busy}
                    onInvite={onInvite}
                  />
                  {draft && !stop.company && (
                    <button type="button" className="link" onClick={() => setEditing(here)}>
                      Change this stop
                    </button>
                  )}
                </div>
              )}
            </li>,
            trip && (
              <li
                key={there}
                className="ride"
                id={`trip-${trip.position}`}
                data-tone={statusTone(trip, now)}
              >
                <div className="name">
                  <h2>Trip {trip.position}</h2>
                  <p>
                    {MODES[trip.mode]}
                    {trip.attempt > 0 && `, ${tries(trip.attempt)} try`}
                  </p>
                </div>
                {editing === there ? (
                  <TripForm
                    terms={trip.terms}
                    mode={trip.mode}
                    save={`Save trip ${trip.position}`}
                    busy={at.busy}
                    onCancel={() => setEditing(null)}
                    onSave={(terms, mode) =>
                      change({
                        ...plan,
                        trips: plan.trips.map((t, i) =>
                          i === trip.position - 1 ? { ...terms, mode } : t,
                        ),
                      })
                    }
                  />
                ) : (
                  <div className="holds">
                    <Place
                      key={trip.attempt}
                      slot={there}
                      company={trip.carrier}
                      what="No carrier yet."
                      invite={invite(there)}
                      link={links[there]}
                      now={now}
                      fallback=""
                      busy={at.busy}
                      onInvite={onInvite}
                    />
                    <p className="price">
                      <b>{xlm(BigInt(trip.terms.pickupFee))}</b> at pickup +{" "}
                      <b>{xlm(BigInt(trip.terms.deliveryFee))}</b> at delivery +{" "}
                      <b>{xlm(BigInt(trip.terms.bonus))}</b> if it stays sealed and cold ={" "}
                      <strong>{xlm(tripTotal(trip))} XLM</strong>
                    </p>
                    <p className="dues">{deadlineWords(trip)}</p>
                    {!draft && (
                      <p className="stand" data-tone={statusTone(trip, now)}>
                        {statusWords({ ...trip, attempt: 0 }, now)}
                      </p>
                    )}
                    {draft && (
                      <button type="button" className="link" onClick={() => setEditing(there)}>
                        Change the price or the deadlines
                      </button>
                    )}
                    {extra?.(trip)}
                  </div>
                )}
              </li>
            ),
          ];
        })}
      </ol>
      {draft && (
        <div className="ways">
          {asked ? (
            <p className="quiet">Trips can be added or removed until the first company is invited.</p>
          ) : (
            <>
              {trips.length < most && (
                <button
                  type="button"
                  className="btn"
                  aria-disabled={at.busy}
                  onClick={() => !at.busy && change(addTrip(plan))}
                >
                  Add a trip
                </button>
              )}
              {trips.length > 1 && (
                <button
                  type="button"
                  className="link"
                  onClick={() => !at.busy && change(dropTrip(plan))}
                >
                  Remove the last trip
                </button>
              )}
            </>
          )}
          {trips.length >= most && (
            <p className="quiet">
              {most === 3
                ? "This browser can play eight companies, enough for three trips. A longer shipment needs real companies with their own wallets."
                : "Six trips is the most one shipment can hold."}
            </p>
          )}
        </div>
      )}
      <p className="add">
        {trips.map((t) => xlm(tripTotal(t))).join(" + ")}
        {trips.length > 1 && ` = ${xlm(trips.reduce((sum, t) => sum + tripTotal(t), 0n))}`} XLM.
      </p>
      {trips.length > 1 && (
        <p className="quiet">
          Each pickup window stays open until the trip before it must have arrived. A late trip does not
          cancel the next one unless it fails.
        </p>
      )}
    </div>
  );
}

/** Whether the play on this page has read the same trips, companies and terms that the page shows. */
export const same = (a: Shipment, b: Shipment) => {
  const key = (s: Shipment) =>
    `${s.id}/${liveTrips(s.trips)
      .map((t) => [
        t.position,
        t.attempt,
        t.carrier?.address,
        t.giver?.address,
        t.receiver?.address,
        unlocked(t),
        ...Object.entries(t.terms).sort(),
      ])
      .join()}`;
  return key(a) === key(b);
};

type PlanDeskProps = {
  shipment: Shipment;
  me: Seat;
  now: number;
  at: PlanState;
  onLocking(on: boolean): void;
  onLocked(
    answer: Awaited<ReturnType<ReturnType<typeof usePlay>["press"]>>,
    trips: Trip[],
  ): Promise<void>;
  onFault(fault: unknown): void;
  /** The play holds another plan than the page. It has to read again. */
  onOther(): void;
};
/** The desk under the plan. It presses the shared play, which keeps the keys and never locks a trip twice. */
function PlanDesk({ shipment, me, now, at, onLocking, onLocked, onFault, onOther }: PlanDeskProps) {
  const play = usePlay(shipment.id);
  const router = useRouter();
  const pressed = useRef(false);
  const { does, ...slip } = planSlip(shipment, me, now, at);
  const ready = does !== "lock" || same(play.shipment, shipment);
  useEffect(() => {
    if (ready || at.locking) return;
    const timer = setTimeout(onOther, 3000);
    return () => clearTimeout(timer);
  });
  async function press() {
    if (does === "next") {
      const next = liveTrips(shipment.trips).find(
        (t) => !["cold", "warm", "refunded"].includes(t.status),
      );
      return router.push(`/shipments/${shipment.id}${next ? `/trips/${next.position}` : ""}`);
    }
    if (does !== "lock" || !ready || pressed.current) return;
    pressed.current = true;
    const trips = liveTrips(shipment.trips).filter(unlocked);
    onLocking(true);
    try {
      await onLocked(await play.press("lock", trips[0]?.position ?? 1), trips);
    } catch (fault) {
      onFault(fault);
    } finally {
      pressed.current = false;
      onLocking(false);
    }
  }
  return (
    <Desk
      money={moneyOf(shipment.trips)}
      trips={liveTrips(shipment.trips)}
      as="shipper"
      slip={{ ...slip, busy: slip.busy || !ready, onPress: press }}
    />
  );
}

/** Plan the trips, invite the companies, and lock each trip's money. */
export function Plan({ id }: { id: string }) {
  const office = useOffice();
  const online = useOnline();
  const read = useMemo(() => (office ? () => office.api.get(id) : null), [office, id]);
  const [locking, setLocking] = useState(false);
  const every = useCallback(
    // The tickets fill one by one while the locks land.
    (shipment?: Shipment) => (locking ? 1500 : pause(shipment?.trips ?? [])),
    [locking],
  );
  const { data, fault, reload } = usePolled(read, every);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [sorry, setSorry] = useState<string>();
  const [links, setLinks] = useState<Record<string, string>>({});
  /** The trip whose money is on its way back, and what each trip's last press said. */
  const [returning, setReturning] = useState<number | null>(null);
  const [said, setSaid] = useState<Record<number, string>>({});
  // A change to the plan starts the play again, so it never locks the terms from before.
  const [turn, setTurn] = useState(0);
  const [moveOn, setMoveOn] = useState(false);
  const router = useRouter();
  useEffect(() => {
    if (!moveOn) return;
    const timer = setTimeout(() => router.push(`/shipments/${id}/trips/1`), 1500);
    return () => clearTimeout(timer);
  }, [moveOn, router, id]);
  useEffect(() => {
    if (!locking) return;
    const timer = setInterval(reload, 1500);
    return () => clearInterval(timer);
  }, [locking, reload]);

  useHeader(office, data ?? null, data?.ledger.stale);
  if (office === null) return <SignedOut />;
  if (!office || (!data && fault === undefined)) return <Loading />;
  const who = office.me.name;
  if (!data) return <SorryPage fault={fault} who={who} online={online} onRetry={reload} />;
  if (data.role !== "shipper")
    return (
      <SorryPage
        fault={new ShipFault(404, "NOT_FOUND", "")}
        who={who}
        online={online}
        onRetry={reload}
      />
    );
  const shipment = data;
  const now = shipment.ledger.at ?? 0;

  /** One change at a time. What went wrong is said on the page, and the plan is read again either way. */
  const run: Run = async (work) => {
    if (busy || locking) return false;
    setBusy(true);
    setSorry(undefined);
    setDone(null);
    let fine = true;
    try {
      await work(office);
    } catch (error) {
      const { head, line } = sorryWords(error, who, online);
      setSorry(`${head} ${line}`.trim());
      fine = false;
    }
    await reload();
    setTurn((n) => n + 1);
    setBusy(false);
    return fine;
  };
  async function invite({ api, secrets }: Office, whole: Shipment, slot: string, label: string) {
    const { box } = secrets(whole);
    for (const made of await api.invite(whole.id, [{ slot, label }]))
      setLinks((last) => ({
        ...last,
        [made.slot]: inviteLink(location.origin, made.token, made.slot, whole, box),
      }));
  }
  async function giveBack(trip: Trip) {
    if (!office || !trip.waybillId || busy || locking || returning !== null) return;
    setReturning(trip.position);
    setDone(null);
    const back = await takeBack(office.chain, office.me.signer, trip.waybillId).catch(() => ({
      answer: { kind: "failed", why: "other" } as const,
    }));
    const words = returnedWords(back, trip, who, lockedNow(trip));
    const over = back.answer.kind === "ok" || back.answer.kind === "over";
    if (over) setDone(words);
    setSaid((last) => ({ ...last, [trip.position]: over ? "" : words }));
    await reload();
    setTurn((n) => n + 1);
    setReturning(null);
  }
  const at = { locking, busy: busy || returning !== null, online, done };
  return (
    <>
      <PlanView
        shipment={shipment}
        me={office.me}
        now={now}
        at={at}
        links={links}
        sorry={sorry}
        stale={shipment.ledger.stale ? staleWords(shipment.ledger) : undefined}
        onDraft={(draft) => run(({ api }) => api.savePlan(shipment.id, shipment.revision, draft))}
        onInvite={async (slot, label) => void (await run((at) => invite(at, shipment, slot, label)))}
        extra={(trip) =>
          shipment.shipmentId && (
            <Replace
              key={`${trip.attempt}.${trip.status}`}
              shipment={shipment}
              trip={trip}
              now={now}
              spare={office.spare}
              busy={busy || locking || !online || returning !== null}
              returning={returning === trip.position}
              said={said[trip.position]}
              onTakeBack={giveBack}
              onAgain={(from, to) =>
                run(async (at) => {
                  const carrier = await planAgain(at, shipment, from, to);
                  if (typeof carrier === "string") return;
                  // The new try has its own logger, so its link is made from the plan as it is now.
                  const again = await at.api.get(shipment.id);
                  await invite(at, again, `carrier:${from.position}`, carrier.label);
                })
              }
              onSpare={(from) => run((at) => seatSpare(at, shipment.id, from.position))}
            />
          )
        }
      />
      <PlanDesk
        key={turn}
        shipment={shipment}
        me={office.me}
        now={now}
        at={at}
        onLocking={setLocking}
        onOther={() => setTurn((n) => n + 1)}
        onFault={(error) => setSorry(sorryWords(error, who, online).head)}
        onLocked={async (answer, trips) => {
          const after = await office.api.get(shipment.id).catch(() => null);
          const left = liveTrips(after?.trips ?? shipment.trips).filter(unlocked);
          setDone(lockedWords(answer, trips, left, who));
          await reload();
          // On the guided path the seat moves on by itself. A wallet stays on its own screen.
          const first = trips.length === liveTrips(shipment.trips).length;
          if (answer.kind === "ok" && !left.length && first && office.me.n !== 9) setMoveOn(true);
        }}
      />
    </>
  );
}
export type Run = (work: (office: Office) => Promise<unknown>) => Promise<boolean>;
