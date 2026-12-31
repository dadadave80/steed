import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SHIPMENT, START } from "../../lib/ship/sample";
import { RouteArt, routeOf } from "./route-art";

/** The names that the drawing of a route with so many stops writes. */
const named = (count: number) => {
  const html = renderToStaticMarkup(
    createElement(RouteArt, {
      stops: Array.from({ length: count }, (_, n) => ({ name: `Stop ${n + 1}`, place: "" })),
      legs: Array.from({ length: count - 1 }, (_, n) => ({
        ...{ who: `Carrier ${n + 1}`, what: `Trip ${n + 1}, 80 XLM`, way: "plan" as const },
      })),
      caption: "",
    }),
  );
  expect(html.split('class="spot"')).toHaveLength(count + 1);
  return [...html.matchAll(/<b>(.*?)<\/b>/g)].map((name) => name[1]);
};

test("a drawing draws every stop, and names only as many as do not lie over each other", () => {
  expect(named(2)).toEqual(["Stop 1", "Stop 2", "Carrier 1"]);
  expect(named(3)).toEqual(["Stop 1", "Stop 2", "Stop 3", "Carrier 1", "Carrier 2"]);
  expect(named(4)).toEqual(["Stop 1", "Stop 2", "Stop 3", "Stop 4"]);
  expect(named(5)).toEqual(["Stop 1", "Stop 5"]);
  expect(named(9)).toEqual(["Stop 1", "Stop 9"]);
});

test("a trip that nobody took yet has its number for a name, and says so", () => {
  const [first, ...rest] = SHIPMENT.trips;
  const { legs, box } = routeOf({ ...SHIPMENT, trips: [{ ...first!, carrier: null }, ...rest] }, START);
  expect(legs[0]).toMatchObject({ who: "Trip 1 by boat", what: "Not taken yet, 80 XLM" });
  expect(legs[1]).toMatchObject({ who: "Kestrel Freight", what: "Trip 2 by truck, 115 XLM" });
  // The box waits where the shipper wrote that it starts.
  expect(box).toEqual({ stop: 0 });
});

test("a company sees its own trips in the drawing, and no line or box that it is not told of", () => {
  const [one, two, three] = SHIPMENT.trips;
  const seen = (positions: number[], more: object = {}) =>
    routeOf(
      {
        ...{ role: "member" as const, tripCount: 3 },
        stops: SHIPMENT.stops.filter((s) =>
          positions.some((n) => s.position === n || s.position === n - 1),
        ),
        trips: [one!, two!, three!]
          .filter((t) => positions.includes(t.position))
          .map((t) => ({ ...t, ...more })),
      },
      START,
      positions.at(-1),
    );
  const second = seen([2]);
  expect(second.legs.map((leg) => leg?.who)).toEqual(["Kestrel Freight"]);
  expect([second.box, second.focus]).toEqual([null, 0]);
  // Between its first and its third trip somebody else carries the box.
  const both = seen([1, 3]);
  expect(both.legs.map((leg) => leg?.who)).toEqual(["Brine Line Marine", undefined, "Swift Wing Air"]);
  expect(both.focus).toBe(2);
  expect(seen([2], { status: "moving", pickedAt: START }).box).toEqual({ leg: 0 });
  // The next stop signed for it, and where it went from there is not this company's to see.
  expect(seen([2], { status: "delivered", pickedAt: START, deliveredAt: START + 9 }).box).toBeNull();
});
