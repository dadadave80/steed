import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { sharedPath, shipPath } from "./ship-paths";

const ship = [
  "/",
  "/start",
  "/invite",
  "/board",
  "/orders/new",
  "/work",
  "/arrivals",
  "/shipments/x",
  "/shipments/x/plan",
  "/shipments/x/trips/1",
  "/shipments/x/trips/1/sign",
  "/shipments/x/trips/1/report",
  "/shipment/x",
  "/waybill",
  "/waybill/x",
  "/result",
];
const earlier = ["/app", "/verify", "/docs", "/missions", "/missions/x", "/receipts", "/r/x", "/lab"];

test("shipment paths skip the earlier demos' wrapper", () => {
  for (const path of ship) expect(shipPath(path, false), path).toBe(true);
  for (const path of earlier) expect(shipPath(path, false), path).toBe(false);
});

test("the archive has no shipment path", () => {
  for (const path of [...ship, ...earlier]) expect(shipPath(path, true), path).toBe(false);
});

test("every page file is on the side its folder says", async () => {
  const app = resolve(import.meta.dir, "../app");
  const pages = await Array.fromAsync(new Bun.Glob("**/page.tsx").scan({ cwd: app }));
  const route = (file: string) =>
    `/${file
      .split("/")
      .slice(0, -1)
      .filter((part) => !part.startsWith("("))
      .map((part) => (part === "[n]" ? "1" : part.startsWith("[") ? "x" : part))
      .join("/")}`;
  const inside = pages.filter((file) => file.startsWith("(ship)/"));
  expect(inside.map(route).sort()).toEqual([...ship].sort());
  for (const file of pages) expect(shipPath(route(file), false), file).toBe(file.startsWith("(ship)/"));
});

test("the docs and the link check have the shipments' header, and in the archive the earlier demos'", async () => {
  for (const path of ["/docs", "/verify"]) {
    expect([sharedPath(path, false), sharedPath(path, true)]).toEqual([true, false]);
    // The header comes from the page's own layout.
    const layout = await Bun.file(resolve(import.meta.dir, `../app${path}/layout.tsx`)).text();
    expect(layout).toContain("ship/product-frame");
  }
  for (const path of [...ship, "/app", "/receipts", "/r/x"])
    expect(sharedPath(path, false), path).toBe(false);
});
