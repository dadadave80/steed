"use client";

import "./calm.css";
import { readPart } from "@steed/sdk/private";
import type { InvitePreview } from "@steed/sdk/shipment-wire";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { goTo } from "../../lib/ship/acting";
import { tripTotal } from "../../lib/ship/board";
import { faultWords } from "../../lib/ship/client";
import { invitation, type Opened } from "../../lib/ship/invitation";
import { JoinFault } from "../../lib/ship/join";
import { inviteLink } from "../../lib/ship/office";
import { ON } from "../../lib/ship/private/on";
import { type Choice, choiceOf, StopFault } from "../../lib/ship/private/stop";
import {
  ACCEPTED,
  acceptFault,
  CARRIER_PUBLIC,
  COPY_LINK,
  KEEP_LINK,
  madeWords,
  OPEN_AGAIN,
  OPENING,
  oneKey,
  openAs,
  STOP_PUBLIC,
  USUAL_PUBLIC,
  WITH_USUAL,
  whyUsual,
} from "../../lib/ship/private/words";
import { StoreFault, stored } from "../../lib/ship/store";
import { useOfTurn, useTurn } from "../../lib/ship/turn";
import { type Seat, ShipFault } from "../../lib/ship/types";
import { xlm } from "../../lib/ship/words";
import { SIGN_APART } from "./apart";
import {
  deadlines,
  Fault,
  Loading,
  NoCompany,
  type Session,
  useSeatHeader,
  useSession,
} from "./company";
import { HEADLINE, holdFocus } from "./focus";
import { useFits } from "./live-map";
import { goodsWords } from "./order-text";
import { CopyLink } from "./plan";
import { BESIDE, RouteArt } from "./route-art";
import { calledOwn, useJustClosed, useOwn, useSignIn } from "./sign-in";
import { Whole } from "./whole";

type Place = { pathname: string; search: string; hash: string };

/**
 * Takes the invitation out of the address bar. This tab keeps it, so the page can be loaded again. broken: something of
 * the link is missing. none: there is no invitation. A carrier's link that an earlier release made has the seed of a
 * logger after a dot. No lock names that logger any more, so the seed is dropped.
 */
export function takeToken(
  place: Place,
  history: Pick<History, "state" | "replaceState">,
  kept: Opened = invitation,
) {
  // Read once: the address bar has it no more after the next step.
  const { hash } = place;
  const at = hash || kept.link() || "";
  const [, older] = /^#([a-f0-9]{64})(?:\.[a-f0-9]{64})?$/.exec(at) ?? [];
  // A private order's: "i2." and the 32 bytes that open this place.
  const token = older ?? (at.startsWith("#") && readPart("i2", at.slice(1)) ? at.slice(1) : undefined);
  if (hash) history.replaceState(history.state, "", place.pathname + place.search);
  if (!token) return hash ? "broken" : "none";
  if (hash) kept.keep(`#${token}`, stored().wallet?.address ?? null);
  return { token };
}

/** The server said that nobody can accept it any more: it ran out, was used or taken back, or never was. */
export const isOver = (fault: unknown) =>
  fault instanceof ShipFault && (fault.code === "EXPIRED" || fault.status === 404);

export function inviteFault(fault: unknown, shipper: string): [string, string] {
  if (fault instanceof StoreFault)
    return ["This browser cannot keep keys.", "Nothing was accepted. Try another browser."];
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
  if (status === 404)
    return [
      "This invitation was already used, or was taken back.",
      `If your company accepted it, sign in as that company and look under Carrying or Receiving. If not, ask ${shipper} for a new one.`,
    ];
  if (status === 429) return ["Too many tries.", "Wait a minute, then try again."];
  if (status === 503) return ["Busy. Try again in a minute.", ""];
  // Steed does not say which rule it was. This is the one that a company can meet.
  if (status === 400)
    return [
      "Steed did not take this company for this place.",
      `A company cannot carry a trip and also be its shipper or a stop on it. Use another company, or ask ${shipper}.`,
    ];
  return ["Steed did not answer.", "The invitation may have been accepted. Try again."];
}

/** own: the company that is signed in. key: one made in this browser. */
type How = "own" | "key";

/** The address a company signs with here: one made for this order, or its usual one. */
type Address = "made" | "usual";

/**
 * What one visit to the invitation has done: the company each way of accepting brought, and the company an accept was
 * sent as. out: the server said that nobody is signed in any more. over: it said that nobody can accept this
 * invitation any more. id: the order that was accepted.
 */
