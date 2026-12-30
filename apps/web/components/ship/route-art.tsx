"use client";

import type { Mode, Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { CSSProperties } from "react";
import { boxAt, boxLeft, liveTrips, MODES, tripTotal } from "../../lib/ship/board";
import { xlm } from "../../lib/ship/words";
import type { Pose } from "./chart";
import { LiveMap, useFits } from "./live-map";
import { mapFacts, type Way, wayOf } from "./map-facts";
import { nameOf } from "./ticket";
import "./route-art.css";

/** How a trip's piece of line looks beside its words. The words say the same. */
export const piece: Record<Way, string> = {
  plan: "way plan",
  open: "way",
  moving: "way",
  late: "way",
  cold: "way cold",
  warm: "way warm",
  unproven: "way unproven",
  ended: "way unproven",
};

/** A stop, seen from the side. */
export const Disc = () => (
  <svg className="disc" viewBox="0 0 22 14" aria-hidden="true">
    <path d="M1 5.2v3.4c0 2.5 4.5 4.6 10 4.6s10-2.1 10-4.6V5.2" />
    <ellipse cx="11" cy="5.2" rx="10" ry="4.4" />
  </svg>
);
const Box = ({ style }: { style: CSSProperties }) => (
  <svg className="cube" viewBox="0 0 40 44" aria-hidden="true" style={style}>
    <path d="M20 2 38 11v22L20 42 2 33V11z" />
    <path d="m2 11 18 9 18-9M20 20v22" />
    <path className="strap" d="m9 7.5 18 9v7l4-2v-7l-18-9z" />
  </svg>
);

export type RouteLeg = { who: string; what: string; way: Way };
type Point = { x: number; y: number };
/** Where the stops stand in the drawing, in hundredths of it: from the lower left to the upper right. */
export function spots(count: number): Point[] {
  return Array.from({ length: count }, (_, n) => {
    const t = count > 1 ? n / (count - 1) : 0;
    const wave = n === 0 || n === count - 1 ? 0 : n % 2 ? 5 : -4;
    return { x: 15 + 63 * t, y: 73 - 44 * t + wave };
  });
}
/** A trip's line sags to its right or climbs to its left, in turn, so that two of them never look like one. */
function bend(from: Point, to: Point, n: number) {
  const [dx, dy] = [to.x - from.x, to.y - from.y];
  const by =
    n % 2 ? { x: from.x + 0.4 * dx, y: to.y + 0.02 * dy } : { x: from.x + 0.62 * dx, y: from.y };
  return { by, mid: { x: (from.x + 2 * by.x + to.x) / 4, y: (from.y + 2 * by.y + to.y) / 4 } };
}
const at = ({ x, y }: Point): CSSProperties => ({ left: `${x}%`, top: `${y}%` });

/**
 * An order's route as its shipper wrote it. It is a drawing and not a map: nothing says where these places are.
 * legs: the trip that leaves each stop, or null for one that its reader is not told of. box: the stop or the trip that
 * has the box, counted from 0. focus: the one trip the screen is about, and the only one that gets its words here.
 */
export function RouteArt({
  stops,
  legs,
  box,
  focus,
  caption,
}: {
  stops: readonly { name: string; place: string }[];
  legs: readonly (RouteLeg | null)[];
  box?: { stop: number } | { leg: number } | null;
  focus?: number;
  caption: string;
}) {
  const points = spots(stops.length);
  const lines = legs.flatMap((leg, n) => {
    const [from, to] = [points[n], points[n + 1]];
    return leg && from && to ? [{ leg, from, to, n, ...bend(from, to, n) }] : [];
  });
  const boxed = box && ("stop" in box ? points[box.stop] : lines.find(({ n }) => n === box.leg)?.mid);
  const told = focus === undefined ? lines : lines.filter(({ n }) => n === focus);
  return (
    <figure className="route-art">
      <div aria-hidden="true">
        <svg className="lines" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {lines.map(({ leg, from, to, by, n }) => {
            const d = `M${from.x} ${from.y}Q${by.x} ${by.y} ${to.x} ${to.y}`;
            return (
              <g key={n} data-way={leg.way}>
                <path d={d} />
                {leg.way !== "plan" && <path className="fill" d={d} />}
              </g>
            );
          })}
        </svg>
        {points.map((point, n) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a stop is its place in the route
          <span key={n} className="spot" style={at(point)}>
            <i />
            <i />
            <i />
            <Disc />
          </span>
        ))}
        {boxed && <Box style={at(boxed)} />}
        {/* The words beside the drawing name every stop and trip. Here only as many are named as do not lie over others. */}
        {stops.map((stop, n) => {
          const under = n > 0 && n < stops.length - 1;
          return under && stops.length > 4 ? null : (
            <p
              // biome-ignore lint/suspicious/noArrayIndexKey: a stop is its place in the route
              key={n}
              className="tag"
              data-under={under || undefined}
              data-end={n === stops.length - 1 || undefined}
              style={at(points[n] as Point)}
            >
              <b>{stop.name}</b>
              {stop.place && <span>{stop.place}</span>}
            </p>
          );
        })}
        {told.length < 3 &&
          told.map(({ leg, mid, n }) => (
            <p key={n} className="tag leg" data-under={n % 2 === 0 || undefined} style={at(mid)}>
              <b>{leg.who}</b>
              <span>{leg.what}</span>
            </p>
          ))}
      </div>
      <figcaption>{caption}</figcaption>
    </figure>
  );
}

