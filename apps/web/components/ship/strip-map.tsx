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
  if (trip.status === "open" || trip.status === "delivered") return "open";
  return "plan";
}

/**
 * The stops in order, the trips between them, and where the box is. box.with is a company's address.
 * mini draws the line only, for a row in a list. A screen reader still hears every stop.
 */
export function StripMap({ stops, trips, box, mini = false }: StripMapProps & { mini?: boolean }) {
  return (
    <ol className={mini ? "strip mini" : "strip"} aria-label="The way the box travels">
      {stops.map((stop, n) => {
        const out = trips.find((trip) => trip.live && trip.position === stop.position + 1);
        const last = n === stops.length - 1;
        const here = !!box && box.with === stop.company?.address;
        const aboard = !!box && !!out && box.with === out.carrier?.address;
        const since = box ? clock(box.since) : "";
        return (
          <li key={stop.position} data-way={last ? undefined : way(out)} data-here={here || undefined}>
            <p className="vh">
              {`Stop ${n + 1} of ${stops.length}, ${stop.name}, ${stop.place}.`}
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
