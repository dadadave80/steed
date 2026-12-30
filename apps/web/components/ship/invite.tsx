"use client";

import "./calm.css";
import type { InvitePreview } from "@steed/sdk/shipment-wire";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { tripTotal } from "../../lib/ship/board";
import { faultWords } from "../../lib/ship/client";
import { invitation, type Opened } from "../../lib/ship/invitation";
import { JoinFault } from "../../lib/ship/join";
import { canStore, change, StoreFault, stored } from "../../lib/ship/store";
import { useOfTurn, useTurn } from "../../lib/ship/turn";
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
import { HEADLINE, holdFocus } from "./focus";
import { useFits } from "./live-map";
import { BESIDE, RouteArt } from "./route-art";
import { calledOwn, useJustClosed, useOwn, useSignIn } from "./sign-in";
import { Whole } from "./windows";

type Place = { pathname: string; search: string; hash: string };

/**
 * Takes the invitation out of the address bar. What stands after a dot is the trip's simulated logger seed. This tab
 * keeps it, so the page can be loaded again. broken: something of the link is missing. none: there is no invitation.
 */
export function takeToken(
  place: Place,
  history: Pick<History, "state" | "replaceState">,
  kept: Opened = invitation,
) {
  // Read once: the address bar has it no more after the next step.
  const { hash } = place;
  const at = hash || kept.link() || "";
  const [, token, seed = null] = /^#([a-f0-9]{64})(?:\.([a-f0-9]{64}))?$/.exec(at) ?? [];
  if (hash) history.replaceState(history.state, "", place.pathname + place.search);
  if (!token) return hash ? "broken" : "none";
  if (hash) kept.keep(at, stored().wallet?.address ?? null);
  return { token, seed };
}

/** Keeps a trip's simulated logger seed in this browser, for the record made on that trip. */
export function keepSeed(shipmentId: string, position: number, seed: string) {
  change((store) => {
    store.loggers[`${shipmentId}/${position}`] = seed;
  });
}

/** The server said that nobody can accept it any more: it ran out, was used or taken back, or never was. */
export const isOver = (fault: unknown) =>
  fault instanceof ShipFault && (fault.code === "EXPIRED" || fault.status === 404);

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
 * as, and the shipment once the server said yes. out: the server said that nobody is signed in any more. over: it said
 * that nobody can accept this invitation any more.
 */
export type Joined = Partial<Record<How, Seat>> & {
  sent?: Seat;
  id?: string;
  out?: boolean;
  over?: boolean;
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
  position,
  shipper,
}: {
  how: How;
  /** The address under the button that was pressed. Only that company accepts with its own sign-in. */
  as?: string;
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
    const sentBefore = !!joined.sent;
    joined.sent = company;
    try {
      joined.id = (await session.api(company).accept(link.token)).id;
    } catch (error) {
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
  ready = true,
  busy,
  fault,
  accepted,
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
  fault: [string, string] | null;
  accepted: boolean;
  onAccept(how: How): void;
  onSignIn(): void;
}) {
  const shipper = nameOf(preview.shipper);
  const { from, to, terms } = preview;
  const pair = together(preview);
  const still = !ready || !!busy;
  const beside = useFits(BESIDE);
  if (accepted) {
    const carrier = preview.role === "carrier";
    return (
      <div className="calm">
        <div className="words alone">
          <h1>You are in.</h1>
          <p className="lead">{shipper} will see your address before it locks any money.</p>
          <div className="act">
            <Link className="press main" href={carrier ? "/work" : "/arrivals"}>
              {carrier ? "Go to your work" : "Go to your arrivals"}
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
                <span>if the box stays sealed, and between 2 and 8 °C.</span>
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
                Nobody has taken {to.name} yet. Whoever does decides whether your delivery is paid.
              </p>
            )}
          </section>
        )}
        {pair && <p className="fine pair">{pair}</p>}
        {terms && (
          <p className="fine">
            Simulated logger. {shipper} made this logger’s key, so it could forge this trip’s record too.
          </p>
        )}
        <section className="asker" aria-label="Who asks you">
          <h2>{shipper}</h2>
          <Whole address={preview.shipper.address} />
          <p className="fine">This name is what they call themselves. Check the address.</p>
        </section>
        <div className="act bar">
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
          {sent !== "key" && (
            <button
              type="button"
              className="press main"
              aria-disabled={still || undefined}
              aria-haspopup={own ? undefined : "dialog"}
              // A key held down from what came before presses nothing here.
              onKeyDown={(event) => event.repeat && event.preventDefault()}
              onClick={still ? undefined : own ? () => onAccept("own") : onSignIn}
            >
              {own ? `Accept as ${calledOwn(own)}` : "Sign in to accept"}
            </button>
          )}
          {sent !== "key" &&
            (own ? (
              <Whole address={own.address} />
            ) : (
              <p className="fine">With a passkey or with Varial. You stay on this page.</p>
            ))}
          {sent !== "own" && (
            <button
              type="button"
              className={sent ? "press main" : "link"}
              aria-disabled={still || undefined}
              onClick={still ? undefined : () => onAccept("key")}
            >
              {sent ? "Try again with the key made here" : "Or accept with a key made in this browser"}
            </button>
          )}
          {own && !sent && <p className="fine">Then {calledOwn(own)} is signed out here.</p>}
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
            <p className="lead">
              Open the link you were sent again. It works until somebody accepts it.
            </p>
            <p>
              If you accepted it, find it under{" "}
              <Link className="link" href="/work">
                your work
              </Link>{" "}
              or{" "}
              <Link className="link" href="/arrivals">
                your arrivals
              </Link>
              .
            </p>
          </>
        )}
      </div>
    </div>
  );
}

