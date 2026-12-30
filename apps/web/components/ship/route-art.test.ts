import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SHIPMENT, START } from "../../lib/ship/sample";
import { legsOf, RouteArt } from "./route-art";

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
  const legs = legsOf([{ ...first!, carrier: null }, ...rest], START);
  expect(legs[0]).toMatchObject({ who: "Trip 1 by boat", what: "Not taken yet, 80 XLM" });
  expect(legs[1]).toMatchObject({ who: "Kestrel Freight", what: "Trip 2 by truck, 115 XLM" });
});
