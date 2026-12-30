"use client";

import "./stops.css";
import type { InvitePreview } from "@steed/sdk/shipment-wire";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { faultWords } from "../../lib/ship/client";
import { JoinFault } from "../../lib/ship/join";
import { canStore, change, StoreFault } from "../../lib/ship/store";
import { type Seat, ShipFault } from "../../lib/ship/types";
import { xlm } from "../../lib/ship/words";
import { SIGN_APART } from "./apart";
import {
  deadlines,
  Fault,
  forgettable,
  Loading,
  NoCompany,
  type Session,
  useSeatHeader,
  useSession,
} from "./company";
import { calledOwn, useOwn, useSignIn } from "./sign-in";

type Place = { pathname: string; search: string; hash: string };

/** Takes the invitation out of the address bar. What stands after a dot is the trip's simulated logger seed. */
export function takeToken(place: Place, history: Pick<History, "state" | "replaceState">) {
  const [, token, seed = null] = /^#([a-f0-9]{64})(?:\.([a-f0-9]{64}))?$/.exec(place.hash) ?? [];
  if (place.hash) history.replaceState(history.state, "", place.pathname + place.search);
  return token ? { token, seed } : null;
}

/** Keeps a trip's simulated logger seed in this browser, for the record made on that trip. */
export function keepSeed(shipmentId: string, position: number, seed: string) {
  change((store) => {
    store.loggers[`${shipmentId}/${position}`] = seed;
  });
}

export function inviteFault(fault: unknown, shipper: string): [string, string] {
  if (fault instanceof StoreFault)
    return ["This browser cannot keep this trip’s key.", "Nothing was accepted. Try another browser."];
  const status = fault instanceof ShipFault ? fault.status : 0;
  if (fault instanceof ShipFault && fault.code === "EXPIRED")
    return ["This invitation ran out.", `Invitations last 72 hours. Ask ${shipper} for a new one.`];
  if (status === 401) return ["Your sign-in ran out.", "Press accept again."];
  if (status === 403) {
    // The client knows the cause: this page's web address, or a sign-in that another tab replaced. Loading this page
    // again would lose the invitation, and the next press signs in anew.
    const [head, line] = faultWords(fault);
    return [head, (fault as ShipFault).code === "NOT_AUTHORIZED" ? "Press accept again." : line];
  }
  if (status === 404) return ["This invitation was already used, or was taken back.", ""];
  if (status === 429) return ["Too many tries.", "Wait a minute, then try again."];
  if (status === 503) return ["Busy. Try again in a minute.", ""];
  if (status === 400)
    return ["A carrier cannot also be the shipper or a stop on its own trip.", "Use another address."];
  return ["Steed did not answer.", "The invitation may have been accepted. Try again."];
}

/** own: the company that is signed in. key: one made in this browser. */
type How = "own" | "key";

/**
 * What one visit to the invitation has done: the company each way of accepting brought, the company an accept was sent
 * as, and the shipment once the server said yes. out: the server said that nobody is signed in any more.
 */
export type Joined = Partial<Record<How, Seat>> & { sent?: Seat; id?: string; out?: boolean };
/** The way whose accept was sent. It may have landed, so no other company is offered after it. */
export const sentAs = ({ sent, own }: Joined): How | null =>
  !sent ? null : sent === own ? "own" : "key";

/**
 * Accepts an invitation. Null when it worked, else what to say. The server may have accepted and lost only its answer,
 * and it answers the same company again, but no other one. So once an accept is sent, its company is the only one used.
 */
