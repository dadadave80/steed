"use client";

import { LADDER, moneyOf, PROVE_SECS } from "@steed/sdk/shipment";
import type { Company, Draft, Shipment, Trip } from "@steed/sdk/shipment-wire";
import { Check } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { isDemo } from "../../lib/ship/acting";
import { ELSEWHERE, ONLY_HERE, seedToHand, signedBefore } from "../../lib/ship/agreed";
import { asking } from "../../lib/ship/asking";
import {
  capital,
  carrierName,
  gaps,
  holderOf,
  inPlace,
  isClock,
  listed,
  liveTrips,
  lockedNowWords,
  lockWords,
  MODES,
  nextDays,
  noMoreTries,
  noStopWords,
  number,
  numberOf,
  placeName,
  planFault,
  planFirst,
  removable,
  shortAddress,
  span,
  stranded,
  tries,
  tripTotal,
  UNITS,
  unlocked,
} from "../../lib/ship/board";
import { type Lock, lockTrips } from "../../lib/ship/lock";
import { inPlay } from "../../lib/ship/next";
import {
  deleteDraft,
  giveBack,
  inviteTo,
  lockedWords,
  loggerLink,
  type Office,
  pause,
  planAgain,
  type Said,
  seatSpare,
  sorryWords,
  staleWords,
  takeOff,
  takeStop,
  useOffice,
  useOnline,
  usePolled,
} from "../../lib/ship/office";
import { askedForBackup, knownPasskeys, saidNothing } from "../../lib/ship/store";
import { eachTurn } from "../../lib/ship/turn";
import { type Seat, ShipFault, type SlipProps } from "../../lib/ship/types";
import { clock, statusTone, statusWords, xlm } from "../../lib/ship/words";
import { promptsFor, SIGN_APART } from "./apart";
import { MoneyBar } from "./board";
import { useWait } from "./desk";
import { useFits } from "./live-map";
import { wayOf } from "./map-facts";
import { Loading, SignedOut, SorryLine, SorryPage, Stale, useHeader } from "./office-parts";
import { orderLines } from "./order-text";
import { CopyOrder, Replace } from "./replace";
import { BESIDE, Disc, piece, ShipmentArt } from "./route-art";
import { useSignIn } from "./sign-in";
import { Field, TripForm } from "./trip-form";
import { ApprovalWindow, BackupWindow, CONTRACT_KEEPS, TermLines, useApprovals, Whole } from "./windows";

export const NEW_STOP = { name: "New stop", place: "Place not set" };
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
  const [soon, later] = LADDER[draft.trips.length] ?? [
    (last?.pickupBy ?? 0) + 900,
    (last?.deliverBy ?? 0) + 900,
  ];
  const times =
    last && last.deliverBy >= UNITS.days ? nextDays(last) : { pickupBy: soon, deliverBy: later };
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
    trips: [...draft.trips, { ...trip, ...last, ...times }],
  };
}
export const dropTrip = (draft: Draft): Draft => ({
  ...draft,
  stops: [...draft.stops.slice(0, -2), ...draft.stops.slice(-1)],
  trips: draft.trips.slice(0, -1),
});

/** A plan's deadlines count from the lock. A locked trip's are the ledger's times. */
export function deadlineWords({ terms }: Pick<Trip, "terms">, now: number): string {
  const prove = `${span(terms.proveSecs)} to prove.`;
  return isClock(terms.pickupBy)
    ? `Pick up by ${clock(terms.pickupBy, now)}. Deliver by ${clock(terms.deliverBy, now)}. ${prove}`
    : `Pick up within ${span(terms.pickupBy)} of the lock. Deliver within ${span(terms.deliverBy)}. ${prove}`;
}

/** The headline and the line under it. locking: a press is on its way, so nothing has failed yet. */
export function planHead(shipment: Shipment, locking: boolean): [string, string] {
  const trips = liveTrips(shipment.trips);
  const open = trips.filter(unlocked);
  const plan: [string, string] =
    trips.some((t) => !t.carrier) || shipment.stops.some((s) => !s.company)
      ? [
          "Invite the companies.",
          "Send each company its own link. Every company must accept before you can lock.",
        ]
      : [
          "Check it, then lock it.",
          "Each trip is its own waybill with its own money. A trip that goes wrong cannot touch the others.",
        ];
  if (open.length === trips.length || locking) return plan;
  const fixed = "Locked terms cannot be edited. To change a trip that has not started, replace it.";
  const gone = trips.filter(stranded);
  const named = (some: Trip[]) =>
    `Trip${some.length === 1 ? "" : "s"} ${listed(some.map((t) => t.position))} ${some.length === 1 ? "is" : "are"}`;
  if (open.length) {
    const held = trips.filter((t) => ["open", "moving", "delivered"].includes(t.status)).length;
    // A trip that is planned again has not been tried yet.
    const why = open.some((t) => t.attempt > 0)
      ? `${named(open)} not locked yet.`
      : `Trip${open.length === 1 ? "" : "s"} ${listed(open.map((t) => t.position))} did not go through.`;
    const back = gone.length ? ` ${named(gone)} not locked. The money came back.` : "";
    return [
      `${held} of ${trips.length} trips ${held === 1 ? "is" : "are"} locked. ${why}${back}`,
      fixed,
    ];
  }
  if (gone.length) {
    const back = `${xlm(moneyOf(gone).back)} XLM came back.`;
    const [only] = gone;
    // The pickup is paid, and the box is with the carrier.
    return only && gone.length === 1 && only.pickedAt !== null
      ? [`Nobody signed for the box of trip ${only.position}. ${back}`, fixed]
      : [`${named(gone)} not locked now. ${back}`, fixed];
  }
  if (trips.every((t) => t.status === "open"))
    return [
      `${xlm(moneyOf(trips).locked)} XLM is locked in ${number(trips.length)} ${trips.length === 1 ? "waybill" : "waybills"}.`,
      fixed,
    ];
  return ["Every trip is locked.", fixed];
}
/** Which order this is, above the headline: its number, and how many trips it has. */
export const orderName = (shipment: Shipment) => {
  const n = liveTrips(shipment.trips).length;
  return `Order ${numberOf(shipment)}. ${capital(number(n))} ${n === 1 ? "trip, one price" : `trips, ${number(n)} prices`}.`;
};

