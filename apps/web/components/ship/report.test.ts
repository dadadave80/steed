import { expect, spyOn, test } from "bun:test";
import type { Trip } from "@steed/sdk/shipment-wire";
import * as navigation from "next/navigation";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { refusalOf } from "../../lib/ship/board";
import { COUNT_READERS, REPORT_READERS } from "../../lib/ship/private/words";
import * as lib from "../../lib/ship/report";
import { draftReport, type Entry } from "../../lib/ship/report";
import { SHIPMENT, START } from "../../lib/ship/sample";
import * as types from "../../lib/ship/types";
import * as company from "./company";
import { reportQuery } from "./company";
import { firstEntry, ReportDone, ReportScreen, ReportView } from "./report";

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

const filed = (how: Entry["how"], counted: number, id: string, note = "") => ({
  id,
  waybillId: trip.waybillId!,
  signer: { address: stop, name: null },
  text: draftReport({ trip, stop, expected: 400, entry: { how, counted, note }, time: START }),
  signature: "c2ln",
  note,
  createdAt: START,
});
const after = (over: Partial<Parameters<typeof ReportDone>[0]> = {}) => {
  const report = filed("refused", 0, "a", "The tape was cut.");
  return render(
    createElement(ReportDone, {
      trip,
      now: START,
      report,
      refused: true,
      shipper: "Alder Vale Medical",
      mine: [report],
      onMore() {},
      ...over,
    }),
  );
};

test("a saved report is over: it can be copied, and another one is asked for by itself", () => {
  const first = filed("damaged", 380, "a", entry.note);
  const one = after({ refused: false, report: first, mine: [first] });
  for (const words of [
    "Your report is saved.",
    "Your note: 20 vials cracked.",
    "This report moves no money.",
    "So can anyone with the shipment link.",
    "Save a copy",
    "A saved copy checks without Steed.",
    "Add another report",
  ])
    expect(one).toContain(words);
  expect(one).not.toContain("They say different things.");
  // The form and its button are gone, so a second press files no second report.
  expect(one).not.toContain("How is it?");
  const second = filed("damaged", 379, "b", entry.note);
  expect(after({ refused: false, report: second, mine: [first, second] })).toContain(
    "You have filed 2 reports on this trip. They say different things.",
  );
});

test("the form opened to refuse the box counts nothing, and any other form has no answer ready", () => {
  expect(firstEntry(reportQuery("?refused&as=receiver").refused)).toEqual({
    how: "refused",
    counted: 0,
    note: "",
  });
  expect(firstEntry(false).how).toBeNull();
  expect(firstEntry(false).counted).toBeNaN();
});

test("a refused box: who has it, until when it can still be signed for, and what comes back", () => {
  expect(view({ entry: { how: "refused", counted: 0, note: "" } })).toContain(
    "You sign a report, not a delivery. Kestrel Freight keeps its 15 for the pickup.",
  );
  const open = { ...trip, terms: { ...trip.terms, pickupBy: START + 600, deliverBy: START + 1200 } };
  const html = after({ trip: open });
  for (const words of [
    "You refused the box.",
    "Your report is signed, and Alder Vale Medical can read it.",
    "Kestrel Freight still has it. Steed does not order it back, so agree that with them.",
    "Kestrel Freight keeps its 15 for the pickup.",
    "Until 08:20",
    "You can still sign for it. That pays Kestrel Freight 70 XLM.",
    "100 XLM can go back to Alder Vale Medical, and to nobody else.",
  ])
    expect(html).toContain(words);
  // After the deadline nobody can sign for it, and the page does not offer it.
  const late = after({ trip: open, now: START + 1200 });
  expect(late).not.toContain("You can still sign for it");
  expect(late).toContain("100 XLM can go back to Alder Vale Medical, and to nobody else.");
});

test("a stop has refused a box until it signs for it", () => {
  const refused = filed("refused", 0, "a");
  const reports = [filed("damaged", 380, "x"), refused];
  expect(refusalOf(reports, { ...trip, deliveredAt: null })).toBe(refused);
  expect(refusalOf(reports, { ...trip, deliveredAt: START + 9 })).toBeUndefined();
  expect(refusalOf([...reports, filed("intact", 400, "b")], trip)).toBeUndefined();
  // Another company's words are not this stop's, and another waybill's report is not about this box.
  expect(refusalOf([{ ...refused, signer: trip.giver! }], trip)).toBeUndefined();
  expect(refusalOf([{ ...refused, waybillId: "cd".repeat(32) }], trip)).toBeUndefined();
});

test("a private order says that the full link, and no shipment link, shows a report", () => {
  expect(after({ privacy: "open" })).toContain(REPORT_READERS);
  expect(after({ privacy: "open" })).not.toContain("shipment link");
  expect(after()).toContain("So can anyone with the shipment link.");
  expect(view({ privacy: "open", entry })).toContain(COUNT_READERS);
  expect(view({ entry })).not.toContain(COUNT_READERS);
});

/** The report page of the company that trip 2 delivers to, with these reports on the shipment. */
function reportPage(reports: object[]) {
  const seat = { n: 6, name: "Bayline Depot", what: "Warehouse", signer: { address: stop } };
  const shipment = {
    ...SHIPMENT,
    privacy: "open" as const,
    reports,
    trips: SHIPMENT.trips.map((t) => (t.position === trip.position ? trip : t)),
  };
  const spies = [
    spyOn(company, "useTrip").mockImplementation((() => ({
      session: { seats: [], me: seat },
      data: { seat, shipment, trip },
      reload() {},
    })) as never),
    spyOn(types, "usePlay").mockImplementation((() => ({ ready: true, shipment })) as never),
    spyOn(navigation, "useRouter").mockImplementation((() => ({ push() {} })) as never),
    // The note's field shows without an answer, so that the line under it can be read.
    spyOn(lib, "needsNote").mockImplementation(() => true),
  ];
  try {
    return render(createElement(ReportScreen, { id: shipment.id, position: trip.position }));
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

test("the report page says who can read it before the report and after it", () => {
  // A clean count leaves the form on screen; a report that tells of a problem puts the saved page there.
  expect(reportPage([filed("intact", 400, "a")])).toContain(COUNT_READERS);
  expect(reportPage([filed("damaged", 380, "b")])).toContain(REPORT_READERS);
});
