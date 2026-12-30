import { expect, test } from "bun:test";
import type { Trip } from "@steed/sdk/shipment-wire";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { SHIPMENT, START } from "../../lib/ship/sample";
import { firstAnswer, SignForm, signSlip } from "./sign";

const moving: Trip = {
  ...SHIPMENT.trips[0]!,
  status: "moving",
  waybillId: "ab".repeat(32),
  pickedAt: START + 100,
  terms: { ...SHIPMENT.trips[0]!.terms, pickupBy: START + 600, deliverBy: START + 1200 },
};
const clean = { how: "intact" as const, counted: 400, note: "" };
const at = (over: Partial<Parameters<typeof signSlip>[0]> = {}) =>
  signSlip({
    shipment: SHIPMENT,
    trip: moving,
    entry: clean,
    now: START + 200,
    carrier: "Brine Line",
    reported: false,
    ...over,
  });

test("a clean count signs for the box, and says it takes two signatures", () => {
  expect(at()).toEqual({
    kind: "sign",
    action: "Sign for 400 doses, intact",
    small: "Two signatures. The first pays Brine Line 50. The second records your count.",
  });
});

test("the button says the answer that will be signed", () => {
  expect(at({ entry: { how: "opened", counted: 380, note: "" } })).toEqual({
    kind: "sign",
    action: "Sign for 380 doses, opened",
    small:
      "Two signatures. Brine Line still gets 50. Your report says 380 of 400, opened, and moves no money.",
  });
  expect(at({ entry: { ...clean, how: "missing", counted: 399 } }).action).toBe(
    "Sign for 399 doses, some missing",
  );
  expect(at({ entry: { ...clean, how: "damaged" } }).action).toBe("Sign for 400 doses, damaged");
  expect(at({ entry: { ...clean, counted: 399 } }).small).toContain(
    "Your report says 399 of 400, intact",
  );
});

test("nothing can be signed before somebody says how the box is, and counts it", () => {
  const blank = firstAnswer({ demo: false, opened: false, refused: false, total: 400 });
  expect(blank.how).toBeNull();
  expect(blank.counted).toBeNaN();
  expect(at({ entry: blank })).toEqual({
    kind: "wait",
    action: "Sign for the box",
    small: "First say how the box is.",
  });
  expect(at({ entry: { ...blank, how: "intact" } })).toEqual({
    kind: "wait",
    action: "Sign for the box",
    small: "First enter your count.",
  });
  expect(at({ entry: { ...clean, how: null } }).kind).toBe("wait");
});

test("only the demo has an answer ready, and it is the one its seal gives", () => {
  const demo = { demo: true, opened: false, refused: false, total: 400 };
  expect(firstAnswer(demo)).toEqual(clean);
  expect(firstAnswer({ ...demo, opened: true })).toEqual({ ...clean, how: "opened" });
  // Whoever refused the box has said what it thinks of it. Nothing is put in its mouth after that.
  expect(firstAnswer({ ...demo, refused: true }).how).toBeNull();
});

test("the button waits for the 15 seconds and stops at the deadline", () => {
  expect(at({ now: START + 110 })).toEqual({
    kind: "wait",
    action: "Sign for the box",
    small: "Delivery counts from 15 seconds after pickup. The last ledger says 10.",
  });
  expect(at({ now: START + 1200 })).toEqual({
    kind: "report",
    action: "Sign a report",
    small: "Too late to sign for this box. The deadline was 08:20. You can still sign a report.",
  });
  expect(at({ trip: { ...moving, status: "open", pickedAt: null } }).kind).toBe("wait");
});

test("a box signed for with no count asks for the count again", () => {
  const delivered = { ...moving, status: "delivered" as const, deliveredAt: START + 200 };
  expect(at({ trip: delivered })).toEqual({
    kind: "resend",
    action: "Send the count again",
    small: "Brine Line already has its 50.",
  });
  expect(at({ trip: delivered, reported: true }).kind).toBe("done");
  expect(at({ trip: delivered, entry: { ...clean, how: null } })).toEqual({
    kind: "wait",
    action: "Send the count again",
    small: "First say how the box is.",
  });
});

const form = (entry: Parameters<typeof SignForm>[0]["entry"]) =>
  render(createElement(SignForm, { expected: 400, unit: "doses", entry, onChange() {} }));

test("the seal is asked about before the count", () => {
  const html = form(clean);
  const order = [
    "How is it?",
    "Look at the seal first.",
    "Intact",
    "Opened",
    "Damaged",
    "Some missing",
    "How many did you count?",
    "of 400 doses",
    "This box is simulated. A real stop signs for the sealed box, then opens it and counts.",
  ].map((words) => html.indexOf(words));
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(order).not.toContain(-1);
  expect(html).not.toContain("Refused");
  expect(html).not.toContain("Note");
});

test("with no answer yet nothing is chosen, and no note is asked for", () => {
  const html = form(firstAnswer({ demo: false, opened: false, refused: false, total: 400 }));
  expect(html).not.toContain("checked");
  expect(html).toContain('value=""');
  expect(html).not.toContain("Note");
});

test("a note shows for a problem, and a count above the order is questioned", () => {
  expect(form({ ...clean, how: "opened" })).toContain(
    "Short. Anyone with the shipment link can read it.",
  );
  expect(form({ ...clean, counted: 401 })).toContain(
    "That is more than the order says. Check the number.",
  );
});
