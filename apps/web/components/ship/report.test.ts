import { expect, test } from "bun:test";
import type { Trip } from "@steed/sdk/shipment-wire";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { draftReport } from "../../lib/ship/report";
import { SHIPMENT, START } from "../../lib/ship/sample";
import { reportQuery } from "./company";
import { firstEntry, ReportView } from "./report";

const trip: Trip = { ...SHIPMENT.trips[1]!, status: "moving", waybillId: "ab".repeat(32) };
const stop = trip.receiver!.address;
const entry = { how: "damaged" as const, counted: 380, note: "20 vials cracked." };
const view = (over: Partial<Parameters<typeof ReportView>[0]> = {}) =>
  render(
    createElement(ReportView, {
      trip,
      now: START,
      carrier: "Kestrel Freight",
      shipper: "Alder Vale Medical",
      expected: 400,
      unit: "doses",
      entry,
      text: draftReport({ trip, stop, expected: 400, entry, time: START }),
      mine: [],
      message: "",
      onChange() {},
      ...over,
    }),
  );

test("the report screen shows the ten lines that will be signed and says it moves no money", () => {
  const html = view();
  for (const words of [
    "Report a problem with trip 2.",
    "Refused",
    "Look at the seal first.",
    "Exactly what you will sign",
    "Steed stop report 1",
    "This message moves no money.",
    "Condition damaged",
    "Counted 380",
    "Time 2027-01-15T08:00:00Z",
    "This report moves no money.",
    "Nobody else can change a word of it. You cannot take it back, but you can add another.",
    "The time on it is your own clock. Nothing on the ledger fixes it.",
  ])
    expect(html).toContain(words);
});

test("a saved report can be saved as a copy, and two that differ are both shown", () => {
  const report = (counted: number, id: string) => ({
    id,
    waybillId: trip.waybillId!,
    signer: { address: stop, name: null },
    text: draftReport({ trip, stop, expected: 400, entry: { ...entry, counted }, time: START }),
    signature: "c2ln",
    note: entry.note,
    createdAt: START,
  });
  const one = view({ mine: [report(380, "a")] });
  expect(one).toContain("Your report is saved.");
  expect(one).toContain("So can anyone with the shipment link.");
  expect(one).toContain("Save a copy");
  expect(one).toContain("A saved copy checks without Steed.");
  expect(one).not.toContain("They say different things.");
  expect(view({ mine: [report(380, "a"), report(379, "b")] })).toContain(
    "You have filed 2 reports on this trip. They say different things.",
  );
});

test("the form opened to refuse the box counts nothing", () => {
  expect(firstEntry(reportQuery("?refused&as=receiver").refused, 400)).toEqual({
    how: "refused",
    counted: 0,
    note: "",
  });
  expect(firstEntry(false, 400)).toEqual({ how: "intact", counted: 400, note: "" });
});

test("a refused box stays with the carrier, under its full name", () => {
  const refused = { how: "refused" as const, counted: 0, note: "" };
  const before = view({ entry: refused });
  expect(before).toContain(
    "You sign a report, not a delivery. Kestrel Freight keeps its 15 for the pickup.",
  );
  const after = view({
    carrier: "Kestrel",
    entry: refused,
    mine: [
      {
        id: "a",
        waybillId: trip.waybillId!,
        signer: { address: stop, name: null },
        text: draftReport({ trip, stop, expected: 400, entry: refused, time: START }),
        signature: "c2ln",
        note: "",
        createdAt: START,
      },
    ],
  });
  expect(after).toContain("You refused the box.");
  expect(after).toContain(
    "Kestrel Freight keeps 15. Your report is saved. The box is still with Kestrel Freight.",
  );
});
