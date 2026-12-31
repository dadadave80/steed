// What stands on the screen before a device asks for a passkey, because the device itself shows no amount.
import { expect, test } from "bun:test";
import type { Company, Shipment, Trip } from "@steed/sdk/shipment-wire";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { shortAddress } from "../../lib/ship/board";
import { beforePickup, signsHere } from "../../lib/ship/private/words";
import { SHIPMENT, START } from "../../lib/ship/sample";
import { ApprovalWindow, BackupWindow, TermLines } from "./windows";

const words = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .replace(/ ([.,?])/g, "$1");
const trip = {
  ...(SHIPMENT.trips[1] as Trip),
  terms: { ...(SHIPMENT.trips[1] as Trip).terms, pickupBy: START + 1500, deliverBy: START + 2100 },
};
const approval = (over: Partial<Parameters<typeof ApprovalWindow>[0]> = {}, locked: number[] = []) =>
  renderToStaticMarkup(
    createElement(ApprovalWindow, {
      approval: { trip, terms: { logger: "ab".repeat(32) }, waybill: "w", locked } as never,
      of: 3,
      shipper: (SHIPMENT as Shipment).shipper,
      how: "passkey",
      going: false,
      onAnswer: () => {},
      ...over,
    }),
  );

test("an approval names the trip, its carrier with the whole address, its amounts and its dates", () => {
  const text = words(approval());
  for (const line of [
    "Trip 2 of 3. Lock 115 XLM?",
    "Your device does not show the amount. It is here: 115 XLM for Kestrel Freight, and no other trip.",
    "15 XLM at pickup",
    "70 XLM at delivery",
    "30 XLM if proven sealed and cold",
    "Pick up by 15 January, 08:25 UTC",
    "Deliver by 15 January, 08:35 UTC",
    "Prove within 5 minutes of the delivery",
    "The contract is not audited.",
    "money that is not earned can only go back to you",
    "Approve 115 XLM",
    "Until the pickup you can take it back.",
  ])
    expect(text).toContain(line);
  const plain = approval().replace(/<[^>]+>/g, "");
  for (const company of [trip.carrier, trip.giver, trip.receiver, SHIPMENT.shipper])
    expect(plain).toContain(company?.address as string);
  // The amounts and the carrier are read before the button is reached.
  expect(text.indexOf("Kestrel Freight")).toBeLessThan(text.indexOf("Approve 115 XLM"));
});

test("beside an address made for the order stands whose it is, which the lock has checked by then", () => {
  const usual = `C${"A".repeat(55)}`;
  const giver = { ...(trip.giver as Company), usual };
  const made = { ...trip, giver };
  const line = beforePickup.ok("CAAA…AAAA", giver.name);
  const text = words(
    approval({ approval: { trip: made, terms: { logger: "ab" }, waybill: "w", locked: [] } as never }),
  );
  expect(text.split(line)).toHaveLength(2);
  expect(words(approval())).not.toContain("signed for this address");
  // The same lines on the plan stand there before anybody was asked, so they name no company.
  const plan = words(
    renderToStaticMarkup(createElement(TermLines, { trip: made, shipper: SHIPMENT.shipper })),
  );
  expect(plan).toContain(signsHere(shortAddress(giver.address)));
  expect(plan).not.toContain("CAAA…AAAA");
});

test("an approval says what is locked already, and what closing it does", () => {
  expect(words(approval({}, [1]))).toContain(
    "Trip 1 is locked. Closing this leaves it locked and signs nothing more.",
  );
  expect(words(approval({ of: 4 }, [1, 2]))).toContain(
    "Trips 1 and 2 are locked. Closing this leaves them locked and signs nothing more.",
  );
  // Once the person said yes, the window says what comes next and offers no second yes.
  const going = approval({ going: true });
  expect(words(going)).toContain("Use your passkey");
  expect(words(going)).not.toContain("Approve 115 XLM");
  expect(words(approval({ going: true, how: "wallet" }))).toContain("Look at your wallet");
});

test("the backup is asked for with what is at stake, and it can be skipped", () => {
  const text = words(
    renderToStaticMarkup(
      createElement(BackupWindow, {
        money: "235",
        onAdd: () => {},
        onSkip: () => {},
        onClose: () => {},
      }),
    ),
  );
  for (const line of [
    "If you lose this passkey, nobody can open the company again, not even Steed.",
    "You are about to lock 235 XLM.",
    "Your devices ask five times. It moves no money.",
    "Add a passkey on another device",
    "Lock without a backup",
    "Steed asks this once.",
  ])
    expect(text).toContain(line);
});
