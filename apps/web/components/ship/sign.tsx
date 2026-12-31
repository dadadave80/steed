"use client";

import "./stops.css";
import { moneyOf, parseReport } from "@steed/sdk/shipment";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import { plainText } from "@steed/sdk/stop-address";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { goTo, isDemo, sameTurn } from "../../lib/ship/acting";
import { refusalOf } from "../../lib/ship/board";
import { perPress } from "../../lib/ship/private/stop";
import { COUNT_READERS, ONE_APPROVAL } from "../../lib/ship/private/words";
import {
  type Asked,
  answered,
  clockFault,
  countFiled,
  deliverBox,
  type Entry,
  fileReport,
  NotTheLedger,
  needsNote,
  type OnLedger,
  onLedger,
  signForBox,
  unsavedWords,
  validCount,
} from "../../lib/ship/report";
import { eachTurn } from "../../lib/ship/turn";
import { usePlay } from "../../lib/ship/types";
import { answerWords, clock, NOT_INSIDE, num, xlm } from "../../lib/ship/words";
import {
  called,
  counted,
  Fault,
  Loading,
  NoCompany,
  reportHref,
  Standing,
  shortName,
  single,
  tripsNow,
  useOnline,
  useSeatHeader,
  useSeen,
  useTrip,
  whoYouAre,
} from "./company";
import { MoneyLine, useWait } from "./desk";
import { useSay } from "./frame";
import { Act, Amounts, Chart, Role } from "./journey";
import { ClosedHere } from "./office-parts";
import { lower } from "./order-text";
import { Unbroken } from "./whole";

const choices = [
  ["intact", "Intact"],
  ["opened", "Opened"],
  ["damaged", "Damaged"],
  ["missing", "Some missing"],
] as const;

/** The answer as the button and the slip say it. */
const said = { ...Object.fromEntries(choices), refused: "Refused" } as Record<Entry["how"], string>;
const inWords = (how: Entry["how"]) => said[how].toLowerCase();

/**
 * What the form holds before anybody has touched it: nothing. Its answer is signed and pays a carrier, so a person has
 * to give it. In the demo the answer is ready, and it is the one that the seal of its simulated box gives.
 */
export const firstAnswer = (given: {
  demo: boolean;
  opened: boolean;
  refused: boolean;
  total: number;
}): Asked =>
  given.demo && !given.refused
    ? { how: given.opened ? "opened" : "intact", counted: given.total, note: "" }
    : { how: null, counted: Number.NaN, note: "" };

/** A note is at most 500 bytes. */
function fit(note: string) {
  let out = note;
  while (new TextEncoder().encode(out).length > 500) out = out.slice(0, -1);
  return out;
}

/** How is it, then how many. The sign screen and the report screen ask the same, the report with one more choice. */
export function SignForm({
  expected,
  unit,
  entry,
  refusal = false,
  seen = "",
  privacy,
  onChange,
}: {
  expected: number;
  unit: string;
  entry: Asked;
  refusal?: boolean;
  /** What is known of this box's seal, under the question. */
  seen?: string;
  /** A private order's note is read by fewer. */
  privacy?: Shipment["privacy"];
  onChange(entry: Asked): void;
}) {
  return (
    <form className="form" onSubmit={(event) => event.preventDefault()}>
      <fieldset className="choose" aria-describedby="look">
        <legend>How is it?</legend>
        <p className="hint" id="look">
          {refusal
            ? "Look at the seal first."
            : "Look at the seal first. Is the seal broken? Say so here, then sign. Your signature says the box arrived."}
          {seen && <b> {seen}</b>}
        </p>
        {[...choices, ...(refusal ? ([["refused", "Refused"]] as const) : [])].map(([how, label]) => (
          <label key={how}>
            <input
              type="radio"
              name="how"
              checked={entry.how === how}
              onChange={() => onChange({ ...entry, how })}
            />
            {label}
          </label>
        ))}
      </fieldset>
      <div className="entry">
        <label htmlFor="count">How many did you count?</label>
        <p className="count">
          <input
            id="count"
            type="number"
            inputMode="numeric"
            min={0}
            max={4294967295}
            step={1}
            aria-describedby="of sim"
            value={Number.isNaN(entry.counted) ? "" : entry.counted}
            onChange={(event) => onChange({ ...entry, counted: event.target.valueAsNumber })}
          />
          <span id="of">
            of {num(expected)} {unit}
          </span>
        </p>
        <p className="over" role="status">
          {entry.counted > expected ? "That is more than the order says. Check the number." : ""}
        </p>
        <p className="hint" id="sim">
          {refusal && "0 says that you did not take the box, or did not open it. "}
          This box is simulated. A real stop signs for the sealed box, then opens it and counts.
        </p>
      </div>
      {needsNote(expected, entry) && (
        <div className="entry">
          <label htmlFor="note">Note</label>
          <textarea
            id="note"
            rows={2}
            value={entry.note}
            onChange={(event) => onChange({ ...entry, note: fit(plainText(event.target.value, true)) })}
          />
          <p className="hint">
            {privacy ? COUNT_READERS : "Short. Anyone with the shipment link can read it."}
          </p>
        </div>
      )}
    </form>
  );
}