export type Joined = Partial<Record<How, Seat>> & {
  sent?: Seat;
  out?: boolean;
  over?: boolean;
  id?: string;
};
/** The way whose accept was sent. It may have landed, so no other company is offered after it. */
export const sentAs = ({ sent, own }: Joined): How | null =>
  !sent ? null : sent === own ? "own" : "key";

/**
 * Accepts an invitation. Null when it worked, else what to say. The server may have accepted and lost only its answer,
 * and it answers the same company again, but no other one. So once an accept is sent, its company is the only one used.
 */
export async function acceptInvite({
  how,
  as,
  joined,
  session,
  link,
  shipper,
  choose,
}: {
  how: How;
  /** The address under the button that was pressed. Only that company accepts with its own sign-in. */
  as?: string;
  joined: Joined;
  session: Pick<Session, "join" | "api">;
  link: { token: string };
  shipper: string;
  /** Which address this company signs with here. Asked before anything is sent. */
  choose?: (company: Seat) => Promise<Address | undefined>;
}): Promise<readonly [string, string] | null> {
  delete joined.out;
  let company: Seat;
  try {
    if (sentAs(joined) === "key") company = joined.sent as Seat;
    else if (how === "own") {
      // Whoever is signed in at this press. Another tab may have signed in as another company, and nobody pressed
      // accept for that one.
      const now = await session.join("own");
      if (now.signer.address !== as)
        return [
          "Another company is signed in now.",
          "Nothing was accepted. Check the name and the address, then press accept.",
        ];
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
  let address: Address | undefined;
  try {
    address = await choose?.(company);
  } catch (error) {
    return inviteFault(error, shipper);
  }
  const sentBefore = !!joined.sent;
  joined.sent = company;
  try {
    joined.id = (await session.api(company).accept(link.token, address)).id;
    return null;
  } catch (error) {
    // The device said no, so this press sent nothing.
    if (error instanceof StopFault) {
      if (!sentBefore) delete joined.sent;
      return acceptFault[error.kind];
    }
    const status = error instanceof ShipFault ? error.status : 0;
    if (isOver(error)) joined.over = true;
    // This company cannot take the invitation, so the next press may bring another.
    if (status === 400 || status === 403) {
      delete joined.sent;
      for (const way of ["own", "key"] as const) if (joined[way] === company) delete joined[way];
    }
    // The server said no to the only accept there was.
    else if (!sentBefore && status >= 400 && status < 500) delete joined.sent;
    if (status === 401 && company === joined.own) {
      joined.out = true;
      return ["Your sign-in ran out.", "Sign in again, then accept."];
    }
    return inviteFault(error, shipper);
  }
}

const nameOf = ({ name, address }: InvitePreview["shipper"]) =>
  name ?? `${address.slice(0, 4)}…${address.slice(-4)}`;

function role({ role, position, tripCount }: InvitePreview) {
  if (role === "carrier") return `to carry trip ${position} of ${tripCount}`;
  if (position === 0) return "to hand over the box for trip 1";
  if (position === tripCount) return `to receive the box at the end of trip ${tripCount}`;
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

/** What of the company becomes public if it accepts here. */
function Public({
  preview,
  own,
  choice,
  stops,
}: {
  preview: InvitePreview;
  own: { address: string } | null;
  choice: Choice;
  stops: boolean;
}) {
  if (preview.role === "carrier")
    return <p className="note">{own && choice === "barred" ? whyUsual.barred : CARRIER_PUBLIC}</p>;
  // Nobody is signed in: with made addresses on, the key made here says what it does, beside its own button.
  if (!own) return stops ? null : <p className="note">{STOP_PUBLIC}</p>;
  if (choice === "made") {
    const key = keyOf(own);
    return (
      <div className="note">
        <p>{madeWords(key, hasMade(preview))}</p>
        <p>{oneKey(key)}</p>
      </div>
    );
  }
  return (
    <p className="note">{choice === "plain" || choice === "barred" ? STOP_PUBLIC : whyUsual[choice]}</p>
  );
}
/** Whether this company signs another stop of the order with an address made for it. */
const hasMade = ({ mine }: InvitePreview) => !!mine?.some((place) => place.made);
/** A passkey company's address is a contract's. */
const keyOf = ({ address }: { address: string }) => (address.startsWith("C") ? "passkey" : "browser");

/** The quiet way in: a company whose key this browser makes at the press. The press accepts. */
export function keyWay({
  preview,
  stops,
  still,
  own = false,
  sent = false,
  usual,
  onAccept,
}: {
  preview: InvitePreview;
  stops: boolean;
  still: boolean;
  /** A company is signed in. */
  own?: boolean;
  /** Its accept was sent, and has to be tried again. */
  sent?: boolean;
  /** This device could not make an address for the order, so its usual one is what can be pressed. */
  usual?: boolean;
  onAccept(how: How, address?: Address): void;
}) {
  const second = !sent && !!usual;
  return (
    <div className="key-way">
      <button
        type="button"
        className={sent || (second && own) ? "press main" : second ? "press" : "link"}
        aria-disabled={still || undefined}
        onClick={still ? undefined : () => onAccept("key", second ? "usual" : undefined)}
      >
        {sent
          ? "Try again with the key made here"
          : second
            ? WITH_USUAL
            : "Or accept with a key made in this browser"}
      </button>
      {second && <p className="fine">{USUAL_PUBLIC}</p>}
      {!own && !sent && !second && stops && preview.role === "stop" && (
        <>
          <p className="fine">{madeWords("browser")}</p>
          <p className="fine">{oneKey("browser")}</p>
        </>
      )}
    </div>
  );
}

/** The buttons of an invitation. What each one sends is what the words beside it say. */
export function Ways({
  preview,
  own,
  sent,
  still,
  usualFirst,
  choice,
  stops,
  onAccept,
  onSignIn,
}: {
  preview: InvitePreview;
  own: { name: string | null; address: string } | null;
  sent: How | null;
  /** No press does anything now. */
  still: boolean;
  /** The way whose device could not make an address: its usual one is now the thing to press. */
  usualFirst: How | null;
  choice: Choice;
  stops: boolean;
  onAccept(how: How, address?: Address): void;
  onSignIn(): void;
}) {
  const made = !!own && choice === "made";
  // A company has one address in an order. One that made it already is not offered its usual one.
  const either = made && !hasMade(preview);
  const first = either && usualFirst === "own";
  const press = (how: How, address?: Address) => (still ? undefined : () => onAccept(how, address));
  const off = still || undefined;
  const usual = either && (
    <>
      <button
        type="button"
        className={first ? "press main" : "link"}
        aria-disabled={off}
        onClick={press("own", "usual")}
      >
        {WITH_USUAL}
      </button>
      <p className="fine">{USUAL_PUBLIC}</p>
    </>
  );
  return (
    <>
      {first && usual}
      {sent !== "key" &&
        (!own ? (
          <>
            <button
              type="button"
              className="press main"
              aria-disabled={off}
              aria-haspopup="dialog"
              // A key held down from what came before presses nothing here.
              onKeyDown={(event) => event.repeat && event.preventDefault()}
              onClick={still ? undefined : onSignIn}
            >
              Sign in to accept
            </button>
            <p className="fine">
              With a passkey or with Varial. You stay on this page. Signing in accepts nothing.
            </p>
          </>
        ) : (
          choice !== "barred" && (
            <>
              <button
                type="button"
                className={first ? "link" : "press main"}
                aria-disabled={off}
                onKeyDown={(event) => event.repeat && event.preventDefault()}
                onClick={press("own", made ? "made" : "usual")}
              >
                Accept as {calledOwn(own)}
              </button>
              <Whole address={own.address} />
            </>
          )
        ))}
      {!first && usual}
      {own &&
        sent !== "own" &&
        keyWay({
          preview,
          stops,
          still,
          onAccept,
          own: true,
          sent: !!sent,
          usual: usualFirst === "key",
        })}
      {!own && sent === "key" && keyWay({ preview, stops, still, onAccept, sent: true })}
      {own && !sent && <p className="fine">Then {calledOwn(own)} is signed out here.</p>}
    </>
  );
}

export function InviteView({
  preview,
  own,
  sent = null,
  ready = true,
  busy,
  fault,
  accepted,
  choice = "plain",
  stops = ON.stops,
  tried = "own",
  keep,
  onAccept,
  onSignIn,
}: {
  preview: InvitePreview;
  /** The company that is signed in. null: the main button signs in, and accepts nothing. */
  own: { name: string | null; address: string } | null;
  /** The way whose accept was sent, and has to be tried again (sentAs). */
  sent?: How | null;
  /** false while the page opens the company of a new sign-in. A press does nothing until then. */
  ready?: boolean;
  /** The way of accepting that is on its way. */
  busy: How | null;
  fault: readonly [string, string] | null;
  accepted: boolean;
  /** What the company that is signed in may choose at this place (choiceOf). */
  choice?: Choice;
  /** Whether a stop can have an address made for the order. */
  stops?: boolean;
  /** The way of the press that the fault is about. */
  tried?: How;
  /** The company's link back into a private order, to keep once it is in. */
  keep?: string;
  onAccept(how: How, address?: Address): void;
  onSignIn(): void;
}) {
  const shipper = nameOf(preview.shipper);
  const { from, to, terms } = preview;
  const pair = together(preview);
  /** Only a sign-in is asked for. It binds nobody, so it may stay in the window over what is still to be read. */
  const slim = !own && sent !== "key";
  const still = !ready || !!busy;
  const beside = useFits(BESIDE);
  if (accepted) {
    const carrier = preview.role === "carrier";
    return (
      <div className="calm">
        <div className="words alone">
          <h1>You are in.</h1>
          <p className="lead">{shipper} will see your address before it locks any money.</p>
          {keep && (
            <>
              <p className="note">{KEEP_LINK}</p>
              <CopyLink link={keep} name="Invitation link" label={COPY_LINK} field={false} />
            </>
          )}
          <div className="act">
            <Link className="press main" href={carrier ? "/work" : "/arrivals"}>
              {goTo(true, carrier ? "/work" : "/arrivals")}
            </Link>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="calm">
      <div className="words">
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
        {!!preview.goods?.length && (
          <p className="lead goods">In the box: {goodsWords(preview.goods)}.</p>
        )}
        {terms && from && to && (
          <section aria-label="What this trip pays">
            <ul className="prices">
              <li>
                <b>{xlm(BigInt(terms.pickupFee))} XLM</b>{" "}
                <span>when you and {from.name} sign the pickup.</span>
              </li>
              <li>
                <b>{xlm(BigInt(terms.deliveryFee))} XLM</b>{" "}
                <span>when {to.name} signs for the box.</span>
              </li>
              <li>
                <b>{xlm(BigInt(terms.bonus))} XLM</b>{" "}
                <span>if the box stays sealed, and between 2 and 8&nbsp;°C.</span>
              </li>
            </ul>
            {/* No ledger is read here, so a time always names its day. */}
            <p>{deadlines(terms, 0)}</p>
            <p className="note">This money is not locked yet. You will see it locked before you move.</p>
            {preview.shipperSigns === true && (
              <p className="note">
                {shipper} also signs for the box at the end of this trip. It decides whether your
                delivery is paid.
              </p>
            )}
            {preview.shipperSigns === null && (
              <p className="note">
                Nobody has accepted as {to.name} yet. Whoever does decides whether your delivery is paid.
              </p>
            )}
          </section>
        )}
        {pair && <p className="fine pair">{pair}</p>}
        {terms && (
          <p className="fine">
            Simulated logger. {shipper} makes this logger’s key and gives it to you after the lock, so it
            could forge this trip’s record too.
          </p>
        )}
        <section className="asker" aria-label="Who asks you">
          <h2>{shipper}</h2>
          <Whole address={preview.shipper.address} />
          <p className="fine">This name is what they call themselves. Check the address.</p>
        </section>
        {/* Said once it is known what this company may choose, and before anything can be pressed. */}
        {(!own || ready) && <Public preview={preview} own={own} choice={choice} stops={stops} />}
        {slim &&
          !sent &&
          keyWay({
            preview,
            stops,
            still,
            onAccept,
            usual: (fault === acceptFault.unable || fault === acceptFault.away) && tried === "key",
          })}
        <div className={slim ? "act bar slim" : "act bar flows"}>
          <div className="said" role="status">
            {busy && (
              <p>
                {busy === "key"
                  ? "Setting up your company. This takes a few seconds."
                  : "Accepting the invitation."}
              </p>
            )}
            {fault && (
              <p>
                <b>{fault[0]}</b> {fault[1]}
              </p>
            )}
          </div>
          <Ways
            preview={preview}
            own={own}
            sent={sent}
            still={still}
            usualFirst={fault === acceptFault.unable || fault === acceptFault.away ? tried : null}
            choice={choice}
            stops={stops}
            onAccept={onAccept}
            onSignIn={onSignIn}
          />
        </div>
      </div>
      {beside !== false && (
        <div className="art">
          <RouteArt
            stops={
              terms && from && to
                ? [from, to]
                : [from, { name: preview.label, place: "You sign here" }, to].filter((stop) => !!stop)
            }
            legs={
              terms && from && to
                ? [
                    {
                      who: "You",
                      what: `Trip ${preview.position}, ${xlm(tripTotal({ terms }))} XLM`,
                      way: "plan",
                    },
                  ]
                : [from, to].flatMap((stop, n) =>
                    stop
                      ? [
                          {
                            who: `Trip ${preview.position + n}`,
                            what: "Not locked yet",
                            way: "plan" as const,
                          },
                        ]
                      : [],
                  )
            }
            caption={`The route as ${shipper} wrote it. Not a map.`}
          />
        </div>
      )}
    </div>
  );
}

type Taken = Exclude<ReturnType<typeof takeToken>, string>;

const WhereItIs = () => (
  <p className="inline-links">
    If you accepted it, find it under{" "}
    <Link className="link" href="/work">
      Carrying
    </Link>{" "}
    or{" "}
    <Link className="link" href="/arrivals">
      Receiving
    </Link>
    .
  </p>
);

/** The link of a private order that was accepted before. It lets the company that accepted back in, and no other. */
export function AcceptedBefore({
  own,
  busy,
  fault,
  onOpen,
  onSignIn,
}: {
  own: { name: string | null; address: string } | null;
  busy: boolean;
  fault: readonly [string, string] | null;
  onOpen(): void;
  onSignIn(): void;
}) {
  return (
    <div className="calm">
      <div className="words alone">
        <h1>{ACCEPTED[0]}</h1>
        <p className="lead">{ACCEPTED[1]}</p>
        <div className="act">
          <div className="said" role="status">
            {busy && <p>{OPENING}</p>}
            {fault && (
              <p>
                <b>{fault[0]}</b> {fault[1]}
              </p>
            )}
          </div>
          <button
            type="button"
            className="press main"
            aria-disabled={busy || undefined}
            aria-haspopup={own ? undefined : "dialog"}
            onClick={busy ? undefined : own ? onOpen : onSignIn}
          >
            {own ? openAs(calledOwn(own)) : "Sign in"}
          </button>
          {own && <Whole address={own.address} />}
        </div>
        <WhereItIs />
      </div>
    </div>
  );
}

/** Where no invitation is open. It may have been accepted here, so the way to it stands beside. */
export function NoInvitation({ broken }: { broken: boolean }) {
  return (
    <div className="calm">
      <div className="words alone">
        {broken ? (
          <>
            <h1>This link is not complete.</h1>
            <p className="lead">Ask for it again, and copy all of it.</p>
          </>
        ) : (
          <>
            <h1>No invitation is open here.</h1>
            <p className="lead">{OPEN_AGAIN}</p>
            <WhereItIs />
          </>
        )}
      </div>
    </div>
  );
}

export function Invite() {
  const session = useSession();
  useSeatHeader(session, session?.me);
  const taken = useRef<ReturnType<typeof takeToken> | undefined>(undefined);
  const [link, setLink] = useState<ReturnType<typeof takeToken>>();
  useEffect(() => {
    const take = () => {
      taken.current = takeToken(location, history);
      setLink(taken.current);
    };
    if (taken.current === undefined) take();
    else setLink(taken.current);
    // Another invitation that is opened in this tab loads no page. A place on this page is not an invitation.
    const opened = () => {
      if (location.hash && !document.getElementById(location.hash.slice(1))) take();
    };
    const left = invitation.watch(() => {
      taken.current = "none";
      setLink("none");
    });
    window.addEventListener("hashchange", opened);
    return () => {
      left();
      window.removeEventListener("hashchange", opened);
    };
  }, []);
  if (typeof link === "string") return <NoInvitation broken={link === "broken"} />;
  if (session === null) return <NoCompany session={session} />;
  return link ? <Invitation key={link.token} link={link} session={session} /> : <Loading />;
}

/** The invitation stays on the page while the company of a new sign-in opens. What was done with it does not. */
function Invitation({ link, session }: { link: Taken; session: Session | undefined }) {
  const turn = useTurn();
  // The preview, and the company it was asked for: what that company has in the order already is in it.
  const [got, setGot] = useState<{ who: string; preview: InvitePreview }>();
  const [fault, setFault] = useOfTurn<unknown>(turn);
  const [failed, setFailed] = useOfTurn<readonly [string, string] | null>(turn);
  const [accepted, setAccepted] = useOfTurn<boolean>(turn);
  const [busy, setBusy] = useOfTurn<How | null>(turn);
  const [tried, setTried] = useOfTurn<How>(turn);
  const visit = useRef<{ turn: number; joined: Joined }>({ turn, joined: {} });
  if (visit.current.turn !== turn) visit.current = { turn, joined: {} };
  const { joined } = visit.current;
  const signIn = useSignIn();
  const justClosed = useJustClosed();
  const held = useOwn();
  const who = session?.seats.find((s) => s.signer.address === held?.address)?.signer.address ?? "";
  // Asked without a company: a new carrier has none yet.
  useEffect(() => {
    if (!session) return;
    let gone = false;
    (async () => {
      try {
        const seat = session.seats.find((s) => s.signer.address === who);
        const found = await (seat
          ? session
              .api(seat)
              .preview(link.token)
              .catch((error: unknown) => {
                // Only the company's own sign-in is in the way. What anybody may read is read without it.
                if (error instanceof ShipFault && (error.status === 401 || error.status === 403))
                  return session.preview(link.token);
                throw error;
              })
          : session.preview(link.token));
        const time = await session.chain.time();
        if (gone) return;
        setFault(
          time.kind === "ok" && time.value.at >= found.expiresAt
            ? new ShipFault(409, "EXPIRED", "")
            : undefined,
        );
        setGot({ who, preview: found });
      } catch (error) {
        if (!gone) setFault(error);
      }
    })();
    return () => {
      gone = true;
    };
  }, [session, link, who, setFault]);

  const over = isOver(fault);
  useEffect(() => {
    if (over) invitation.drop();
  }, [over]);
  const preview = got && (got.who === who ? got.preview : { ...got.preview, mine: undefined });
  const code = !accepted && fault instanceof ShipFault ? fault.code : "";

  async function accept(how: How, address?: Address) {
    if (!session || justClosed()) return;
    setBusy(how);
    setTried(how);
    setFailed(null);
    const said = await acceptInvite({
      how,
      as: held?.address,
      joined,
      session,
      link,
      shipper: preview ? nameOf(preview.shipper) : "the shipper",
      choose: async (company) => {
        if (address || !ON.stops || preview?.role !== "stop" || !preview.ref) return address;
        // A key made here is new to the page, so what it may choose is asked about it now.
        const mine = await session.api(company).preview(link.token);
        return choiceOf(company, mine) === "made" ? "made" : "usual";
      },
    });
    setFailed(said);
    setBusy(null);
    return said;
  }

  if (code === "ACCEPTED")
    return (
      <AcceptedBefore
        own={joined.out ? null : held}
        busy={!!busy}
        fault={failed ?? null}
        onOpen={async () => {
          if ((await accept("own")) !== null) return;
          invitation.drop();
          location.assign(`/shipments/${joined.id}?seat=${joined.own?.n}`);
        }}
        onSignIn={() => void signIn()}
      />
    );
  if (code === "DAMAGED")
    return (
      <div className="calm">
        <div className="words alone">
          <h1>{(fault as ShipFault).message}</h1>
        </div>
      </div>
    );
  if (fault && (!preview || over)) {
    const [head, line] = inviteFault(fault, preview ? nameOf(preview.shipper) : "the shipper");
    return over ? (
      <div className="calm">
        <div className="words alone">
          <h1>{head}</h1>
          {line && <p className="lead">{line}</p>}
        </div>
      </div>
    ) : (
      <Fault fault={fault} name="you" />
    );
  }
  if (!preview) return <Loading />;
  const seat = session?.seats.find((s) => s.signer.address === who);
  // An older order has no made addresses.
  const choice = seat && preview.ref && got?.who === who ? choiceOf(seat, preview) : "plain";
  return (
    <InviteView
      preview={preview}
      own={joined.out ? null : held}
      sent={sentAs(joined)}
      ready={!!session && got?.who === who}
      busy={busy ?? null}
      fault={failed ?? null}
      tried={tried}
      accepted={!!accepted}
      choice={choice}
      keep={accepted && preview.ref ? inviteLink(location.origin, link.token) : undefined}
      onAccept={async (how, address) => {
        const said = await accept(how, address);
        if (said === undefined) return;
        setAccepted(!said);
        if (said && !joined.over) return;
        // The button goes with the invitation, and it had the focus.
        invitation.drop();
        holdFocus(HEADLINE);
      }}
      // Signing in accepts nothing. The person sees the company's name and address here, and then presses accept.
      onSignIn={() => void signIn()}
    />
  );
}
