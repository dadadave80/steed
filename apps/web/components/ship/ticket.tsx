import type { TicketProps } from "../../lib/ship/types";
import { statusWords, xlm } from "../../lib/ship/words";

const modes = { boat: "Boat", truck: "Truck", drone: "Drone", other: "Other" } as const;

/** One trip: who carries it, what it pays and where it stands. Folded shows the state line only. */
export function Ticket({ trip, folded = false, paper = false }: TicketProps) {
  const { pickupFee, deliveryFee, bonus } = trip.terms;
  const total = BigInt(pickupFee) + BigInt(deliveryFee) + BigInt(bonus);
  return (
    <article data-paper={paper || undefined}>
      <h3>
        Trip {trip.position}, {modes[trip.mode]}
      </h3>
      <p>{trip.carrier?.name ?? "No carrier yet"}</p>
      <p>
        <strong>{xlm(total)}</strong> XLM
      </p>
      {!folded && (
        <ul>
          <li>{xlm(BigInt(pickupFee))} XLM when both sign the pickup</li>
          <li>{xlm(BigInt(deliveryFee))} XLM when the receiver signs for the box</li>
          <li>{xlm(BigInt(bonus))} XLM if the box stays sealed, and between 2 and 8 °C</li>
        </ul>
      )}
      <p>{statusWords(trip, trip.seenAt ?? 0)}</p>
    </article>
  );
}
