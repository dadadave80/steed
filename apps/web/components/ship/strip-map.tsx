import type { StripMapProps } from "../../lib/ship/types";
import { clock } from "../../lib/ship/words";

/** The stops in order, the trips between them, and where the box is. box.with is a company's address. */
export function StripMap({ stops, trips, box }: StripMapProps) {
  return (
    <ol aria-label="The way the box travels">
      {stops.map((stop) => {
        const out = trips.find((trip) => trip.live && trip.position === stop.position + 1);
        return (
          <li key={stop.position}>
            <strong>{stop.name}</strong>, {stop.place}.
            {box && box.with === stop.company?.address && ` The box is here since ${clock(box.since)}.`}
            {out && ` Then trip ${out.position} with ${out.carrier?.name ?? "no carrier yet"}.`}
            {out &&
              box &&
              box.with === out.carrier?.address &&
              ` The box is on this trip since ${clock(box.since)}.`}
          </li>
        );
      })}
    </ol>
  );
}
