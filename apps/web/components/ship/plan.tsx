"use client";

import { LADDER, moneyOf, PROVE_SECS } from "@steed/sdk/shipment";
import type { Company, Draft, Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { Waybill } from "@steed/sdk/waybill-types";
import { Check } from "lucide-react";
import { useRouter } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { isDemo } from "../../lib/ship/acting";
import { ELSEWHERE, ONLY_HERE, signedBefore, type ToHand } from "../../lib/ship/agreed";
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
  handTo,
  handWaits,
  inviteLink,
  inviteTo,
  lockedWords,
  type Office,
  pause,
  planAgain,
  type Said,
  seatSpare,
  sorryWords,
  staleWords,
  takeOff,
  takeStop,
  untilRead,
  useOffice,
  useOnline,
  usePolled,
  waybillsOf,
} from "../../lib/ship/office";
import { seatIn } from "../../lib/ship/private/stop";
import type { Vouched } from "../../lib/ship/private/vouch";
import {
  ALL_PASSKEYS_LOST,
  BAD_REPLY,
  FULL,
  LINK_AGAIN,
  NOT_CHECKED,
  ONE_LINK,
  REMOVED_KEEPS,
  signsHere,
} from "../../lib/ship/private/words";
import { askedForBackup, backupFirst, keepLinks, linksOf, saidNothing } from "../../lib/ship/store";
import { eachTurn } from "../../lib/ship/turn";
import { type Seat, ShipFault, type SlipProps } from "../../lib/ship/types";
import { clock, day, hours, statusTone, statusWords, xlm } from "../../lib/ship/words";
import { promptsFor, SIGN_APART } from "./apart";
import { MoneyBar } from "./board";
import { useVouched, vouchedAs } from "./company";
import { useWait } from "./desk";
import { useNews, useTarget } from "./focus";
import { useCopied } from "./journey";
import { useFits } from "./live-map";
import { keptName, LoggerLink } from "./logger-link";
import { wayOf } from "./map-facts";
import { ClosedHere, Loading, SignedOut, SorryLine, SorryPage, Stale, useHeader } from "./office-parts";
import { orderLines } from "./order-text";
import { CopyOrder, Replace } from "./replace";
import { BESIDE, byWords, Disc, piece, ShipmentArt } from "./route-art";
import { useSignIn } from "./sign-in";
import { Field, TripForm } from "./trip-form";
import { Whole } from "./whole";
import { ApprovalWindow, BackupWindow, CONTRACT_KEEPS, TermLines, useApprovals } from "./windows";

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
      : ["Check it, then lock it.", ""];
  if (open.length === trips.length || locking) return plan;
  const fixed =
    "Locked terms cannot be edited. To change a trip that has not started, take its money back first.";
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
/** Which order this is, above the headline. */
export const orderName = (shipment: Shipment) => `Order ${numberOf(shipment)}.`;

/**
 * What a shipper has to know before it locks: a pickup takes two signatures. Null when this browser holds both keys of
 * every pickup that is still to come.
 */