export const Invite = forgettable(function Invite() {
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
}, true);

/** The invitation stays on the page while the company of a new sign-in opens. What was done with it does not. */
function Invitation({ link, session }: { link: Taken; session: Session | undefined }) {
  const turn = useTurn();
  const [preview, setPreview] = useState<InvitePreview>();
  const [fault, setFault] = useOfTurn<unknown>(turn);
  const [failed, setFailed] = useOfTurn<[string, string] | null>(turn);
  const [accepted, setAccepted] = useOfTurn<boolean>(turn);
  const [busy, setBusy] = useOfTurn<How | null>(turn);
  const visit = useRef<{ turn: number; joined: Joined }>({ turn, joined: {} });
  if (visit.current.turn !== turn) visit.current = { turn, joined: {} };
  const { joined } = visit.current;
  const signIn = useSignIn();
  const justClosed = useJustClosed();
  const held = useOwn();
  // Asked without a company: a new carrier has none yet.
  useEffect(() => {
    if (!session) return;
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
  }, [session, link, setFault]);

  const over = isOver(fault);
  useEffect(() => {
    if (over) invitation.drop();
  }, [over]);
  if (fault && (!preview || over)) {
    const [head, line] = inviteFault(fault, preview ? nameOf(preview.shipper) : "the shipper");
    return over ? (
      <div className="calm">
        <div className="words alone">
          <h1>{head}</h1>
          <p className="lead">{line}</p>
        </div>
      </div>
    ) : (
      <Fault fault={fault} name="you" />
    );
  }
  if (!preview) return <Loading />;
  async function accept(how: How) {
    if (!session || !preview || justClosed()) return;
    setBusy(how);
    setFailed(null);
    const said = await acceptInvite({
      how,
      as: held?.address,
      joined,
      session,
      link,
      position: preview.position,
      shipper: nameOf(preview.shipper),
    });
    setFailed(said);
    setAccepted(!said);
    setBusy(null);
    if (!said || joined.over) invitation.drop();
    if (said) return;
    // The button goes with the invitation.
    holdFocus(HEADLINE);
  }
  return (
    <InviteView
      preview={preview}
      own={joined.out ? null : held}
      sent={sentAs(joined)}
      ready={!!session}
      busy={busy ?? null}
      fault={failed ?? null}
      accepted={!!accepted}
      onAccept={accept}
      // Signing in accepts nothing. The person sees the company's name and address here, and then presses accept.
      onSignIn={() => void signIn()}
    />
  );
}
