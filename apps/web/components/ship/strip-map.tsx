import type { Trip } from "@steed/sdk/shipment-wire";
import type { StripMapProps } from "../../lib/ship/types";
import { clock, statusTone } from "../../lib/ship/words";
import { nameOf } from "./ticket";

/** How the line between two stops is drawn. The words beside it say the same. */
function way(trip: Trip | undefined): string {
  if (!trip) return "plan";
  const tone = statusTone(trip, trip.seenAt ?? 0);
  if (trip.status === "moving") return tone === "orange" ? "late" : "moving";
  if (trip.status === "cold" || trip.status === "warm") return trip.status;
  if (tone === "orange") return "late";
  if (trip.status === "refunded" && trip.deliveredAt !== null) return "unproven";
  if (trip.status === "open" || trip.status === "delivered") return "open";
  return "plan";
}

/**
 * The stops in order, the trips between them, and where the box is. box.with is a company's address.
 * mini draws the line only, for a row in a list. A screen reader still hears every stop. tall draws it from top to
 * bottom, for a screen that has room for it.
 * tripCount is the shipment's own count, because a member gets only its own trips' stops.
 */
export function StripMap({
  stops,
  trips,
  box,
  now,
  mini = false,
  tall = false,
  tripCount,
}: StripMapProps & { mini?: boolean; tall?: boolean; tripCount?: number }) {
  // One company can carry two trips or keep two stops. The box is in one place.
  const live = trips.filter((trip) => trip.live);
  const held =
    box &&
    live.find(
      (trip) =>
        trip.carrier?.address === box.with && trip.pickedAt !== null && trip.deliveredAt === null,
    );
  const reached = Math.max(
    0,
    ...live.filter((trip) => trip.deliveredAt !== null).map((trip) => trip.position),
  );
  const theirs = box && !held ? stops.filter((stop) => stop.company?.address === box.with) : [];
  const rest = theirs.find((stop) => stop.position === reached) ?? theirs[0];
  return (
    <ol className={tall ? "route" : mini ? "strip mini" : "strip"} aria-label="The way the box travels">
      {stops.map((stop, n) => {
        const out = live.find((trip) => trip.position === stop.position + 1);
        const last = n === stops.length - 1;
        const here = stop === rest;
        const aboard = !!out && out === held;
        const since = box ? clock(box.since, now) : "";
        return (
          <li key={stop.position} data-way={last ? undefined : way(out)} data-here={here || undefined}>
            <p className="vh">
              {`Stop ${stop.position + 1}${tripCount ? ` of ${tripCount + 1}` : ""}, ${stop.name}, ${stop.place}.`}
              {here && ` The box is here since ${since}.`}
              {out && ` Then trip ${out.position} with ${nameOf(out.carrier, "no carrier yet")}.`}
              {aboard && ` The box is on this trip since ${since}.`}
            </p>
            <div aria-hidden="true">
              <i className="dot" />
              {aboard && <i className="box" />}
              {!mini && (
                <>
                  <p className="stop">
                    <b>{stop.name}</b>
                    <span>{stop.place}</span>
                    {here && <span className="is">The box is here since {since}</span>}
                  </p>
                  {out && !last && (
                    <p className="leg">
                      <b>Trip {out.position}</b>
                      <span>{nameOf(out.carrier)}</span>
                      {aboard && <span className="is">Has the box since {since}</span>}
                    </p>
                  )}
                </>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