export async function acceptInvite({
  how,
  joined,
  session,
  link,
  position,
  shipper,
}: {
  how: How;
  joined: Joined;
  session: Pick<Session, "join" | "api">;
  link: { token: string; seed: string | null };
  position: number;
  shipper: string;
}): Promise<[string, string] | null> {
  delete joined.out;
  if (!joined.id) {
    // Before the invitation is used up: a browser that keeps nothing cannot make this trip's record.
    if (link.seed && !joined.sent && !canStore()) return inviteFault(new StoreFault(), shipper);
    let company: Seat;
    try {
      if (sentAs(joined) === "key") company = joined.sent as Seat;
      else if (how === "own") {
        // Whoever is signed in at this press. It can be another company than at the last one.
        const now = await session.join("own");
        if (joined.own?.signer.address !== now.signer.address) {
          joined.own = now;
          delete joined.sent;
        }
        company = joined.own as Seat;
      } else company = joined.sent ?? joined.key ?? (await session.join("key"));
    } catch (error) {
      if (error instanceof StoreFault) return inviteFault(error, shipper);
      if (error instanceof JoinFault) return error.words;
      return ["No company was connected.", "Nothing was accepted. Try again."];
    }
    joined[how] ??= company;
    const sentBefore = !!joined.sent;
    joined.sent = company;
    try {
      joined.id = (await session.api(company).accept(link.token)).id;
    } catch (error) {
      const status = error instanceof ShipFault ? error.status : 0;
      // This company cannot take the invitation, so the next press may bring another.
      if (status === 400 || status === 403) {
        delete joined.sent;
        for (const way of ["own", "key"] as const) if (joined[way] === company) delete joined[way];
      }
      // The server said no to the only accept there was.
      else if (!sentBefore && status >= 400 && status < 500) delete joined.sent;
      if (status === 401) joined.out = true;
      return inviteFault(error, shipper);
    }
  }
  try {
    // The seed never goes to the server. It stays in this browser for the trip's record.
    if (link.seed) keepSeed(joined.id, position, link.seed);
  } catch {
    return ["You are in, but this browser could not keep this trip’s key.", "Try again."];
  }
  return null;
}

const nameOf = ({ name, address }: InvitePreview["shipper"]) =>
  name ?? `${address.slice(0, 4)}…${address.slice(-4)}`;

function role({ role, position, tripCount }: InvitePreview) {
  if (role === "carrier") return `to carry trip ${position} of ${tripCount}`;
  if (position === 0) return "to be where trip 1 starts";
  if (position === tripCount) return `to be where trip ${tripCount} ends`;
  return `to be the stop between trip ${position} and trip ${position + 1}`;
}

function stopWords({ position, tripCount }: InvitePreview) {
  const arrive = "You sign for the box when it arrives";
  const first =
    position === 0
      ? "You sign when you hand the box on."
      : position === tripCount
        ? `${arrive}. Your signature pays the carrier.`
        : `${arrive}, and sign again when you hand it on. Your signature pays the carrier.`;
  return `${first} A report you sign moves no money.`;
}

/** A pickup takes two signatures. Null for the last stop, which only signs for the box. */
const together = ({ role, position, tripCount }: InvitePreview) =>
  role === "stop" && position === tripCount ? null : SIGN_APART;

