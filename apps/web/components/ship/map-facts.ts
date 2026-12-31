// What the live map draws, worked out from the same facts the page prints. Nothing here knows about a canvas.
import { moneyOf } from "@steed/sdk/shipment";
import type { Mode, Shipment, Trip } from "@steed/sdk/shipment-wire";
import { boxAt, MODES } from "../../lib/ship/board";
import { SHIPMENT, START, STOPS } from "../../lib/ship/sample";
import { clock, STATE_WORDS, statusTone, statusWords, xlm } from "../../lib/ship/words";
import { nameOf, shortOf } from "./ticket";

/** How a trip's line is drawn. The words beside it say the same. */
export type Way = "plan" | "open" | "moving" | "late" | "cold" | "warm" | "unproven" | "ended";
export type MapLeg = {
  position: number;
  mode: Mode;
  plate: string;
  carrier: string;
  way: Way;
  /** Where the vehicle stands: at the stop it leaves, on the way, or at the stop that signed. Never a point between. */
  at: "from" | "way" | "to";
  /** One short line for the picture, and the full line for a screen reader. end is one of the three results. */
  tag: string;
  end: string;
  words: string;
};
export type MapFacts = {
  /** short is the name a narrow picture has room for. */
  stops: { position: number; name: string; short: string; place: string }[];
  legs: MapLeg[];
  /** stop: a stop's position. leg: a trip's position. null: no record says, or it is not this company's to see. */
  box: { stop: number } | { leg: number } | null;
  boxWords: string;
  /** The trip this screen is about. */
  focus: number | null;
  summary: string[];
};

/**
 * Where the sample's four places sit on the relief, in its own pixels (1200 by 1080, north up). Placed by hand
 * on the shore of a real bay. The names are invented.
 */
export const PLACES: readonly (readonly [number, number])[] = [
  [365, 455],
  [812, 428],
  [1060, 420],
  [835, 160],
];
/** The points a trip's line passes between its two stops. The truck keeps to the land. */
export const BENDS: { readonly [position: number]: readonly (readonly [number, number])[] } = {
  1: [
    [470, 500],
    [640, 500],
    [760, 462],
  ],
  2: [
    [840, 445],
    [900, 470],
    [980, 468],
    [1040, 445],
  ],
  3: [],
};