const DESK: Pose = {
  view: {
    ...{ fits: 1.02, x: 1.38, y: 1.4, around: 0.4, over: 0.98, far: 17.6 },
    ...{ shift: [0, -0.02], clear: [4.3, 5.8] },
  },
  phone: {
    ...{ fits: 1.7, x: 1.35, y: 1.5, around: 0.45, over: 0.98, far: 10.6 },
    ...{ shift: [0, -0.04], scale: 0.62, track: 3.8 },
  },
  wide: 900,
};
/** Whether the drawing stands beside the words. Under this width it comes after them. */
export const BESIDE = "(min-width: 900px)";

/** How a trip travels, after its number. Another way than these three has no name here. */
export const byWords = (mode: Mode) => (mode === "other" ? "" : ` by ${MODES[mode].toLowerCase()}`);

/**
 * What the drawing shows of a shipment: who carries each trip, how and for how much, and where the box is. A company
 * that is given only its own trips sees no line between two stops that somebody else's trip joins.
 */
export function routeOf(
  shipment: Pick<Shipment, "role" | "stops" | "trips" | "tripCount">,
  now: number,
  /** The position of the trip that the screen is about. */
  focus?: number,
): Omit<Parameters<typeof RouteArt>[0], "caption"> {
  const stops = [...shipment.stops].sort((a, b) => a.position - b.position);
  const trips = liveTrips(shipment.trips);
  const legs = stops.slice(1).map((stop, n): RouteLeg | null => {
    const trip = trips.find((t) => t.position === stop.position);
    if (!trip || stops[n]?.position !== stop.position - 1) return null;
    const name = `Trip ${trip.position}${byWords(trip.mode)}`;
    return {
      who: trip.carrier ? nameOf(trip.carrier) : name,
      what: `${trip.carrier ? name : "Not taken yet"}, ${xlm(tripTotal(trip))} XLM`,
      way: wayOf(trip, now),
    };
  });
  const held = boxAt(shipment);
  const to = held && stops.findIndex((stop) => stop.position === held.trip.position);
  // Before the first pickup the box waits where the shipper wrote that it starts. Nobody draws it where no record says.
  const box = !held
    ? shipment.stops.some((stop) => stop.position === 0)
      ? { stop: 0 }
      : null
    : to === null || to < 0 || boxLeft(shipment)
      ? null
      : held.trip.deliveredAt !== null
        ? { stop: to }
        : held.trip.status === "moving"
          ? { leg: to - 1 }
          : null;
  const about = stops.findIndex((stop) => stop.position === focus) - 1;
  return { stops, legs, box, focus: about < 0 ? undefined : about };
}

/**
 * The drawing beside a shipper's screen: the bay for the demo's four places, and the written route for any other.
 * example: the page has no shipment of its own to draw.
 */
export function ShipmentArt({
  shipment,
  now,
  example = false,
}: {
  shipment: Shipment;
  now: number;
  example?: boolean;
}) {
  const beside = useFits(BESIDE);
  const { stops, role, tripCount } = shipment;
  const facts = mapFacts({ role, tripCount, stops, trips: shipment.trips, now });
  const written = (
    <RouteArt
      {...routeOf(shipment, now)}
      caption={
        example
          ? "An example route. Not a map."
          : facts
            ? "The demo's route. Not a map."
            : "The route as you wrote it. Not a map."
      }
    />
  );
  if (!facts) return written;
  return (
    <LiveMap
      key={String(beside)}
      className="route-map"
      facts={beside === null ? null : facts}
      pose={DESK}
      full
      caption={
        <span>
          {example
            ? "An example route."
            : "Example data. The boat, the truck and the drone are drawn, not tracked."}{" "}
          Map data: U.S. Geological Survey.
        </span>
      }
    >
      {written}
    </LiveMap>
  );
}
