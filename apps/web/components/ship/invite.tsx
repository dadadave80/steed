"use client";

import "./stops.css";
import type { InvitePreview } from "@steed/sdk/shipment-wire";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { canStore, change, StoreFault } from "../../lib/ship/store";
import { ShipFault } from "../../lib/ship/types";
import { xlm } from "../../lib/ship/words";
import { deadlines, Fault, Loading, SignedOut, useSession } from "./company";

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
  if (status === 404) return ["This invitation was already used, or was taken back.", ""];
  if (status === 400)
    return ["A carrier cannot also be the shipper or a stop on its own trip.", "Use another address."];
  return ["Steed is not answering.", "Nothing was accepted. Try again."];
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

export function InviteView({
  preview,
  busy,
  fault,
  accepted,
  onAccept,
}: {
  preview: InvitePreview;
  busy: boolean;
  fault: [string, string] | null;
  accepted: boolean;
  onAccept(how: "wallet" | "key"): void;
}) {
  const shipper = nameOf(preview.shipper);
  const { from, to, terms } = preview;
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
      <div className="who-asks">
        <p className="address">{preview.shipper.address}</p>
        <p className="hint">This name is what they call themselves. Check the address.</p>
        <button
          type="button"
          className="go"
          aria-disabled={busy}
          onClick={busy ? undefined : () => onAccept("wallet")}
        >
          Connect a wallet and accept
        </button>
        <p className="or">
          or{" "}
          <button
            type="button"
            className="link"
            aria-disabled={busy}
            onClick={busy ? undefined : () => onAccept("key")}
          >
            accept with a key made in this browser
          </button>
        </p>
        <div role="status">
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

export function Invite() {
  const session = useSession();
  const taken = useRef<ReturnType<typeof takeToken> | undefined>(undefined);
  const [link, setLink] = useState<ReturnType<typeof takeToken>>();
  const [preview, setPreview] = useState<InvitePreview>();
  const [fault, setFault] = useState<unknown>();
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (taken.current === undefined) taken.current = takeToken(location, history);
    setLink(taken.current);
  }, []);
  const seat = session?.me ?? session?.seats[0];
  useEffect(() => {
    if (!session || !seat || !link) return;
    (async () => {
      try {
        const found = await session.api(seat).preview(link.token);
        const time = await session.time();
        if (time.kind === "ok" && time.value.at >= found.expiresAt)
          setFault(new ShipFault(409, "EXPIRED", ""));
        setPreview(found);
      } catch (error) {
        setFault(error);
      }
    })();
  }, [session, seat, link]);

  if (link === null)
    return (
      <div className="stops invite">
        <h1>This link is not complete.</h1>
        <p className="lead">Ask for it again, and copy all of it.</p>
      </div>
    );
  if (session === null) return <SignedOut />;
  const ran = fault instanceof ShipFault && fault.code === "EXPIRED";
  if (fault && (!preview || ran)) {
    const [head, line] = inviteFault(fault, preview ? nameOf(preview.shipper) : "the shipper");
    return fault instanceof ShipFault ? (
      <div className="stops invite">
        <h1>{head}</h1>
        <p className="lead">{line}</p>
      </div>
    ) : (
      <Fault fault={fault} name="you" />
    );
  }
  if (!session || !link || !preview) return <Loading />;
  async function accept(how: "wallet" | "key") {
    if (!session || !link || !preview) return;
    setBusy(true);
    setFault(undefined);
    try {
      // Before the invitation is used up: a browser that keeps nothing cannot make this trip's record.
      if (link.seed && !canStore()) throw new StoreFault();
      const company = await session.join(how);
      const { id } = await session.api(company).accept(link.token);
      // The seed never goes to the server. It stays in this browser for the trip's record.
      if (link.seed) keepSeed(id, preview.position, link.seed);
      setAccepted(true);
    } catch (error) {
      setFault(error);
    } finally {
      setBusy(false);
    }
  }
  return (
    <InviteView
      preview={preview}
      busy={busy}
      fault={fault ? inviteFault(fault, nameOf(preview.shipper)) : null}
      accepted={accepted}
      onAccept={accept}
    />
  );
}