/**
 * What a shipper has to know before it locks: a pickup takes two signatures. Null when this browser holds both keys of
 * every pickup that is still to come.
 */
export function signTogether(
  shipment: Shipment,
  seats: readonly { signer: { address: string } }[],
): string | null {
  const here = (company: Company | null) =>
    !!company && seats.some((seat) => seat.signer.address === company.address);
  const apart = liveTrips(shipment.trips).filter(
    (t) => (unlocked(t) || t.status === "open") && !(here(t.giver) && here(t.carrier)),
  );
  return apart.length ? SIGN_APART : null;
}

export type PlanState = {
  locking: boolean;
  /** Another change is on its way. */
  busy: boolean;
  online: boolean;
  done: string | null;
  /** done also says why a trip was not locked. */
  wrong?: boolean;
};
const LOCK_THERE = "Lock it in the browser that wrote this order.";
type PlanSlip = Omit<SlipProps, "onPress"> & { does: "lock" | "next" | null };
/**
 * The slip under a plan: what a press would lock, or why nothing can be locked yet. signed: this browser's notes hold
 * a lock with the very terms of every trip that waits (signedBefore in agreed.ts). here: this browser wrote the order.
 */
export function planSlip(
  shipment: Shipment,
  me: Pick<Seat, "name"> & Partial<Pick<Seat, "signer">>,
  now: number,
  at: PlanState,
  signed = false,
  here = true,
): PlanSlip {
  const trips = liveTrips(shipment.trips);
  const open = trips.filter(unlocked);
  const slip = (action: string, small: string, does: PlanSlip["does"]): PlanSlip => ({
    who: `You are ${me.name}, the shipper.`,
    action,
    small,
    done: at.done,
    wrong: at.wrong,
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
    const back = trips.find(stranded);
    if (back) {
      const full = noMoreTries(shipment, back);
      if (full) return slip("", full, null);
      if (!here) return slip(`Lock trip ${back.position} again`, LOCK_THERE, null);
      return slip(
        `Lock trip ${back.position} again`,
        holderOf(trips, back)
          ? `Say who has the box of trip ${back.position} above first.`
          : `Choose the carrier, the price and the deadlines for trip ${back.position} above first.`,
        null,
      );
    }
    return slip("Go to the next step", "Every trip is locked.", "next");
  }
  const lock = lockWords(open, open.length === trips.length);
  if (!here) return slip(lock, LOCK_THERE, null);
  // Money for the later trips would wait for a box that does not move.
  const first = planFirst(trips);
  if (first)
    return slip(
      lock,
      noMoreTries(shipment, first) ??
        `Plan trip ${first.position} again first. Its box has to arrive before the next trip starts.`,
      null,
    );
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
      `You are about to lock money for ${trips.length === 1 ? "this carrier" : `these ${number(trips.length)} carriers`}. Check the names and addresses above. ${
        promptsFor(me, trips.length) ??
        `You sign ${trips.length === 1 ? "once" : `${times(trips.length)}, once a trip`}.`
      }`,
      "lock",
    );
  // Only terms this browser signed before go out as a copy. Any other press signs new terms.
  if (!signed || open.every((t) => t.attempt > 0))
    return slip(
      lock,
      `Check the carrier's name and address above. ${
        promptsFor(me, open.length) ?? `You sign ${open.length === 1 ? "once" : times(open.length)}.`
      }`,
      "lock",
    );
  return slip(lock, "Sending the same terms again is safe. The contract refuses a second copy.", "lock");
}
const times = (n: number) => (n === 2 ? "twice" : `${number(n)} times`);
/** The slip of the plan's own desk. Whether a second send is a copy is read from this browser's notes. */
export const deskSlip = (
  office: Pick<Office, "held" | "signed"> & { me: Parameters<typeof planSlip>[1] },
  id: string,
  shipment: Shipment,
  now: number,
  at: PlanState,
) =>
  planSlip(
    shipment,
    office.me,
    now,
    at,
    signedBefore(shipment, office.held(id), office.signed.all()),
    !!office.held(id)?.order,
  );

