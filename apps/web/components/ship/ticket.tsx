import type { Company, Trip } from "@steed/sdk/shipment-wire";
import type { CSSProperties, ReactNode } from "react";
import { SEATS } from "../../lib/ship/sample";
import type { TicketProps } from "../../lib/ship/types";
import { STATE_WORDS, statusTone, statusWords, xlm } from "../../lib/ship/words";

const modes = { boat: "Boat", truck: "Truck", drone: "Drone", other: "Other" } as const;
/** The contract takes no delivery sooner than this after the pickup. */
export const LEAST_SECS = 15;

export const nameOf = (company: Company | null, none = "No carrier yet") =>
  company ? (company.name ?? `${company.address.slice(0, 4)}…${company.address.slice(-4)}`) : none;
/** "Brine Line" for Brine Line Marine. A company the sample does not know keeps its whole name. */
export const shortOf = (company: Company | null, none = "the carrier") =>
  SEATS.find((s) => s.name === company?.name)?.short ?? nameOf(company, none);

export type Stub = {
  amount: bigint;
  /** plan: nothing is locked yet. due: locked. paid: with the carrier. back: with the shipper again. */
  is: "plan" | "due" | "paid" | "back";
  when: string;
  foot: string;
  short: string;
  /** Seconds of the ledger's clock, while the box is out. */
  clock?: number;
};

type Words = Omit<Stub, "amount">;
/** The three parts of one trip's money, and what each waits for or who has it. */
export function stubsOf(trip: Trip): Stub[] {
  const { terms, status, pickedAt, deliveredAt, seenAt } = trip;
  const to = shortOf(trip.carrier);
  const is: Stub["is"] = status === "planned" || status === "waiting" ? "plan" : "due";
  const over = status === "refunded";
  const back: Words = { is: "back", when: "back to the shipper", foot: "", short: "Returned" };
  const picked = pickedAt !== null;
  const signed = deliveredAt !== null;
  const receiver = nameOf(trip.receiver, "The receiver");
  const clock =
    status === "moving"
      ? Math.max(0, Math.min(LEAST_SECS, (seenAt ?? pickedAt ?? 0) - (pickedAt ?? 0)))
      : undefined;
  const pickup: Words = picked
    ? { is: "paid", when: `to ${to}`, foot: "Both signed", short: "Paid" }
    : over
      ? back
      : { is, when: "when both sign the pickup", foot: "", short: "at pickup" };
  const delivery: Words = signed
    ? {
        is: "paid",
        when: `to ${to}, the moment ${shortOf(trip.receiver, "the receiver")} signed`,
        foot: "",
        short: "Paid",
      }
    : over
      ? back
      : {
          is,
          when: "when the receiver signs for the box",
          foot: `${receiver} signs here`,
          short: "at delivery",
          clock,
        };
  const waiting = "if the box stays sealed, and between 2 and 8 °C";
  const bonus: Words =
    status === "cold"
      ? { is: "paid", when: `to ${to}`, foot: STATE_WORDS.cold, short: "Paid" }
      : status === "warm"
        ? { ...back, foot: STATE_WORDS.warm }
        : over
          ? { ...back, foot: signed ? STATE_WORDS.noProof : "" }
          : status === "delivered"
            ? { is, when: waiting, foot: "Still locked", short: "Still locked" }
            : { is, when: waiting, foot: "", short: "if it stays sealed and cold" };
  return [
    { ...pickup, amount: BigInt(terms.pickupFee) },
    { ...delivery, amount: BigInt(terms.deliveryFee) },
    { ...bonus, amount: BigInt(terms.bonus) },
  ];
}

export function Amount({ stroops, of }: { stroops: bigint; of?: bigint }) {
  const text = xlm(stroops);
  return (
    <p className="amt" data-long={text.length > 4 || undefined}>
      <b>{text}</b> {of === undefined ? "XLM" : `of ${xlm(of)} XLM`}
    </p>
  );
}

const captions = ["at pickup", "at delivery", "if it stays sealed and cold"];

/**
 * One trip: who carries it, what it pays and where it stands. Open shows its three parts. Folded shows the sum and
 * the state. Paper is the printed form for the home page and the public page, and children go at its foot.
 */
export function Ticket({
  trip,
  folded = false,
  paper = false,
  of,
  children,
}: TicketProps & { of?: number; children?: ReactNode }) {
  const now = trip.seenAt ?? 0;
  const state = statusWords(trip, now);
  const tone = statusTone(trip, now);
  const stubs = stubsOf(trip);
  const sum = (is: Stub["is"]) => stubs.reduce((n, s) => (s.is === is ? n + s.amount : n), 0n);
  const total = stubs.reduce((n, s) => n + s.amount, 0n);
  const plan = stubs.every((s) => s.is === "plan");
  const closed = trip.closedAt !== null;
  const carrier = nameOf(trip.carrier);
  const number = `Trip ${trip.position}`;

  if (paper)
    return (
      <article className="trip" data-plan={plan || undefined}>
        <p className="thead">
          <b>{number}</b> · {modes[trip.mode]} · {carrier}
        </p>
        <ul className="tstubs">
          {stubs.map((s, n) => (
            <li key={captions[n]} data-is={s.is} data-long={xlm(s.amount).length > 4 || undefined}>
              <b>{xlm(s.amount)}</b> <small>{s.is === "back" ? s.when : captions[n]}</small>
            </li>
          ))}
        </ul>
        <p className="tend">
          <b>{state}</b> {!plan && <span>{`Paid ${xlm(sum("paid"))} of ${xlm(total)}.`}</span>}{" "}
          {children}
        </p>
      </article>
    );

  if (folded)
    return (
      <article className="ticket folded">
        <p className="tlabel">
          <span>
            <b>{number}</b> · {modes[trip.mode]}
          </span>
        </p>
        <div
          className="fold"
          data-is={plan ? "plan" : closed ? (sum("back") > 0n ? "back" : "paid") : "due"}
        >
          <p className="car">{carrier}</p>
          {closed && sum("back") > 0n ? (
            <Amount stroops={sum("paid")} of={total} />
          ) : (
            <Amount stroops={total} />
          )}
          <p className="state">{state}</p>
        </div>
      </article>
    );

  return (
    <article className="ticket open">
      <p
        className="tlabel"
        data-named={trip.status === "moving" || trip.status === "delivered" || undefined}
      >
        <span>
          <b>{of ? `${number} of ${of}` : number}</b> · {modes[trip.mode]}
          <span className="by"> · {carrier}</span>
        </span>{" "}
        <span className="now" data-tone={tone}>
          {state}
        </span>
      </p>
      <ul className="stubs">
        {stubs.map((s, n) => (
          <li key={captions[n]} className={`stub k${n + 1}`} data-is={s.is}>
            <Amount stroops={s.amount} />
            <p className="when">
              {s.is === "paid" && <span className="vh">paid </span>}
              {s.when}
            </p>
            {n === 1 && s.foot ? (
              <p
                className="signline"
                style={{ "--clock": (s.clock ?? 0) / LEAST_SECS } as CSSProperties}
              >
                <span className="lg">{s.foot}</span>
                {s.clock === undefined ? (
                  <span className="sh">{s.short}</span>
                ) : (
                  <span>{`${s.clock} of ${LEAST_SECS} s`}</span>
                )}
              </p>
            ) : (
              <p className="foot">
                <span className="lg">{s.foot}</span>
                <span className="sh">{s.short}</span>
              </p>
            )}
          </li>
        ))}
      </ul>
    </article>
  );
}
