import { expect, test } from "bun:test";
import { earlierLine, menuFor } from "./navigation";

const labels = (path: string, archive = false) => menuFor(path, archive).map(([, label]) => label);
const old = ["Desk", "Missions", "Payments", "Budgets", "Receipts", "Proof lab", "Docs"];

test("the pages the product shares with the earlier demos show the product's menu", () => {
  for (const path of ["/docs", "/verify"]) {
    expect(labels(path)).toEqual(["Shipments", "Check a link", "Docs"]);
    expect(menuFor(path, false).map(([to]) => to)).toEqual(["/", "/verify", "/docs"]);
  }
  // Every earlier page keeps its own menu, and the archive has no product to lead to.
  for (const path of ["/app", "/missions", "/payments", "/budgets", "/receipts", "/lab", "/r/ab"])
    expect(labels(path)).toEqual(old);
  for (const path of ["/docs", "/verify", "/app"]) expect(labels(path, true)).toEqual(old);
});

test("every other earlier page says that it is one, and the desk says it itself", () => {
  for (const path of ["/missions", "/payments", "/budgets", "/receipts", "/lab", "/r/ab", "/recover"])
    expect(earlierLine(path, false)).toBe(true);
  // The desk has the line on its own page. The shared pages belong to the product.
  for (const path of ["/app", "/docs", "/verify"]) expect(earlierLine(path, false)).toBe(false);
  for (const path of ["/missions", "/app", "/docs"]) expect(earlierLine(path, true)).toBe(false);
});

test("an address that is no page shows the product's menu, and is not called an earlier demo", () => {
  for (const path of ["/nope", "/boards", "/r", "/application", "/docs/more"]) {
    expect(labels(path)).toEqual(["Shipments", "Check a link", "Docs"]);
    expect(earlierLine(path, false)).toBe(false);
  }
  // The archive holds the earlier demos alone, so there every address keeps their menu.
  expect(labels("/nope", true)).toEqual(old);
  expect(earlierLine("/nope", true)).toBe(false);
});

test("the page for an address that is no page has one menu, whatever the address is under", () => {
  // That page is built once, for every such address. The server builds it without the address and the browser has
  // it, so a menu chosen by the address would be one menu from the server and another in the browser.
  const lost = (path: string, archive = false) => menuFor(path, archive, true).map(([, label]) => label);
  for (const path of [
    "/_not-found",
    "/missions/none/at/all",
    "/lab/none",
    "/r/a/b",
    "/examples/a/b",
    "/nope",
  ]) {
    expect(lost(path)).toEqual(["Shipments", "Check a link", "Docs"]);
    expect(earlierLine(path, false, true)).toBe(false);
  }
  // A page of the earlier demos that is there keeps their menu and their line, also for a case that is not found.
  expect(labels("/missions/none")).toEqual(old);
  expect(earlierLine("/missions/none", false)).toBe(true);
  for (const path of ["/_not-found", "/missions/none/at/all"]) {
    expect(lost(path, true)).toEqual(old);
    expect(earlierLine(path, true, true)).toBe(false);
  }
});