export type PlanActions = {
  /** Whether it was saved. The typed terms stay on the page until they are. */
  onDraft(draft: Draft): Promise<boolean>;
  onInvite(slot: string, label: string): Promise<void>;
  /** Deletes a plan that was never sealed. */
  onDelete?(): Promise<void>;
  /** Takes the company, or the open invitation, off a place of the plan. */
  onRemove?(slot: string): Promise<void>;
  /** The shipper is this stop itself. */
  onMine?(position: number): Promise<void>;
};
export type PlanProps = PlanActions & {
  shipment: Shipment;
  me: Pick<Seat, "n" | "name">;
  now: number;
  at: PlanState;
  /** Invitation links made on this page, by place. The server keeps no copy of a link. */
  links: Record<string, string>;
  /** What the last change that did not work said. */
  sorry?: ReactNode;
  stale?: string;
  /** What a pickup between two devices takes (signTogether). */
  together?: string | null;
  /** This browser did not write the order, so it can neither change the plan, nor invite, nor lock. */
  elsewhere?: boolean;
  /** The link that gives a trip's carrier on another device the key of its logger. Null where it needs none. */
  hand?(trip: Trip): string | null;
  /** What a trip that has been locked offers under its terms. */
  extra?(trip: Trip): ReactNode;
  /** The next press, and what the last one did. */
  desk?: ReactNode;
};

const Who = ({ company, here }: { company: Company; here?: string }) => (
  <>
    {/* A stop named after its company says the name once. */}
    {company.name !== here && <b>{company.name ?? "No name given"}</b>}
  </>
);
const Address = ({ company }: { company: Company }) => (
  <span className="address" title={company.address}>
    {shortAddress(company.address)}
  </span>
);

/** A link that has to reach somebody else: its text, and a button that copies it. */
export function CopyLink({ link, name, label }: { link: string; name: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <p className="copy">
      <input readOnly value={link} aria-label={name} onFocus={(e) => e.target.select()} />
      <button
        type="button"
        className="press short"
        onClick={() =>
          navigator.clipboard.writeText(link).then(
            () => setCopied(true),
            () => setCopied(false),
          )
        }
      >
        {copied ? "Copied" : label}
      </button>
    </p>
  );
}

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
  /** Undefined in a browser that cannot invite. */
  onInvite?: PlanActions["onInvite"];
  /** Undefined where it is too late to take the company off the plan. */
  onRemove?: PlanActions["onRemove"];
  /** Undefined for a carrier's place: a shipper cannot carry its own trip. */
  onMine?(): void;
}) {
  const { slot, company, here, what, invite, link, now, fallback, busy } = props;
  const { onInvite, onRemove, onMine } = props;
  const off = (label: "Remove" | "Cancel", what: string) =>
    onRemove && (
      <button
        type="button"
        className="link"
        aria-label={what}
        aria-disabled={busy}
        onClick={() => !busy && onRemove(slot)}
      >
        {label}
      </button>
    );
  const [label, setLabel] = useState(invite?.label ?? fallback);
  if (company)
    return (
      <p className="holder">
        <Who company={company} here={here} />{" "}
        <span className="yes">
          <Check aria-hidden="true" />
          Accepted
        </span>{" "}
        {off(
          "Remove",
          `Remove ${company.name ?? shortAddress(company.address)} from ${placeName(slot)}`,
        )}
        <Address company={company} />
      </p>
    );
  const over = !!invite && invite.expiresAt <= now;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!busy && label.trim()) onInvite?.(slot, label.trim());
  };
  return (
    <div className="empty">
      <p className="holder">
        {invite ? (
          <>
            <b>{invite.label}</b>{" "}
            <span className="no">{over ? "The invitation ran out" : "Invited, not accepted yet"}</span>{" "}
            {!over && off("Cancel", `Cancel the invitation for ${invite.label}`)}
          </>
        ) : (
          <span className="no">{what}</span>
        )}
      </p>
      {!onInvite ? null : link && !over ? (
        <CopyLink key={link} link={link} name="Invitation link" label="Copy the invitation link" />
      ) : (
        <form className="asks" onSubmit={submit}>
          <Field label="Company" value={label} onChange={setLabel} max={60} />
          <button
            type="submit"
            className="press short"
            aria-disabled={busy || !label.trim() || undefined}
          >
            {invite ? "Make a new invitation link" : "Make an invitation link"}
          </button>
          {invite && !over && <small className="fine">The old link stops working.</small>}
        </form>
      )}
      {onMine && (!invite || over) && (
        <button
          type="button"
          className="link"
          aria-disabled={busy || undefined}
          onClick={() => !busy && onMine()}
        >
          This is us<span className="vh">: {here}</span>
        </button>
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
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && !props.busy) props.onSave({ name: name.trim(), place: place.trim() });
      }}
    >
      <div className="duo">
        <Field label="Stop" value={name} onChange={setName} max={60} focus />
        <Field label="Place" value={place} onChange={setPlace} max={80} />
      </div>
      <div className="act">
        <button type="submit" className="press short" aria-disabled={props.busy || !ready || undefined}>
          {props.busy ? "Saving" : "Save this stop"}
        </button>
        <button type="button" className="link" onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** How long the server keeps what is not on the ledger. */