const ENDS: { readonly [way in Way]?: string } = {
  cold: STATE_WORDS.cold,
  warm: STATE_WORDS.warm,
  unproven: STATE_WORDS.noProof,
};
export function wayOf(trip: Trip, now: number): Way {
  const { status } = trip;
  if (status === "planned" || status === "waiting") return "plan";
  if (status === "cold" || status === "warm") return status;
  if (statusTone(trip, now) === "orange") return "late";
  if (status === "refunded") return trip.deliveredAt !== null ? "unproven" : "ended";
  return status === "moving" ? "moving" : "open";
}
function tagOf(trip: Trip, way: Way, now: number): string {
  if (trip.pickedAt !== null && trip.deliveredAt === null)
    return trip.status === "moving"
      ? `On the way since ${clock(trip.pickedAt, now)}`
      : `Left ${clock(trip.pickedAt, now)}. Never signed for`;
  if (trip.deliveredAt !== null) return `Signed for ${clock(trip.deliveredAt, now)}`;
  return way === "plan" ? "Not locked" : way === "open" ? "Locked" : way === "late" ? "Expired" : "";
}
function moneyWords(trip: Trip): string {
  const money = moneyOf([trip]);
  return [
    money.locked > 0n && `${xlm(money.locked)} XLM locked.`,
    money.carriers > 0n && `${xlm(money.carriers)} XLM paid.`,
    money.back > 0n && `${xlm(money.back)} XLM back to the shipper.`,
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * The map's facts, or null when a stop is not one of the sample's four places. Then the page keeps its strip map.
 * A carrier or a stop is given only its own trips and their stops, and the map says no more than those show.
 * now is the last closed ledger's time.
 */
export function mapFacts(given: {
  role: Shipment["role"];
  tripCount: number;
  stops: Shipment["stops"];
  trips: Trip[];
  now: number;
  focus?: number;
}): MapFacts | null {
  const stops = [...given.stops].sort((a, b) => a.position - b.position);
  const known = stops.every(
    (stop, n) => STOPS[stop.position]?.place === stop.place && stops[n - 1]?.position !== stop.position,
  );
  if (stops.length < 2 || !known) return null;
  const has = (position: number) => stops.some((stop) => stop.position === position);
  const legs = given.trips
    .filter((trip) => trip.live && has(trip.position - 1) && has(trip.position))
    .sort((a, b) => a.position - b.position)
    .map((trip): MapLeg => {
      const way = wayOf(trip, given.now);
      const carrier = nameOf(trip.carrier, "no carrier yet");
      const said = [statusWords(trip, given.now), moneyWords(trip)].filter(Boolean).join(" ");
      return {
        position: trip.position,
        mode: trip.mode,
        plate: `${MODES[trip.mode]} · ${carrier}`,
        carrier: carrier === "no carrier yet" ? "No carrier yet" : carrier,
        way,
        at: trip.pickedAt === null ? "from" : trip.deliveredAt === null ? "way" : "to",
        tag: tagOf(trip, way, given.now),
        end: ENDS[way] ?? "",
        words: `Trip ${trip.position}, ${MODES[trip.mode].toLowerCase()}, ${carrier}. ${said}`,
      };
    });
  if (legs.length === 0) return null;

  // The shipper is given every trip. Anyone else's last signature need not be the box's last.
  const whole = given.role === "shipper";
  const held = boxAt({ stops, trips: given.trips });
  let box: MapFacts["box"] = null;
  let boxWords = "";
  if (!held)
    boxWords = whole
      ? "Trip 1 is not picked up yet, so no signature says where the box is."
      : "Your trip has not started. Your trips do not show where the box is.";
  else if (held.trip.deliveredAt === null) {
    const { trip } = held;
    const carrier = nameOf(trip.carrier, "the carrier");
    // Only a try that is still the trip's own, and still moving on the ledger, has the box on its vehicle.
    if (trip.live && trip.status === "moving" && has(trip.position - 1) && has(trip.position))
      box = { leg: trip.position };
    boxWords =
      trip.status === "moving"
        ? `The box is on trip ${trip.position} with ${carrier} since ${clock(held.since, given.now)}. No record says where on the way.`
        : `The box left with ${carrier} at ${clock(held.since, given.now)}. It was never signed for. ${whole ? "No record says where it is." : "Your trips do not show where it is."}`;
  } else if (held.stop) {
    const next = held.trip.position + 1;
    const last = held.trip.position >= given.tripCount;
    if (whole || last || given.trips.some((trip) => trip.live && trip.position === next)) {
      box = { stop: held.stop.position };
      boxWords = `The box is at ${held.stop.name}, ${held.stop.place}, since ${clock(held.since, given.now)}.`;
    } else
      boxWords = `${held.stop.name} signed for the box at ${clock(held.since, given.now)}. Your trips do not show where it went after that.`;
  }
  const places = stops.map(({ position, name, place }) => ({
    position,
    name,
    short: shortOf({ address: "", name }),
    place,
  }));
  return {
    stops: places,
    legs,
    box,
    boxWords,
    focus: given.focus ?? null,
    summary: [
      `A map of the bay with ${places.length} stops and ${legs.length} ${legs.length === 1 ? "trip" : "trips"}. The places are invented names on a real bay.`,
      ...places.map((stop) => `Stop ${stop.position + 1}, ${stop.name}, ${stop.place}.`),
      ...legs.map((leg) => leg.words),
      ...(boxWords ? [boxWords] : []),
    ],
  };
}

/** The finished example that Home prints beside its map: trip 2's box was opened, the other two trips passed. */
export function exampleFacts(): MapFacts {
  const ends = ["cold", "warm", "cold"] as const;
  const trips = SHIPMENT.trips.map((trip, n): Trip => {
    const picked = START + 360 + n * 600;
    return {
      ...trip,
      status: ends[n] ?? "cold",
      terms: {
        ...trip.terms,
        pickupBy: START + trip.terms.pickupBy,
        deliverBy: START + trip.terms.deliverBy,
      },
      pickedAt: picked,
      deliveredAt: picked + 360,
      closedAt: picked + 420,
    };
  });
  const facts = mapFacts({
    role: "shipper",
    tripCount: SHIPMENT.tripCount,
    stops: SHIPMENT.stops,
    trips,
    now: START + 2040,
  });
  if (!facts) throw Error("The sample is on the map");
  return facts;
}