export function InviteView({
  preview,
  own,
  sent = null,
  busy,
  fault,
  accepted,
  onAccept,
  onSignIn,
}: {
  preview: InvitePreview;
  /** The company that is signed in. null: the main button signs in first. */
  own: { name: string | null; address: string } | null;
  /** The way whose accept was sent, and has to be tried again (sentAs). */
  sent?: How | null;
  /** The way of accepting that is on its way. */
  busy: How | null;
  fault: [string, string] | null;
  accepted: boolean;
  onAccept(how: How): void;
  onSignIn(): void;
}) {
  const shipper = nameOf(preview.shipper);
  const { from, to, terms } = preview;
  const pair = together(preview);
  if (accepted) {
    const carrier = preview.role === "carrier";
    return (
      <div className="stops invite">
        <h1>You are in.</h1>
        <p className="lead">{shipper} will see your address before it locks any money.</p>
        <Link className="go" href={carrier ? "/work" : "/arrivals"}>
          {carrier ? "Go to your work" : "Go to your arrivals"}
        </Link>
      </div>
    );
  }
  return (
    <div className="stops invite">
      <header>
        <h1>
          {shipper} invites you {role(preview)}.
        </h1>
        {preview.role === "carrier" && from && to ? (
          <p className="lead">
            From {from.name}, {from.place}, to {to.name}, {to.place}.
          </p>
        ) : (
          <p className="lead">{stopWords(preview)}</p>
        )}
      </header>
      {terms && from && to && (
        <section className="pay" aria-label="What this trip pays">
          <ul>
            <li className="price">
              <b>{xlm(BigInt(terms.pickupFee))} XLM</b>{" "}
              <span>when you and {from.name} sign the pickup.</span>
            </li>
            <li className="price">
              <b>{xlm(BigInt(terms.deliveryFee))} XLM</b> <span>when {to.name} signs for the box.</span>
            </li>
            <li className="price">
              <b>{xlm(BigInt(terms.bonus))} XLM</b>{" "}
              <span>if the box stays sealed, and between 2 and 8 °C.</span>
            </li>
          </ul>
          <p>{deadlines(terms)}</p>
          <p className="open">This money is not locked yet. You will see it locked before you move.</p>
          <p className="hint">
            Simulated logger. {shipper} made this logger’s key, so it could forge this trip’s record too.
          </p>
        </section>
      )}
      {pair && <p className="open pair">{pair}</p>}
      <div className="who-asks">
        <p className="address">{preview.shipper.address}</p>
        <p className="hint">This name is what they call themselves. Check the address.</p>
        {sent !== "key" && (
          <button
            type="button"
            className="go"
            aria-disabled={!!busy}
            aria-haspopup={own ? undefined : "dialog"}
            onClick={busy ? undefined : own ? () => onAccept("own") : onSignIn}
          >
            {own ? `Accept as ${calledOwn(own)}` : "Sign in and accept"}
          </button>
        )}
        {sent !== "key" && (
          <p className={own ? "address mine" : "hint"}>
            {own ? own.address : "With a passkey or with Varial. You stay on this page."}
          </p>
        )}
        {sent !== "own" && (
          <p className="or">
            {sent ? "" : "or "}
            <button
              type="button"
              className={sent ? "go" : "link"}
              aria-disabled={!!busy}
              onClick={busy ? undefined : () => onAccept("key")}
            >
              {sent ? "Try again with the key made here" : "accept with a key made in this browser"}
            </button>
          </p>
        )}
        <div role="status">
          {busy && (
            <p>
              {busy === "key"
                ? "Setting up your company. This takes a few seconds."
                : "Accepting the invitation."}
            </p>
          )}
          {fault && (
            <p className="open">
              <b>{fault[0]}</b> {fault[1]}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

export const Invite = forgettable(function Invite() {
  const session = useSession();
  useSeatHeader(session, session?.me);
  const taken = useRef<ReturnType<typeof takeToken> | undefined>(undefined);
  const [link, setLink] = useState<ReturnType<typeof takeToken>>();
  const [preview, setPreview] = useState<InvitePreview>();
  const [fault, setFault] = useState<unknown>();
  const [failed, setFailed] = useState<[string, string] | null>(null);
  const joined = useRef<Joined>({});
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState<How | null>(null);
  const signIn = useSignIn();
  const held = useOwn();
  useEffect(() => {
    if (taken.current === undefined) taken.current = takeToken(location, history);
    setLink(taken.current);
  }, []);
  // Asked without a company: a new carrier has none yet.
  useEffect(() => {
    if (!session || !link) return;
    delete joined.current.out;
    (async () => {
      try {
        const found = await session.preview(link.token);
        const time = await session.chain.time();
        if (time.kind === "ok" && time.value.at >= found.expiresAt)
          setFault(new ShipFault(409, "EXPIRED", ""));
        setPreview(found);
      } catch (error) {
        setFault(error);
      }
    })();
  }, [session, link]);

  if (link === null)
    return (
      <div className="stops invite">
        <h1>This link is not complete.</h1>
        <p className="lead">Ask for it again, and copy all of it.</p>
      </div>
    );
  if (session === null) return <NoCompany session={session} />;
  const ran = fault instanceof ShipFault && fault.code === "EXPIRED";
  if (fault && (!preview || ran)) {
    const [head, line] = inviteFault(fault, preview ? nameOf(preview.shipper) : "the shipper");
    return ran || (fault instanceof ShipFault && fault.status === 404) ? (
      <div className="stops invite">
        <h1>{head}</h1>
        <p className="lead">{line}</p>
      </div>
    ) : (
      <Fault fault={fault} name="you" />
    );
  }
  if (!session || !link || !preview) return <Loading />;
  async function accept(how: How) {
    if (!session || !link || !preview) return;
    setBusy(how);
    setFailed(null);
    const said = await acceptInvite({
      how,
      joined: joined.current,
      session,
      link,
      position: preview.position,
      shipper: nameOf(preview.shipper),
    });
    setFailed(said);
    setAccepted(!said);
    setBusy(null);
  }
  return (
    <InviteView
      preview={preview}
      own={joined.current.out ? null : held}
      sent={sentAs(joined.current)}
      busy={busy}
      fault={failed}
      accepted={accepted}
      onAccept={accept}
      // The person asked to accept, so a sign-in that works goes on to it.
      onSignIn={async () => {
        if (await signIn()) await accept("own");
      }}
    />
  );
});