export const KEEPS =
  "Steed deletes a draft after 7 days, and a shipment 30 days after its last deadline. The ledger keeps the payments.";
/** What ends a plan or starts it again. sure: the first of the two presses that delete has been made. */
export function PlanEnds(props: {
  shipment: Shipment;
  busy: boolean;
  sure?: boolean;
  /** Undefined where nothing can be deleted from. */
  onDelete?(): Promise<void>;
}) {
  const { shipment, busy, onDelete } = props;
  const [sure, setSure] = useState(!!props.sure);
  return (
    <div className="ends">
      {/* A sealed plan may have waybills on the ledger, so it is kept. */}
      {onDelete && !shipment.shipmentId && !sure && (
        <button type="button" className="link" onClick={() => setSure(true)}>
          Delete this draft
        </button>
      )}
      {onDelete && !shipment.shipmentId && sure && (
        <div className="sure" role="alert">
          <p>
            Delete order {numberOf(shipment)}? Its invitations stop working. Nothing was locked, so no
            money moves.
          </p>
          <div className="act">
            <button
              type="button"
              className="press short"
              aria-disabled={busy || undefined}
              onClick={() => !busy && void onDelete()}
            >
              Yes, delete it
            </button>
            <button type="button" className="link" onClick={() => setSure(false)}>
              Keep it
            </button>
          </div>
        </div>
      )}
      <CopyOrder id={shipment.id} />
      <p className="fine keeps">{KEEPS}</p>
    </div>
  );
}

/** What a lock would sign: each carrier with its whole address, its three amounts and its times. */
function Terms({ trips, now, locking }: { trips: Trip[]; now: number; locking: boolean }) {
  const sum = (key: "pickupFee" | "deliveryFee" | "bonus") =>
    xlm(trips.reduce((all, trip) => all + BigInt(trip.terms[key]), 0n));
  /** Short enough for a narrow column: "10 min", "3 days", "12:00, 16 Jan". */
  const short = (secs: number) =>
    span(secs)
      .replace(/minutes?/, "min")
      .replace(/hours?/, "h");
  const time = (by: number) =>
    isClock(by) ? clock(by, now).replace(/ on (\d+ \w{3})\w*/, ", $1") : short(by);
  return (
    <>
      <table className="terms">
        <thead>
          <tr>
            <th scope="col">Carrier and address</th>
            <th scope="col">At pickup</th>
            <th scope="col">At delivery</th>
            <th scope="col">Sealed and cold</th>
          </tr>
        </thead>
        <tbody>
          {trips.map(({ position, carrier, status, terms }) => [
            <tr key={position}>
              <th scope="row">
                <b>{carrier?.name ?? "No name given"}</b>
                <small>
                  Trip {position}
                  {locking && `. ${status === "open" ? "Locked." : "Not locked yet."}`}
                </small>
              </th>
              <td>
                {xlm(BigInt(terms.pickupFee))}
                <small>{time(terms.pickupBy)}</small>
              </td>
              <td>
                {xlm(BigInt(terms.deliveryFee))}
                <small>{time(terms.deliverBy)}</small>
              </td>
              <td>
                {xlm(BigInt(terms.bonus))}
                <small>+{short(terms.proveSecs)}</small>
              </td>
            </tr>,
            carrier && (
              <tr key={`${position}.to`} className="to">
                <td colSpan={4}>
                  <Whole address={carrier.address} />
                </td>
              </tr>
            ),
          ])}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">
              You lock <b>{xlm(trips.reduce((all, trip) => all + tripTotal(trip), 0n))} XLM</b>
            </th>
            <td>{sum("pickupFee")}</td>
            <td>{sum("deliveryFee")}</td>
            <td>{sum("bonus")}</td>
          </tr>
        </tfoot>
      </table>
      <p className="fine">
        {trips.some((trip) => !isClock(trip.terms.pickupBy))
          ? "Times run from the lock, the last from the delivery."
          : "The last time runs from the delivery."}
      </p>
    </>
  );
}

/** A fault stands over the button of the lock, and it is brought there when the press was further away. */
const toMiddle = (note: HTMLElement | null) => note?.scrollIntoView({ block: "center" });