export function signTogether(shipment: Shipment, seats: readonly Seat[]): string | null {
  const here = (company: Company | null) =>
    !!company && seats.some((seat) => seatIn(seat, shipment.id).signer.address === company.address);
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
/** What nobody can undo, over the button that starts it. The page above says it whole. */
const NO_STOP = "Nobody can stop a trip after its pickup.";
type PlanSlip = Omit<SlipProps, "onPress"> & {
  does: "lock" | "next" | "invite" | "later" | null;
  /** The place that needs an invitation next. */
  slot?: string;
  /** What to check before the press, over the button. */
  before?: string;
};
/** How often the shipper is asked for these locks. The demo's own companies sign without asking anybody. */
const asksFor = (me: Pick<Seat, "name"> & Partial<Pick<Seat, "n" | "signer">>, trips: number) =>
  promptsFor(me, trips) ??
  (me.n && isDemo({ n: me.n, name: me.name })
    ? "The keys are in this browser, so nothing will ask you."
    : `You sign ${trips === 1 ? "once" : `${times(trips)}, once a trip`}.`);
/**
 * The slip under a plan: what a press would lock, or why nothing can be locked yet. signed: this browser's notes hold
 * a lock with the very terms of every trip that waits (signedBefore in agreed.ts). here: this browser wrote the order.
 */
export function planSlip(
  shipment: Shipment,
  me: Pick<Seat, "name"> & Partial<Pick<Seat, "n" | "signer">>,
  now: number,
  at: PlanState,
  signed = false,
  here = true,
): PlanSlip {
  const trips = liveTrips(shipment.trips);
  const open = trips.filter(unlocked);
  const slip = (action: string, small: string, does: PlanSlip["does"], before?: string): PlanSlip => ({
    who: `You are ${me.name}, the shipper.`,
    action,
    small,
    before,
    done: at.done,
    wrong: at.wrong,
    busy: does === null,
    does,
  });
  if (at.locking)
    return slip(
      `Locking ${xlm(moneyOf(open).toLock)} XLM`,
      open.length > 1
        ? `${capital(number(open.length))} waybills, one after another. About ${5 * open.length + 5} seconds.`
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
  const missing = gaps(shipment, now);
  const [gap] = missing;
  if (gap) {
    const called = ({ label, kind, position }: typeof gap) =>
      label ??
      (kind === "stop"
        ? shipment.stops.find((s) => s.position === position)?.name
        : `Trip ${position}'s carrier`);
    const places = trips.length + shipment.stops.length;
    const small =
      open.length === trips.length
        ? `${places - missing.length} of ${places} have accepted. ${ONE_LINK}`
        : `${called(gap)} has not accepted yet. Every company on a trip must accept before that trip is locked.`;
    // In the order of the list on the page: a stop stands before the trip that leaves it.
    const line = (one: typeof gap) => 2 * one.position - (one.kind === "carrier" ? 1 : 0);
    const [next] = missing.filter((g) => !g.label || g.over).sort((a, b) => line(a) - line(b));
    if (next) {
      const who = called(next);
      const plain = !who || who === NEW_STOP.name ? placeName(next.slot) : who.replace(/^Trip/, "trip");
      return { ...slip(`Next: invite ${plain}`, small, "invite"), slot: next.slot };
    }
    // The answers come in their own time, so there is nothing to wait for on this page.
    return slip("Done for now", small, "later");
  }
  if (!at.online) return slip(lock, "Needs a connection", null);
  if (at.busy) return slip(lock, "Saving the plan first.", null);
  // Only terms this browser signed before go out as a copy. Any other press signs new terms.
  if (open.length === trips.length || !signed || open.every((t) => t.attempt > 0))
    return slip(
      lock,
      asksFor(me, open.length),
      "lock",
      `Check ${open.length === 1 ? "the carrier's name and address" : "the names and addresses"} above. ${NO_STOP}`,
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

/**
 * The link of each place that has an invitation. A private order works it out again, so every browser that wrote the
 * order can show it. The browser's own note comes first.
 */
export const planLinks = (
  origin: string,
  { invites = [] }: Pick<Shipment, "invites">,
  kept: { [slot: string]: string },
) => ({
  ...Object.fromEntries(
    invites.flatMap(({ slot, token }) => (token ? [[slot, inviteLink(origin, token)]] : [])),
  ),
  ...kept,
});

/** The places of a plan that somebody has. */
const slotsTaken = (shipment: Shipment) => [
  ...shipment.stops.filter((s) => s.company).map((s) => `stop:${s.position}`),
  ...liveTrips(shipment.trips)
    .filter((t) => t.carrier)
    .map((t) => `carrier:${t.position}`),
];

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
  me: Pick<Seat, "n" | "name"> & Partial<Pick<Seat, "signer">>;
  now: number;
  at: PlanState;
  /** The invitation link of each place: planLinks. */
  links: Record<string, string>;
  /** What the check said about each made address, under vouchedAs. */
  vouched?: ReadonlyMap<string, Vouched["kind"]>;
  stale?: string;
  /** What a pickup between two devices takes (signTogether). */
  together?: string | null;
  /** This browser did not write the order, so it can neither change the plan, nor invite, nor lock. */
  elsewhere?: boolean;
  /** The link that gives a trip's carrier on another device the key of its logger, and who may have it. */
  hand?(trip: Trip): (ToHand & { link: string }) | null;
  /** Whether that link is missing only because Stellar did not answer. */
  silent?(trip: Trip): boolean;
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

/** Copies a link that has to reach somebody else. Its text stands in a field where one is asked for, or where the copy failed. */
export function CopyLink(props: {
  link: string;
  name: string;
  label: ReactNode;
  field?: boolean;
  /** A button that does not ask for attention. */
  quiet?: boolean;
  /** Said once it is copied. */
  what?: string;
}) {
  const { link, name, label, field = true, quiet, what } = props;
  const [copied, setCopied] = useCopied();
  return (
    <p className={field || copied === false ? "copy" : "copy bare"}>
      {(field || copied === false) && (
        <input readOnly value={link} aria-label={name} onFocus={(e) => e.target.select()} />
      )}
      <button
        type="button"
        className={quiet ? "link" : "press short"}
        onClick={() =>
          (navigator.clipboard?.writeText(link) ?? Promise.reject()).then(
            () => setCopied(true),
            () => setCopied(false),
          )
        }
      >
        {copied ? "Copied" : label}
      </button>
      {copied && what && <small role="status">{what}</small>}
      {copied === false && <small role="alert">Copy it from the field.</small>}
    </p>
  );
}

/** One place of the plan: who has it, or how it gets somebody. Its state and its one button stand at the right. */
function Place(props: {
  slot: string;
  company: Company | null;
  /** The name that the row already has: a stop's own, or the carrier's once there is one. */
  shown?: string;
  invite?: { label: string; expiresAt: number; bad?: true };
  link?: string;
  /** The link that lets the company in this place back in. A private order's. */
  back?: string;
  /** What the check said about each made address, under vouchedAs. */
  vouched?: ReadonlyMap<string, Vouched["kind"]>;
  now: number;
  busy: boolean;
  /** Undefined in a browser that cannot invite. */
  onInvite?: PlanActions["onInvite"];
  /** Undefined where it is too late to take the company off the plan. */
  onRemove?: PlanActions["onRemove"];
  /** Undefined for a carrier's place: a shipper cannot carry its own trip. */
  onMine?(): void;
}) {
  const { slot, company, shown, invite, link, back, now, busy } = props;
  const { onInvite, onRemove, onMine } = props;
  const [typed, setTyped] = useState("");
  const [nameless, setNameless] = useState(false);
  const off = (label: "Remove" | "Cancel", what: string) =>
    onRemove && (
      <button
        type="button"
        className="link"
        aria-label={what}
        aria-disabled={busy || undefined}
        onClick={() => !busy && onRemove(slot)}
      >
        {label}
      </button>
    );
  if (company) {
    const name = company.name ?? shown ?? shortAddress(company.address);
    // An address made for this order says nothing of who is behind it, until Stellar said that this company signed for
    // it. Only then is the company known by its own address. Until then the one that signs stands here.
    const said = company.usual ? props.vouched?.get(vouchedAs(slot, company)) : undefined;
    const usual = said === "ok" ? company.usual : undefined;
    return (
      <>
        <p className="holder">
          <Who company={company} here={shown} />{" "}
          <Address company={usual ? { ...company, address: usual } : company} />
        </p>
        {company.usual && !usual && (
          <p className="note">{said && said !== "ok" ? FULL[said] : NOT_CHECKED}</p>
        )}
        {usual && (
          <>
            <CopyLink
              link={usual}
              name={`The address of ${name}`}
              label={
                <>
                  Copy<span className="vh"> the address of {name}</span>
                </>
              }
              field={false}
              quiet
            />
            <p className="fine">{signsHere(shortAddress(company.address))}</p>
          </>
        )}
        <p className="state">
          <span className="yes">
            <Check aria-hidden="true" />
            Accepted
          </span>{" "}
          {off(
            "Remove",
            `Remove ${company.name ?? shortAddress(company.address)} from ${placeName(slot)}`,
          )}
        </p>
        {back && (
          <CopyLink
            link={back}
            name="Invitation link"
            label={LINK_AGAIN.press}
            what={LINK_AGAIN.what(name)}
            field={false}
            quiet
          />
        )}
      </>
    );
  }
  const over = !!invite && invite.expiresAt <= now;
  // A stop is invited by the name it has on the route. A carrier has none before the shipper writes it.
  const label = invite?.label ?? (shown === NEW_STOP.name ? "" : (shown ?? ""));
  const send = (name: string) => !busy && name && void onInvite?.(slot, name);
  // Somebody answered with something that does not check: the place has nobody until it is cleared.
  if (invite?.bad)
    return (
      <>
        {/* A stop named after its company says the name once. */}
        {label !== shown && (
          <p className="holder">
            <b>{label}</b>
          </p>
        )}
        <div className="state">{off("Remove", `Remove ${label} from ${placeName(slot)}`)}</div>
        <p className="note">{BAD_REPLY}</p>
      </>
    );
  if (!label)
    return onInvite ? (
      <form
        className="asks"
        onSubmit={(event) => {
          event.preventDefault();
          setNameless(!typed.trim());
          if (typed.trim()) return send(typed.trim());
          event.currentTarget.querySelector("input")?.focus();
        }}
      >
        <Field
          label={shown ? "Company" : "Carrier's name"}
          value={typed}
          onChange={setTyped}
          max={60}
          fault={
            nameless && !typed.trim()
              ? `First write the ${shown ? "company" : "carrier"}'s name.`
              : undefined
          }
        />
        <button type="submit" className="press short" aria-disabled={busy || undefined}>
          Make link<span className="vh"> for {placeName(slot)}</span>
        </button>
      </form>
    ) : (
      <p className="state">
        <span className="no">Nobody is invited yet</span>
      </p>
    );
  return (
    <>
      {invite && label !== shown && (
        <p className="holder">
          <b>{label}</b>
        </p>
      )}
      <div className="state">
        <span className="no">{over ? "The link ran out" : invite ? "Waiting" : ""}</span>
        {invite && !over && off("Cancel", `Cancel the invitation for ${label}`)}
        {onMine && (!invite || over) && (
          <button
            type="button"
            className="link"
            aria-disabled={busy || undefined}
            onClick={() => !busy && onMine()}
          >
            This is us<span className="vh">: {shown}</span>
          </button>
        )}
        {!onInvite ? null : link && invite && !over ? (
          <CopyLink key={link} link={link} name="Invitation link" label="Copy link" field={false} />
        ) : (
          <button
            type="button"
            className="press short"
            aria-disabled={busy || undefined}
            onClick={() => send(label)}
          >
            {invite ? "Make a new link" : "Make link"}
            <span className="vh"> for {label}</span>
          </button>
        )}
      </div>
      {onInvite && invite && !over && !link && (
        <p className="fine">The link is not in this browser any more. A new one ends the old one.</p>
      )}
    </>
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
            <tr key={position} data-locked={(locking && status === "open") || undefined}>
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

/** The deadlines that a lock at this moment would sign: one line for the whole order, and each trip's own under it. */
function LockTimes({ trips, now }: { trips: Trip[]; now: number }) {
  const each = trips.flatMap((trip) => {
    const words = lockedNowWords(trip.terms, now);
    return words ? [{ n: trip.position, words }] : [];
  });
  const last = Math.max(...trips.map((trip) => trip.terms.deliverBy).filter((by) => !isClock(by)));
  if (each.length < 2)
    return each.map(({ n, words }) => (
      <p key={n} className="fine lock-times">
        {words}
      </p>
    ));
  return (
    <details className="lock-times">
      <summary className="fine">
        If you lock now, the box is there by {day(now + last)}, {hours(now + last)} UTC at the latest.{" "}
        <span className="link">Every deadline</span>
      </summary>
      {each.map(({ n, words }) => (
        <p key={n} className="fine">
          Trip {n}. {words}
        </p>
      ))}
    </details>
  );
}

/** The plan: who carries what, for how much and by when, then the lock, then every place with its company. */
export function PlanView(props: PlanProps) {
  const { shipment, me, now, at, links, stale, together, extra, desk, onDraft } = props;
  const { elsewhere, hand } = props;
  const onInvite = elsewhere ? undefined : props.onInvite;
  /** For a place whose company can still be taken off, or whose invitation nobody has answered yet. */
  const remover = (slot: string) =>
    elsewhere || at.locking || (inPlace(shipment, slot) && !removable(shipment, slot))
      ? undefined
      : props.onRemove;
  const [editing, setEditing] = useState<string | null>(null);
  /** The prices, the deadlines and what changes them are asked for while the companies are invited. */
  const [whole, setWhole] = useState(false);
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
  const invite = (slot: string) =>
    shipment.invites?.find((i) => i.slot === slot && (i.bad || !i.acceptedBy));
  const back = (slot: string) =>
    shipment.invites?.some((i) => i.slot === slot && i.token) ? links[slot] : undefined;
  // What a private order's shipper has to know, if its company is a passkey.
  const lost = shipment.privacy && me.signer?.address.startsWith("C") && ALL_PASSKEYS_LOST;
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
  const inviting = !full && unsent;
  const locked = moneyOf(trips).locked + moneyOf(trips).carriers + moneyOf(shipment.trips).back > 0n;
  const list = (
    <>
      <ol className="crew" aria-label="Stops and trips, in order">
        {shipment.stops.map((stop, n) => {
          const trip = trips.find((t) => t.position === stop.position + 1);
          const [here, there] = [`stop:${stop.position}`, `carrier:${stop.position + 1}`];
          const carries = trip?.carrier ? carrierName(trip) : invite(there)?.label;
          // After a lock, or once it was planned again, a trip says everything about itself.
          const full = !unsent || whole || !!trip?.attempt;
          // A private order has no logger link: the key stands in the carrier's own page.
          const handed = trip && !shipment.privacy && hand?.(trip);
          return [
            <li key={here} id={`stop-${stop.position}`} className="halt">
              <Disc />
              <div className="name">
                <h2>{stop.name}</h2>
                <p>
                  {stop.place}.{" "}
                  {!n
                    ? "Hands the box over"
                    : trip
                      ? "Signs for it, then hands it on"
                      : "Signs for it at the end"}
                </p>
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
                    shown={stop.name}
                    company={stop.company}
                    invite={invite(here)}
                    link={links[here]}
                    back={back(here)}
                    vouched={props.vouched}
                    now={now}
                    busy={at.busy}
                    onInvite={onInvite}
                    onRemove={remover(here)}
                    onMine={elsewhere ? undefined : () => void props.onMine?.(stop.position)}
                  />
                  {draft && !stop.company && (whole || stop.name === NEW_STOP.name) && (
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
                  <h2>{carries ?? `Trip ${trip.position}`}</h2>
                  <p>
                    {carries && `Carries trip ${trip.position}`}
                    {carries
                      ? `${byWords(trip.mode)}, `
                      : trip.mode !== "other" && `${MODES[trip.mode]}, `}
                    {trip.attempt > 0 && `${tries(trip.attempt)} try, `}
                    {xlm(tripTotal(trip))} XLM
                  </p>
                </div>
                <i className={piece[wayOf(trip, now)]} aria-hidden="true" />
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
                      shown={carries}
                      company={trip.carrier}
                      invite={invite(there)}
                      link={links[there]}
                      back={back(there)}
                      vouched={props.vouched}
                      now={now}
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
                    {full && (
                      <>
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
                      </>
                    )}
                    {handed && (
                      <LoggerLink hand={handed} now={trip.carrier?.name} quiet={handed.here}>
                        <CopyLink
                          link={handed.link}
                          name={`The logger link for ${keptName(handed)}`}
                          label={`Copy the logger link for ${keptName(handed)}`}
                          field={false}
                        />
                      </LoggerLink>
                    )}
                    {!shipment.privacy && props.silent?.(trip) && (
                      <p className="fine">
                        Stellar is not answering. The logger link comes back when it does.
                      </p>
                    )}
                    {full && extra?.(trip)}
                  </div>
                )}
              </li>
            ),
          ];
        })}
      </ol>
      {!elsewhere && unsent && accepted && (
        <p className="fine wrong-one">
          Is one of them wrong? Remove it now and invite again. After the lock you cannot.
          {shipment.shipmentId &&
            " The first and the last stop cannot change, because the plan is sealed."}
          {shipment.privacy && ` ${REMOVED_KEEPS}`}
        </p>
      )}
      {unsent && (
        <button
          type="button"
          className="link whole-plan"
          aria-expanded={whole}
          onClick={() => setWhole(!whole)}
        >
          {draft ? "Change the stops, the prices or the deadlines" : "Show the prices and the deadlines"}
        </button>
      )}
      {draft && whole && (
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
      {trips.length > 1 && (!unsent || whole) && (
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
        {/* While the companies are invited, what to do comes before what is sent. */}
        <p className="lead order">{inviting ? line : order.join(" ")}</p>
        {!ready && (inviting || line) && (
          <p className="fine under">{inviting ? order.join(" ") : line}</p>
        )}
        {elsewhere && <p className="note elsewhere">{ELSEWHERE}</p>}
        {/* Not while the locks are on their way: it would push the table down as each trip locks. */}
        {!elsewhere &&
          !at.locking &&
          trips.some((t) => t.status === "open" || t.status === "waiting") && (
            <p className="fine too-late">
              It is too late to remove a company from a locked trip. Take back the trip's money before
              the pickup to change its carrier.
            </p>
          )}
        {ready ? (
          <>
            {locked && <MoneyBar shipments={[shipment]} now={now} />}
            <Terms trips={at.locking ? trips : waiting} now={now} locking={at.locking} />
            <LockTimes trips={waiting} now={now} />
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
              {line && <p>{line}</p>}
              {together && <p>{together}</p>}
              {lost && <p>{lost}</p>}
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
            <details className="know" open={!inviting || undefined}>
              <summary className="link">What to know before the lock</summary>
              {!full && (
                <p className="fine">
                  {trips.map((t) => xlm(tripTotal(t))).join(" + ")}
                  {trips.length > 1 && ` = ${xlm(trips.reduce((sum, t) => sum + tripTotal(t), 0n))}`}{" "}
                  XLM.
                </p>
              )}
              {together && <p className="fine">{together}</p>}
              {noStop && <p className="fine no-stop">{noStop}</p>}
              {lost && <p className="fine">{lost}</p>}
            </details>
          </>
        )}
        {!elsewhere && trips.some(unlocked) && <p className="fine only-here">{ONLY_HERE}</p>}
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
  /** What the last change that did not work said. It stands over the button, where the person looks. */
  sorry?: ReactNode;
  onLocking(on: boolean): void;
  onLocked(lock: Lock, trips: Trip[]): Promise<void>;
  onFault(fault: unknown): void;
};
/**
 * The one press of the plan. It locks what this page shows at that moment, and nothing else. A company that is asked
 * for every signature reads each trip by itself before its device asks, and is asked once for a backup before that.
 */
function PlanDesk(props: PlanDeskProps) {
  const { office, id, shipment, now, at, sorry, onLocking, onLocked, onFault } = props;
  const router = useRouter();
  const signIn = useSignIn();
  const { does, before, slot, ...slip } = deskSlip(office, id, shipment, now, at);
  useNews(at.locking);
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
    if (does === "later") return router.push("/board");
    if (does === "invite") {
      const place = document.getElementById(
        `${slot?.replace("carrier:", "trip-").replace("stop:", "stop-")}`,
      );
      const first = place?.querySelector<HTMLElement>("input, .press");
      first?.scrollIntoView({ block: "center" });
      return first?.focus({ preventScroll: true });
    }
    if (does === "next") {
      const next = inPlay(shipment.trips);
      // A trip whose carrier said nothing is nobody's next step.
      return router.push(
        `/shipments/${id}${next && !saidNothing(next) ? `/trips/${next.position}` : ""}`,
      );
    }
    if (does !== "lock") return;
    if (backupFirst(address)) return setBackup(true);
    void lockNow();
  }
  return (
    <section className="act bar" aria-label="What you can do" data-busy={slip.busy || undefined}>
      {sorry && (
        <p className="note" role="alert">
          {sorry}
        </p>
      )}
      <p className="said done" role="status">
        {slip.done && (
          <>
            {!slip.wrong && <Check aria-hidden="true" />}
            <span>{slip.done}</span>
          </>
        )}
      </p>
      {before && !at.locking && <p className="before">{before}</p>}
      {slip.action && (
        <button
          type="button"
          className={does === "later" ? "press wide" : "press main"}
          aria-disabled={(slip.busy && !at.locking) || undefined}
          aria-busy={at.locking || undefined}
          onClick={slip.busy ? undefined : press}
        >
          {at.locking && <i className="wait" aria-hidden="true" />}
          {slip.action}
        </button>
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
  // Each made address of a stop is asked about after each read, so that the plan can say whose it is.
  const places = useMemo(
    () =>
      (data?.stops ?? []).flatMap(({ position, company }) =>
        company?.usual ? [{ slot: `stop:${position}`, company }] : [],
      ),
    [data],
  );
  const [vouched] = useVouched(id, places);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [wrong, setWrong] = useState(false);
  const [sorry, setSorry] = useState<ReactNode>();
  /** The links made since this page was opened. The browser's own notes have the older ones. */
  const [made, setMade] = useState<Record<string, string>>({});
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
  // A link is good for one company. Once its place is taken, or its time is over, this browser forgets it.
  useEffect(() => {
    if (!data) return;
    const over = gaps(data, data.ledger.at ?? 0).filter((gap) => gap.over);
    keepLinks(id, {}, [...over.map((gap) => gap.slot), ...slotsTaken(data)]);
  }, [id, data]);

  /** The waybills that the ledger showed since this page was opened. What a waybill's lock says never changes. */
  const [waybills, setWaybills] = useState<ReadonlyMap<string, Waybill>>(new Map());
  /** Stellar gave no answer about them. It is asked again soon, and not only at the plan's next read. */
  const [unread, setUnread] = useState(false);
  useEffect(() => {
    // A private order has no link to give. Its carrier reads the key in its own page.
    if (!office || !data || data.privacy) return;
    return untilRead(() => waybillsOf(office, id, data.trips), {
      keep: (found) => found.size && setWaybills((last) => new Map([...last, ...found])),
      silent: setUnread,
    });
  }, [office, id, data]);

  useHeader(office, data ?? null, data?.ledger.stale);
  useTarget(!!data);
  if (office === null) return <SignedOut />;
  if (!office || (!data && fault === undefined)) return <Loading />;
  const who = office.me.name;
  if (!data) return <SorryPage fault={fault} who={who} online={online} onRetry={reload} />;
  if (data.privacy === "closed") return <ClosedHere shipment={data} />;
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
  async function invite(at: Office, slot: string, label: string) {
    const links = await inviteTo(at, location.origin, id, slot, label);
    keepLinks(id, links);
    setMade((last) => ({ ...last, ...links }));
  }
  /** The link of an empty place opens nothing any more, so the page does not offer it. */
  const forget = (slot: string) => {
    keepLinks(id, {}, [slot]);
    setMade(({ [slot]: _, ...rest }) => rest);
  };
  const elsewhere = !office.held(id)?.order;
  /** What a trip's carrier on another device needs, once the trip is locked. */
  const hand = (trip: Trip) => handTo(office, location.origin, id, trip, waybills);
  const silent = (trip: Trip) => unread && handWaits(office, id, trip, waybills);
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
      sorry={sorry}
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
        links={planLinks(location.origin, shipment, { ...linksOf(id), ...made })}
        vouched={vouched}
        stale={shipment.ledger.stale ? staleWords(shipment.ledger) : undefined}
        together={elsewhere ? null : signTogether(shipment, office.seats)}
        elsewhere={elsewhere}
        hand={hand}
        silent={silent}
        onDraft={(draft) => run(({ api }) => api.savePlan(id, shipment.revision, draft))}
        onInvite={async (slot, label) => void (await run((at) => invite(at, slot, label)))}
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
            forget(slot);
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
                  if (typeof carrier === "string") return forget(`carrier:${from.position}`);
                  await invite(at, `carrier:${from.position}`, carrier.label);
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
