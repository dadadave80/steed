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
  // A page under an earlier demo that is not there still belongs to them.
  expect(labels("/missions/none/at/all")).toEqual(old);
  expect(earlierLine("/examples/none", false)).toBe(true);
  // The archive holds the earlier demos alone, so there every address keeps their menu.
  expect(labels("/nope", true)).toEqual(old);
  expect(earlierLine("/nope", true)).toBe(false);
});