/** The plan: who carries what, for how much and by when, then the lock, then every place with its company. */
export function PlanView(props: PlanProps) {
  const { shipment, me, now, at, links, sorry, stale, together, extra, desk, onDraft } = props;
  const { elsewhere, hand } = props;
  const onInvite = elsewhere ? undefined : props.onInvite;
  /** For a place whose company can still be taken off, or whose invitation nobody has answered yet. */
  const remover = (slot: string) =>
    elsewhere || at.locking || (inPlace(shipment, slot) && !removable(shipment, slot))
      ? undefined
      : props.onRemove;
  const [editing, setEditing] = useState<string | null>(null);
  const beside = useFits(BESIDE);
  const trips = liveTrips(shipment.trips);
  const [head, line] = planHead(shipment, at.locking);
  const order = orderLines(shipment);
  // Prices and stops can be typed over until the first waybill is made.
  const draft =
    !elsewhere &&
    !shipment.shipmentId &&
    trips.every((t) => t.status === "planned" && t.attempt === 0) &&
    !at.locking;
  const asked = !!shipment.invites?.length || shipment.stops.some((s) => s.company);
  const accepted = [...shipment.stops.map((s) => s.company), ...trips.map((t) => t.carrier)].some(
    Boolean,
  );
  const unsent = trips.every((t) => t.status === "planned") && !at.locking;
  const most = mostTrips(me);
  const invite = (slot: string) => shipment.invites?.find((i) => i.slot === slot && !i.acceptedBy);
  const change = async (to: Draft) => {
    if (await onDraft(to)) setEditing(null);
  };
  const plan = draftOf(shipment);
  // Said before the lock, because after the pickup it is too late to know it.
  const waiting = trips.filter(unlocked);
  const noStop =
    waiting.length === 1
      ? noStopWords(waiting[0] as Trip, now)
      : waiting.length > 1 &&
        "Nobody can stop a trip after its pickup. If its box is not signed for in time, the money for the delivery and the bonus comes back.";
  const full = trips.every((t) => t.carrier) && shipment.stops.every((s) => s.company);
  /** Everybody accepted, so what is about to be signed comes first and the places are folded away. */
  const ready = full && waiting.length > 0;
  const folded = ready && (at.locking || waiting.length === trips.length);
  const locked = moneyOf(trips).locked + moneyOf(trips).carriers + moneyOf(shipment.trips).back > 0n;
  const list = (
    <>
      {!elsewhere && unsent && accepted && (
        <p className="fine wrong-one">
          Is one of them wrong? Remove it now and invite again. After the lock you cannot.
          {shipment.shipmentId &&
            " The first and the last stop cannot change, because the plan is sealed."}
        </p>
      )}
      <ol className="route" aria-label="Stops and trips, in order">
        {shipment.stops.map((stop, n) => {
          const trip = trips.find((t) => t.position === stop.position + 1);
          const [here, there] = [`stop:${stop.position}`, `carrier:${stop.position + 1}`];
          return [
            <li key={here} className="halt">
              <Disc />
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
                    onRemove={remover(here)}
                    onMine={elsewhere ? undefined : () => void props.onMine?.(stop.position)}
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
                  <i className={piece[wayOf(trip, now)]} aria-hidden="true" />
                </div>
                {editing === there ? (
                  <TripForm
                    terms={trip.terms}
                    mode={trip.mode}
                    now={now}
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
                      onRemove={remover(there)}
                    />
                    {trip.giver && trip.giver.address !== stop.company?.address && (
                      <p>
                        <b>{trip.giver.name ?? "No name given"}</b> <Address company={trip.giver} />{" "}
                        hands the box over for trip {trip.position}, not {stop.name}.
                      </p>
                    )}
                    <p className="price">
                      <b>{xlm(BigInt(trip.terms.pickupFee))}</b> at pickup +{" "}
                      <b>{xlm(BigInt(trip.terms.deliveryFee))}</b> at delivery +{" "}
                      <b>{xlm(BigInt(trip.terms.bonus))}</b> if it stays sealed and cold ={" "}
                      <strong>{xlm(tripTotal(trip))} XLM</strong>
                    </p>
                    <p className="dues">{deadlineWords(trip, now)}</p>
                    {unlocked(trip) && lockedNowWords(trip.terms, now) && (
                      <p className="dues lock-times">{lockedNowWords(trip.terms, now)}</p>
                    )}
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
                    {hand?.(trip) && (
                      <div className="logger-link">
                        <CopyLink
                          link={hand(trip) as string}
                          name={`The link for ${carrierName(trip)}`}
                          label={`Copy the link for ${carrierName(trip)}`}
                        />
                        <small className="fine">
                          The link carries the key of this trip's logger. Send it only to{" "}
                          {carrierName(trip)}.
                        </small>
                      </div>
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
        <div className="act">
          {asked ? (
            <p className="fine">Trips can be added or removed until the first company is invited.</p>
          ) : (
            <>
              {trips.length < most && (
                <button
                  type="button"
                  className="press short"
                  aria-disabled={at.busy || undefined}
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
          {trips.length >= most && <p className="fine">{mostWords(most)}</p>}
        </div>
      )}
      {trips.length > 1 && (
        <p className="fine">
          Each pickup window stays open until the trip before it must have arrived. A late trip does not
          cancel the next one unless it fails.
        </p>
      )}
    </>
  );
  return (
    <div className="calm plan" data-still={(!at.locking && !at.busy) || undefined}>
      <div className="words">
        {stale && <Stale>{stale}</Stale>}
        <p className="role">
          {draft && !full && "New order, step 3 of 3. "}
          {orderName(shipment)} You are <b>{me.name}</b>, the shipper.
        </p>
        <h1>{head}</h1>
        <p className="lead order">{order.join(" ")}</p>
        {!ready && <p className="fine under">{line}</p>}
        {elsewhere && <p className="note elsewhere">{ELSEWHERE}</p>}
        {!elsewhere && trips.some((t) => t.status === "open" || t.status === "waiting") && (
          <p className="fine too-late">
            It is too late to remove a company from a locked trip. Take back the trip's money before the
            pickup to change its carrier.
          </p>
        )}
        {ready ? (
          <>
            {locked && <MoneyBar shipments={[shipment]} now={now} />}
            <Terms trips={at.locking ? trips : waiting} now={now} locking={at.locking} />
            {waiting.map((trip) => {
              const words = lockedNowWords(trip.terms, now);
              return (
                words && (
                  <p key={trip.position} className="fine lock-times">
                    {waiting.length > 1 && `Trip ${trip.position}. `}
                    {words}
                  </p>
                )
              );
            })}
            <section className="signs" aria-label="What you sign">
              <h2>What you sign</h2>
              <p>
                {waiting.length === 1
                  ? "One signature, for one trip."
                  : `${capital(number(waiting.length))} signatures, one for each trip.`}{" "}
                No price, company or deadline can change after that.{" "}
                <b>Until its pickup you can take a trip's money back.</b>{" "}
                <span className="no-stop">{noStop}</span>
              </p>
              <p>{line}</p>
              {together && <p>{together}</p>}
              <details>
                <summary className="link">Read every line you sign</summary>
                {waiting.map((trip) => (
                  <section key={trip.position} aria-label={`Trip ${trip.position}`}>
                    {waiting.length > 1 && <h2>Trip {trip.position}</h2>}
                    <TermLines trip={trip} shipper={shipment.shipper} />
                  </section>
                ))}
                <p className="fine">{CONTRACT_KEEPS}</p>
              </details>
            </section>
          </>
        ) : (
          <>
            {locked && <MoneyBar shipments={[shipment]} now={now} />}
            {list}
            {!full && (
              <p className="fine">
                {trips.map((t) => xlm(tripTotal(t))).join(" + ")}
                {trips.length > 1 && ` = ${xlm(trips.reduce((sum, t) => sum + tripTotal(t), 0n))}`} XLM.
                An invitation link works once, for 72 hours. Whoever opens it first gets the place.
              </p>
            )}
            {together && <p className="fine">{together}</p>}
            {noStop && <p className="fine no-stop">{noStop}</p>}
          </>
        )}
        {!elsewhere && trips.some(unlocked) && <p className="fine only-here">{ONLY_HERE}</p>}
        {sorry && (
          <p ref={toMiddle} className="note" role="alert">
            {sorry}
          </p>
        )}
        {desk}
        {folded && (
          <details className="places">
            <summary className="link">Change a company or the route</summary>
            {list}
          </details>
        )}
        {ready && !folded && list}
        <PlanEnds shipment={shipment} busy={at.busy || at.locking} onDelete={props.onDelete} />
      </div>
      {beside !== false && (
        <div className="art">
          <ShipmentArt shipment={shipment} now={now} />
        </div>
      )}
    </div>
  );
}
/** Why a plan can take no further trip. */
export const mostWords = (most: number) =>
  most === 3
    ? "This browser can play eight companies, enough for three trips. A longer shipment needs real companies that sign in themselves."
    : "Six trips is the most one shipment can hold.";

const second = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
/**
 * Whether the server shows what this page already knows. It may answer from a copy that is a few seconds old, so an old
 * answer is asked for again, and the page still says that it is busy. Nothing is sent.
 * again: how many more times, one second apart.
 */
async function shows(
  get: () => Promise<Shipment>,
  it: (trips: Trip[]) => boolean,
  again: number,
  wait: (ms: number) => Promise<void>,
): Promise<boolean> {
  for (let left = again; ; left--) {
    const answer = await get().catch(() => null);
    if (!answer) return false;
    if (it(answer.trips)) return true;
    if (!left) return false;
    await wait(1000);
  }
}
/** Whether the server shows every trip that was locked. */
export function locksSeen(
  get: () => Promise<Shipment>,
  locked: readonly number[],
  again = 5,
  wait = second,
): Promise<boolean> {
  const there = (trips: Trip[]) => {
    const shown = liveTrips(trips).filter((t) => !unlocked(t));
    return locked.every((position) => shown.some((t) => t.position === position));
  };
  return shows(get, there, again, wait);
}
/** Whether the server shows that a trip's money went back. */
export function backSeen(
  get: () => Promise<Shipment>,
  { position, attempt }: Pick<Trip, "position" | "attempt">,
  again = 5,
  wait = second,
): Promise<boolean> {
  const there = (trips: Trip[]) =>
    trips.some((t) => t.position === position && t.attempt === attempt && t.status === "refunded");
  return shows(get, there, again, wait);
}

/**
 * What the page says after a press that takes a trip's money back. The headline and the money line come from the
 * server, so the slip says that it is done only when the server shows it. Until then the trip itself says it.
 */
export async function afterBack(
  { words, back }: Pick<Said, "words" | "back">,
  seen: () => Promise<boolean>,
) {
  const shown = back && (await seen());
  return { done: shown ? words : null, said: shown ? "" : words };
}

/** What the page says after a press on Lock. */
export function afterLock(lock: Lock, trips: Trip[], who: string, read: boolean) {
  const wrong = lock.answer.kind !== "ok";
  return {
    words: lockedWords(lock, trips, who, read),
    /** Some of it failed, so the words get no check mark. */
    wrong,
    // What did lock is said beside the button, with why the rest did not. A press that locked nothing is a fault.
    sorry: wrong && !lock.locked.length && !lock.already.length,
  };
}

type PlanDeskProps = {
  office: Office;
  /** The shipment the page asked for. */
  id: string;
  shipment: Shipment;
  now: number;
  at: PlanState;
  onLocking(on: boolean): void;
  onLocked(lock: Lock, trips: Trip[]): Promise<void>;
  onFault(fault: unknown): void;
};
/**
 * The one press of the plan. It locks what this page shows at that moment, and nothing else. A company that is asked
 * for every signature reads each trip by itself before its device asks, and is asked once for a backup before that.
 */
function PlanDesk({ office, id, shipment, now, at, onLocking, onLocked, onFault }: PlanDeskProps) {
  const router = useRouter();
  const signIn = useSignIn();
  const { does, ...slip } = deskSlip(office, id, shipment, now, at);
  const { address } = office.me.signer;
  /** The demo's companies sign by themselves in this browser. Nobody is asked, so there is nothing to approve. */
  const asks = office.me.n === 9;
  // So how long all their locks take is said at once.
  const wait = useWait(
    at.locking,
    office.me,
    shipment.trips,
    isDemo(office.me) ? slip.small : undefined,
  );
  const passkey = address.startsWith("C");
  const { asked, ask, reply, done } = useApprovals();
  const [backup, setBackup] = useState(false);
  async function lockNow() {
    const lock = lockTrips(office, id, shipment, asks ? ask : undefined);
    if (!lock) return;
    onLocking(true);
    try {
      const said = await lock;
      done();
      await onLocked(said, liveTrips(shipment.trips).filter(unlocked));
    } catch (fault) {
      done();
      onFault(fault);
    } finally {
      onLocking(false);
    }
  }
  function press() {
    if (does === "next") {
      const next = inPlay(shipment.trips);
      // A trip whose carrier said nothing is nobody's next step.
      return router.push(
        `/shipments/${id}${next && !saidNothing(next) ? `/trips/${next.position}` : ""}`,
      );
    }
    if (does !== "lock") return;
    if (passkey && knownPasskeys(address).length < 2 && !askedForBackup(address)) return setBackup(true);
    void lockNow();
  }
  return (
    <section className="act bar" aria-label="What you can do" data-busy={slip.busy || undefined}>
      <p className="said done" role="status">
        {slip.done && (
          <>
            {!slip.wrong && <Check aria-hidden="true" />}
            <span>{slip.done}</span>
          </>
        )}
      </p>
      {slip.action && (
        <button
          type="button"
          className="press main"
          aria-disabled={(slip.busy && !at.locking) || undefined}
          aria-busy={at.locking || undefined}
          onClick={slip.busy ? undefined : press}
        >
          {at.locking && <i className="wait" aria-hidden="true" />}
          {slip.action}
        </button>
      )}
      {!does && !at.locking && gaps(shipment, now).length > 0 && (
        <Link className="link" href="/board">
          Done for now
        </Link>
      )}
      {(wait ?? slip.small) && <p className="fine">{wait ?? slip.small}</p>}
      {backup && (
        <BackupWindow
          money={xlm(moneyOf(liveTrips(shipment.trips).filter(unlocked)).toLock)}
          onClose={() => setBackup(false)}
          onSkip={() => {
            askedForBackup(address, true);
            setBackup(false);
            void lockNow();
          }}
          onAdd={async () => {
            setBackup(false);
            await signIn("backup");
          }}
        />
      )}
      {asked && (
        <ApprovalWindow
          approval={asked.approval}
          of={liveTrips(shipment.trips).length}
          shipper={shipment.shipper}
          how={passkey ? "passkey" : "wallet"}
          going={!asked.answer}
          asks={wait}
          onAnswer={(yes) => {
            // What the last trip waited for is over.
            asking.over();
            reply(yes);
          }}
        />
      )}
    </section>
  );
}

/** Plan the trips, invite the companies, and lock each trip's money. */
export const Plan = eachTurn(function Plan({ id }: { id: string }) {
  const office = useOffice();
  const online = useOnline();
  const read = useMemo(() => (office ? () => office.api.get(id) : null), [office, id]);
  const [locking, setLocking] = useState(false);
  const every = useCallback(
    // The tickets fill one by one while the locks land.
    (shipment?: Shipment) =>
      locking ? 1500 : pause(shipment?.trips ?? [], shipment?.ledger.at ?? undefined),
    [locking],
  );
  const { data, fault, reload } = usePolled(read, every);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [wrong, setWrong] = useState(false);
  const [sorry, setSorry] = useState<ReactNode>();
  const [links, setLinks] = useState<Record<string, string>>({});
  /** The trip whose money is on its way back, and what each trip's last press said. */
  const [returning, setReturning] = useState<number | null>(null);
  const [said, setSaid] = useState<Record<number, string>>({});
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

  const wait = useWait(returning !== null, office?.me ?? null, data?.trips ?? []);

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
      setSorry(<SorryLine fault={error} who={who} online={online} />);
      fine = false;
    }
    await reload();
    setBusy(false);
    return fine;
  };
  async function invite(at: Office, whole: Shipment, slot: string, label: string) {
    const made = await inviteTo(at, location.origin, id, whole, slot, label);
    setLinks((last) => ({ ...last, ...made }));
  }
  const elsewhere = !office.held(id)?.order;
  /** What a trip's carrier on another device needs, once the trip is locked. */
  const hand = (trip: Trip) => {
    const seed = seedToHand(trip, office.held(id), office.seats);
    return seed && loggerLink(location.origin, id, trip.position, seed);
  };
  async function back(trip: Trip) {
    const press = busy || locking ? null : giveBack(office as Office, id, shipment, trip);
    if (!press) return;
    setReturning(trip.position);
    setDone(null);
    const now = await afterBack(await press, () => backSeen(() => (office as Office).api.get(id), trip));
    await reload();
    setWrong(false);
    setDone(now.done);
    setSaid((last) => ({ ...last, [trip.position]: now.said }));
    setReturning(null);
  }
  const at = { locking, busy: busy || returning !== null, online, done, wrong };
  const desk = (
    <PlanDesk
      office={office}
      id={id}
      shipment={shipment}
      now={now}
      at={at}
      onLocking={(on) => {
        setLocking(on);
        if (!on) return;
        setDone(null);
        setSorry(undefined);
      }}
      onFault={(error) => setSorry(sorryWords(error, who, online).head)}
      onLocked={async (lock, trips) => {
        const all = lock.answer.kind === "ok";
        // Locks that all landed are there for sure, so an old copy is waited for longer.
        const read = await locksSeen(() => office.api.get(id), lock.locked, all ? 20 : undefined);
        const { words, wrong, sorry } = afterLock(lock, trips, who, read);
        setWrong(wrong);
        if (sorry) setSorry(words);
        else setDone(words);
        await reload();
        // On the guided path the seat moves on by itself. A wallet stays on its own screen.
        const first = trips.length === liveTrips(shipment.trips).length;
        if (all && read && first && office.me.n !== 9) setMoveOn(true);
      }}
    />
  );
  return (
    <>
      <PlanView
        desk={desk}
        shipment={shipment}
        me={office.me}
        now={now}
        at={at}
        links={links}
        sorry={sorry}
        stale={shipment.ledger.stale ? staleWords(shipment.ledger) : undefined}
        together={elsewhere ? null : signTogether(shipment, office.seats)}
        elsewhere={elsewhere}
        hand={hand}
        onDraft={(draft) => run(({ api }) => api.savePlan(id, shipment.revision, draft))}
        onInvite={async (slot, label) => void (await run((at) => invite(at, shipment, slot, label)))}
        onDelete={async () => {
          if (busy || locking) return;
          setBusy(true);
          setSorry(undefined);
          try {
            await deleteDraft(office, id);
            router.push("/board");
          } catch (error) {
            const { head, line } = sorryWords(error, who, online);
            setSorry(`${head} ${line}`.trim());
            setBusy(false);
          }
        }}
        onMine={async (position) => void (await run((at) => takeStop(at, id, position)))}
        onRemove={async (slot) => {
          let words = "";
          const gone = await run(async (at) => {
            words = await takeOff(at, id, shipment, slot);
            // Its link opens nothing any more, so the page does not offer it.
            setLinks(({ [slot]: _, ...rest }) => rest);
          });
          if (!gone) return;
          setWrong(false);
          setDone(words);
        }}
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
              said={(returning === trip.position && wait) || said[trip.position]}
              elsewhere={elsewhere}
              passkey={office.me.signer.address.startsWith("C")}
              onTakeBack={back}
              onAgain={(from, to) =>
                run(async (at) => {
                  const carrier = await planAgain(at, id, shipment, from, to);
                  if (typeof carrier === "string")
                    return setLinks(({ [`carrier:${from.position}`]: _, ...rest }) => rest);
                  // The new try has its own logger, so its link is made from the plan as it is now.
                  const again = await at.api.get(id);
                  await invite(at, again, `carrier:${from.position}`, carrier.label);
                })
              }
              onSpare={(from) => run((at) => seatSpare(at, id, from.position))}
            />
          )
        }
      />
    </>
  );
});
export type Run = (work: (office: Office) => Promise<unknown>) => Promise<boolean>;