/** What the one button says and does, from the trip as the ledger has it. */
export function signSlip({
  shipment,
  trip,
  entry,
  now,
  carrier,
  reported,
  guided = false,
  usual,
}: {
  shipment: Pick<Shipment, "goods">;
  trip: Trip;
  entry: Asked;
  now: number;
  /** The carrier's short name. */
  carrier: string;
  reported: boolean;
  /** This browser plays the trip's carrier too, so the seat moves on with the box. */
  guided?: boolean;
  /** The company's usual address, where it signs with one made for this order. */
  usual?: string;
}): { kind: "sign" | "wait" | "report" | "resend" | "done"; action: string; small: string } {
  const { total, unit } = counted(shipment);
  const { deliveryFee, deliverBy } = trip.terms;
  const paid = xlm(BigInt(deliveryFee));
  const wait = (small: string, action = "Sign for the box") => ({
    kind: "wait" as const,
    action,
    small,
  });
  const missing = !entry.how
    ? "First say how the box is."
    : validCount(entry.counted)
      ? ""
      : "First enter your count.";
  if (trip.deliveredAt !== null)
    return reported
      ? {
          kind: "done",
          action: guided ? "Go to the next step" : goTo(true, "/arrivals"),
          small: `Signed. ${called(trip.carrier, "The carrier")} has its ${paid}.`,
        }
      : missing
        ? wait(missing, "Send the count again")
        : {
            kind: "resend",
            action: "Send the count again",
            small: `${carrier} already has its ${paid}.`,
          };
  if (trip.pickedAt === null) return wait(`Nothing to sign yet. ${carrier} has not picked up the box.`);
  if (trip.status !== "moving" || now >= deliverBy)
    return {
      kind: "report",
      action: "Sign a report",
      small: `Too late to sign for this box. The deadline was ${clock(deliverBy, now)}. You can still sign a report.`,
    };
  if (now < trip.pickedAt + 15)
    return wait(
      `Delivery counts from 15 seconds after pickup. The last ledger says ${Math.max(0, now - trip.pickedAt)}.`,
    );
  if (!entry.how || missing) return wait(missing);
  const how = inWords(entry.how);
  // A passkey that opens a made address is asked once, and that address signs both.
  const asked = usual?.startsWith("C") ? ONE_APPROVAL : "Two signatures.";
  return {
    kind: "sign",
    action: `Sign for ${num(entry.counted)} ${unit}, ${how}`,
    small:
      entry.how === "intact" && entry.counted >= total
        ? `${asked} The first pays ${carrier} ${paid}. The second records your count.`
        : `${asked} ${carrier} still gets ${paid}. Your report says ${num(entry.counted)} of ${num(total)}, ${how}, and moves no money.`,
  };
}

export const SignFor = eachTurn(function SignFor({ id, position }: { id: string; position: number }) {
  const { session, data, fault, reload } = useTrip(id, position, ["receiver"]);
  const play = usePlay(id);
  const online = useOnline();
  const router = useRouter();
  const say = useSay();
  const [entry, setEntry] = useState<Asked | null>(null);
  const [busy, setBusy] = useState(false);
  const [once] = useState(single);
  const [message, setMessage] = useState("");
  const line = useSeen(message);
  const wait = useWait(busy, data?.seat ?? null, data?.shipment.trips ?? []);

  useSeatHeader(session, data?.seat ?? session?.me, data?.shipment);

  if (session === null) return <NoCompany session={session} />;
  if (!session || !data)
    return fault ? (
      <Fault fault={fault} name={session?.me?.name ?? "you"} onRetry={reload} />
    ) : (
      <Loading />
    );
  const { seat, shipment, trip } = data;
  if (shipment.privacy === "closed") return <ClosedHere shipment={shipment} seat={seat.n} />;
  const { total, unit } = counted(shipment);
  const filed = countFiled(shipment.reports, trip, seat.signer.address);
  const signed = filed ? parseReport(filed.text) : null;
  const refused = refusalOf(shipment.reports, trip);
  const demo = isDemo(seat);
  // The demo's box is this browser's own, so its seal is known here once the ledger was read.
  const opened = demo && !!play.boxes[position]?.opened;
  const form: Asked =
    entry ?? firstAnswer({ demo: demo && play.ready, opened, refused: !!refused, total });
  const now = shipment.ledger.at ?? Math.floor(Date.now() / 1000);
  const name = called(trip.carrier, "The carrier");
  const short = shortName(session, trip.carrier);
  const guided = session.seats.some((s) => s.signer.address === trip.carrier?.address);
  const slip = signSlip({
    shipment,
    trip,
    entry: form,
    now,
    carrier: short,
    reported: !!filed,
    guided,
    usual: seat.usual?.signer.address,
  });
  const tripScreen = `/shipments/${id}/trips/${position}`;
  const [pickup, delivery, bonus] = [trip.terms.pickupFee, trip.terms.deliveryFee, trip.terms.bonus].map(
    BigInt,
  ) as [bigint, bigint, bigint];
  const trips = tripsNow(play.shipment, shipment);

  async function press() {
    if (!session) return;
    if (slip.kind === "report") return router.push(reportHref(id, position, "receiver"));
    if (slip.kind === "done") return router.push(guided ? tripScreen : `/arrivals?seat=${seat.n}`);
    const answer = answered(form);
    if (!answer) return;
    let over = false;
    const same = sameTurn();
    setBusy(true);
    setMessage("");
    const device = Math.floor(Date.now() / 1000);
    // The delivery and the count are one press, so a device that has to open the key is asked once.
    const signer = perPress(seat.signer);
    const file = (ledger: OnLedger) =>
      fileReport({
        api: session.api(seat),
        shipmentId: id,
        signer,
        ledger,
        expected: total,
        entry: answer,
        time: Math.floor(Date.now() / 1000),
      });
    try {
      const found = await onLedger(session, id, shipment, trip);
      if (found.kind !== "ok") return setMessage(answerWords(found));
      const ledger = found.value;
      if (slip.kind === "resend") {
        // The page says the box is signed for, and so must the ledger.
        if (!ledger.w.delivered_at) throw new NotTheLedger();
        const off = await clockFault(session.chain.time, device, "count");
        if (off) setMessage(off);
        else
          over = await file(ledger).then(
            () => true,
            (error: unknown) => {
              setMessage(unsavedWords(error, "count"));
              return false;
            },
          );
      } else {
        const signed = await signForBox({
          chainTime: session.chain.time,
          device,
          deliver: () => deliverBox(session.chain, ledger, signer),
          file: () => file(ledger),
        });
        if (signed.step === "done") over = true;
        else setMessage(signed.words);
      }
    } catch (error) {
      if (!(error instanceof NotTheLedger)) throw error;
      setMessage(error.message);
    } finally {
      if (over && guided) {
        // The trip screen shares this play. It has to know of the delivery, or it would send the visitor back here.
        await play.refresh();
        // Whoever signed in or out since is not the one who signed, and stays where it is.
        if (same()) {
          play.told(`Done as ${seat.name}: box signed for. ${short} has ${xlm(pickup + delivery)}.`);
          say(`Signed. ${name} has its ${xlm(delivery)}.`);
          router.push(tripScreen);
        }
      } else {
        await reload();
        setBusy(false);
      }
    }
  }

  const here = trip.pickedAt !== null;
  return (
    <div className="journey signing" data-read={!signed || undefined}>
      <section className="say" aria-label="The box">
        <Role>{whoYouAre(seat, trip)}</Role>
        <h1>
          <Unbroken>
            {trip.deliveredAt !== null
              ? `Order ${shipment.number} is signed for.`
              : here
                ? `Sign for Order ${shipment.number}.`
                : `${name} brings you Order ${shipment.number}.`}
          </Unbroken>
        </h1>
        <p className="lead">
          {signed ? (
            <>
              You signed for {num(signed.counted)} of {num(total)}, {inWords(signed.condition)}.
            </>
          ) : (
            <>
              You should have {num(total)} {unit} of{" "}
              {shipment.goods.map((g) => lower(g.name)).join(" and ")}. Keep between 2 and 8&nbsp;°C.
            </>
          )}
        </p>
        {signed && filed?.note && <p className="aside">Your note: {filed.note}</p>}
        {refused && (
          <p className="no-stop">
            You refused this box at {clock(refused.createdAt, now)}. If you sign now, you take it after
            all.
          </p>
        )}
        <Standing online={online} ledger={shipment.ledger} />
        <p className="saved" role="status" ref={line}>
          {message ||
            (trip.deliveredAt !== null && !signed && !busy
              ? "The box is signed for. Your count was not saved."
              : "")}
        </p>
      </section>
      {!signed && (
        <SignForm
          expected={total}
          unit={unit}
          entry={form}
          seen={opened && !refused ? "You opened this box on the way, so its seal is broken." : ""}
          privacy={shipment.privacy}
          onChange={setEntry}
        />
      )}
      <Chart
        shipment={{ ...shipment, trips }}
        now={now}
        focus={position}
        note={`Trip ${position} of ${shipment.tripCount}.`}
      />
      <Act
        who={whoYouAre(seat, trip)}
        action={busy ? "Signing for the box" : online ? slip.action : "Needs a connection"}
        small={wait ?? slip.small}
        done={null}
        busy={busy}
        off={!online || slip.kind === "wait"}
        onPress={() => once(press)}
        ways={
          trip.status === "moving" && !refused
            ? [{ label: "Refuse the box", href: reportHref(id, position, "receiver", true) }]
            : []
        }
      >
        {trip.status === "moving" && now < trip.terms.deliverBy && (
          <p className="before">
            <strong>Signing says you have the box.</strong> It pays {name} {xlm(delivery)} XLM at once
            and says nothing about what is inside. {NOT_INSIDE}
          </p>
        )}
        {slip.kind === "sign" && !busy && (
          // A passkey is known by its own address, also where the company signs with one made for the order.
          <Amounts
            signers={[(seat.usual ?? seat).signer.address]}
            pays={[{ stroops: delivery, to: name }]}
          />
        )}
      </Act>
      {!signed && (
        <section className="does">
          <h2>What your signature does</h2>
          <ul>
            <li>
              <strong>Your count is a second signature.</strong> It moves no money. Nobody else can
              change it.
            </li>
          </ul>
          {trip.status === "moving" && (
            <p>
              <strong>You may refuse the box.</strong> You sign a report then, not a delivery. {short}{" "}
              keeps its {xlm(pickup)} for the pickup. The other {xlm(delivery + bonus)} stays locked
              until {clock(trip.terms.deliverBy, now)}, then can go back to{" "}
              {called(shipment.shipper, "the shipper")}.
            </p>
          )}
        </section>
      )}
      <MoneyLine money={moneyOf(trips)} />
    </div>
  );
});
