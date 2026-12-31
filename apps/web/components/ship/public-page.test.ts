import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { PasskeyOwner } from "@steed/accounts";
import { deploymentFor } from "@steed/accounts/owner";
import type { BrowserPasskeys } from "@steed/accounts/sign";
import {
  encodeLink,
  orderHash,
  readToken,
  reportText,
  type ShipmentLink,
  shipmentId,
  tripNonce,
} from "@steed/sdk/shipment";
import type { Report, SharedShipment, Trip } from "@steed/sdk/shipment-wire";
import { waybillId } from "@steed/sdk/waybill";
import { WAYBILL_PIN, type Waybill, type WaybillState } from "@steed/sdk/waybill-types";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fakeSeats } from "../../lib/ship/fake";
import { passkeySigner } from "../../lib/ship/passkey";
import { beforePickup, FULL } from "../../lib/ship/private/words";
import { EXAMPLE_LINK } from "../../lib/ship/release";
import { EXAMPLE, ORDER_FILE, SEATS, SHIPMENT, START, TRIPS } from "../../lib/ship/sample";
import { ShipFault } from "../../lib/ship/types";
import { NOT_INSIDE, SIMULATED } from "../../lib/ship/words";
import type { Reader } from "./paper";
import { PRIVATE_TEXT } from "./private-samples";
import {
  checkedAs,
  checkReport,
  copyFor,
  fetchShared,
  openLink,
  type PublicView,
  readCopy,
  readShipment,
  ShipmentPaper,
  shipmentPaper,
  tieStops,
  vouch,
  whyAbsent,
} from "./public-page";
import { encodeReceiptLink } from "./receipt-link";

// The sample shipment on a ledger in memory. The ids are worked out for real, so the check is the real one.
const seats = fakeSeats();
const seat = (key: string) => {
  const found = seats[SEATS.findIndex((s) => s.key === key)];
  if (!found) throw Error(`No seat ${key}`);
  return found;
};
const address = (key: string) => seat(key).signer.address;
const key = "4b".repeat(32);
const bytes = (words: string) => new TextEncoder().encode(words);
const parts = {
  key,
  sponsor: address("shipper"),
  origin: address("factory"),
  destination: address("clinic"),
  orderHash: orderHash(bytes(ORDER_FILE)),
};
const sid = shipmentId(parts);
const after = START + 2600;

type Change = Partial<Waybill> & { attempt?: number; swap?: Partial<Waybill["terms"]> };
/** Trip 1, 2 or 3 as the sample ended, with changes. */
function trip(position: 1 | 2 | 3, { attempt = 0, swap, ...change }: Change = {}): Waybill {
  const plan = TRIPS[position - 1]!;
  const end = EXAMPLE.trips[position - 1]!;
  const terms = {
    nonce: tripNonce(key, sid, position, attempt),
    sponsor: address("shipper"),
    carrier: address(plan.carrier),
    giver: address(plan.giver),
    receiver: address(plan.receiver),
    logger: plan.logger,
    pickup_fee: BigInt(plan.pickupFee),
    delivery_fee: BigInt(plan.deliveryFee),
    bonus: BigInt(plan.bonus),
    pickup_by: BigInt(START + plan.pickupBy),
    deliver_by: BigInt(START + plan.deliverBy),
    prove_secs: plan.proveSecs,
    ...swap,
  };
  return {
    id: waybillId(terms),
    terms,
    state: end.end === "cold" ? "Cold" : "Warm",
    picked_at: end.pickedAt,
    delivered_at: end.deliveredAt,
    closed_at: end.closedAt,
    root: "ab".repeat(32),
    ...change,
  };
}
const started = (position: 1 | 2 | 3) =>
  trip(position, { state: "Moving" as WaybillState, delivered_at: 0, closed_at: 0, root: null });
const all = [trip(1), trip(2), trip(3)];

/** Stellar with these waybills. listed: what a search of the shipper's events finds, null when it does not finish. */
const stellar = (rows: Waybill[], at = after, listed: Waybill[] | null = rows): Reader => ({
  time: async () => ({ kind: "ok", value: { ledger: 7050520, at } }),
  read: async (ids) => ({ kind: "ok", value: ids.map((id) => rows.find((w) => w.id === id) ?? null) }),
  opened: async () => ({
    kind: "ok",
    value: { ids: (listed ?? []).map((w) => w.id), complete: listed !== null },
  }),
});
const silent = async () => ({ kind: "silent", why: "down" }) as const;
const link = (rows: Waybill[]): ShipmentLink => ({
  ...parts,
  contract: WAYBILL_PIN.contract,
  waybillIds: rows.map((w) => w.id),
});
const fragment = (rows: Waybill[]) => `#${encodeLink(link(rows))}`;

async function report(
  position: number,
  change: Partial<Parameters<typeof reportText>[0]> = {},
  note?: string,
) {
  const sample = EXAMPLE.reports[position - 1]!;
  const words = note ?? sample.note;
  const text = reportText({
    waybill: all[position - 1]!.id,
    stop: address(sample.stop),
    role: "receiver",
    expected: sample.expected,
    counted: sample.counted,
    condition: sample.condition as "intact",
    note: words ? orderHash(bytes(words)) : "0".repeat(64),
    time: sample.time,
    ...change,
  });
  const signature = await seat(sample.stop).signer.message(text);
  return {
    id: orderHash(bytes(text)),
    waybillId: null,
    signer: null,
    text,
    signature,
    note: words,
    createdAt: 0,
  } as unknown as Report;
}
const reports = await Promise.all([1, 2, 3].map((n) => report(n)));
const copy = (change: Partial<SharedShipment> = {}): SharedShipment => ({
  ...SHIPMENT,
  shipmentId: sid,
  trips: SHIPMENT.trips.map((t, n): Trip => ({ ...t, waybillId: all[n]!.id })),
  // Not in the order of the trips, as a server may send them.
  reports: [reports[2]!, reports[0]!, reports[1]!],
  orderFile: ORDER_FILE,
  ...change,
});

async function view(
  rows: Waybill[],
  {
    listed = rows,
    sent = copy(),
    chain = stellar([...rows]),
  }: {
    listed?: Waybill[];
    sent?: PublicView["sent"];
    chain?: Reader;
  } = {},
): Promise<PublicView> {
  const opened = openLink(sid, fragment(listed));
  if ("fault" in opened) throw Error(opened.fault);
  return { shipmentId: sid, link: opened, found: await readShipment(sid, opened, chain), sent };
}
const page = (shown: PublicView) =>
  renderToStaticMarkup(createElement(ShipmentPaper, { view: shown }))
    .replaceAll("<!-- -->", "")
    .replaceAll(/<\/(b|span|a)>|<(b|span|a)( [^>]*)?>/g, "")
    .replaceAll(/<[^>]+>/g, "\n")
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll(/\s*\n\s*/g, "\n");
const claim = (html: string, name: string) => html.split(`\n${name}\n`)[1]?.split("\n").slice(0, 2);
const six = [
  "Is every trip on Stellar?",
  "Are they one shipment?",
  "Did the box change hands with no gap?",
  "Did it reach the last stop the shipper named?",
  "Does the money add up?",
  "Is each trip's result the contract's own?",
];

const asked: { url: string; init: RequestInit | undefined }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    asked.push({ url: input instanceof Request ? input.url : String(input), init });
    return Response.json(copy());
  },
  { preconnect: realFetch.preconnect },
);
afterAll(() => {
  globalThis.fetch = realFetch;
});

test("the sample answers its ten questions in the plan's words", async () => {
  const html = page(await view(all));
  expect(html).toContain(`\n${EXAMPLE.headline}\n`);
  expect(html).toContain(`\n${EXAMPLE.shipmentLine}\n`);
  expect(claim(html, six[0]!)).toEqual([
    "Holds",
    "The contract holds 3 waybills. Each id fits its own terms.",
  ]);
  expect(claim(html, six[1]!)).toEqual([
    "Holds",
    "All three were opened by one shipper for this order, as trips 1, 2 and 3.",
  ]);
  expect(claim(html, six[2]!)).toEqual([
    "Holds",
    "Each handoff was signed by the company that held the box, in order.",
  ]);
  expect(claim(html, six[3]!)).toEqual([
    "Holds",
    "The last signature is Harbor Street Clinic's. The name is Steed's word. The address is in the shipment id.",
  ]);
  expect(claim(html, six[4]!)).toEqual([
    "Holds",
    "205 to three carriers + 30 back to the shipper = 235 XLM. The contract holds nothing more for these waybills.",
  ]);
  expect(claim(html, six[5]!)).toEqual([
    "Holds",
    "Trip 1: Proven sealed and cold. Trip 2: Proven opened or out of range. Trip 3: Proven sealed and cold.",
  ]);
  expect(claim(html, "Is this the order they were opened for?")).toEqual([
    "Holds",
    "The order text has the fingerprint in this link.",
  ]);
  expect(claim(html, "Did the stops sign these reports?")).toEqual([
    "Holds",
    "3 reports. Each was signed by the stop it names, about the trip it names. A report is one company's statement.",
  ]);
  expect(claim(html, "Is anything hidden?")).toEqual([
    "Holds",
    "No other waybill of this shipper belongs to this shipment. Searched the last 7 days.",
  ]);
  expect(claim(html, "Did the loggers tell the truth?")).toEqual([
    "Cannot be checked",
    "A proof covers the record, not the box. And no record covers a box while it sits at a stop.",
  ]);
  expect(html).toContain("At Pier 9 Cold Store for 7 min 45 s. No seal and no record covers this time.");
  // Reports follow the trips, whatever order they came in.
  const counts = [...html.matchAll(/counted (\d+ of \d+, [a-z ]+)\./g)].map((m) => m[1]);
  expect(counts).toEqual(["400 of 400, intact", "380 of 400, opened", "380 of 400, some missing"]);
  expect(html).toContain('"The seal was broken. 20 vials cracked."');
  expect(html).toContain("Signed by Bayline Depot");
  // The page only says "opened" of a box beside the other half of the answer.
  expect(html).not.toMatch(/ledger (shows|says|proves)/i);
  for (const word of ["trustless", "guaranteed", "audited.", "tamper"])
    expect(html.replace("not audited", "").toLowerCase()).not.toContain(word);
});

test("a_link_without_its_key_says_what_is_missing", () => {
  const whole = fragment(all);
  const say = (id: string, hash: string) => {
    const opened = openLink(id, hash);
    expect("fault" in opened).toBe(true);
    return page({ shipmentId: id, link: opened, found: null, sent: "waiting" });
  };
  for (const none of ["", "#"])
    expect(say(sid, none)).toContain(
      "\nThis link is not complete.\nThe part after the # is missing. Ask the sender for the whole link.",
    );
  expect(say(sid, whole.slice(0, -9))).toContain("This link is not complete.");
  expect(say("00".repeat(32), whole)).toContain(
    "\nThis link does not fit its own address.\nDo not rely on it.",
  );
  const other = encodeLink({
    ...link(all),
    contract: "CAVCUKRKFIVCUKRKFIVCUKRKFIVCUKRKFIVCUKRKFIVCUKRKFIVCVLQ3",
  });
  const html = say(sid, `#${other}`);
  expect(html).toContain("\nThis link points at a different contract.\nNothing was checked.");
  expect(html).not.toContain("Is every trip on Stellar?");
});

test("it_checks_with_steed_switched_off", async () => {
  for (const sent of ["down", "waiting", "none"] as const) {
    const html = page(await view(all, { sent }));
    for (const question of six)
      expect([question, claim(html, question)?.[0]]).toEqual([question, "Holds"]);
    expect(html).toContain("This shipment arrived. Trip 2 was proven opened or out of range.");
    expect(html).toContain("Company GCAT…I55U");
    expect(html).not.toContain("Brine Line");
    if (sent !== "down") continue;
    expect(html).toContain(
      "Steed is not answering. The trips, the money and the proofs below still check.",
    );
    for (const question of [
      "Is this the order they were opened for?",
      "Did the stops sign these reports?",
    ])
      expect(claim(html, question)?.[0]).toBe("Cannot check now");
  }
  // An answer that is not a shipment is no answer.
  const broken = await view(all, { sent: { stops: null } as unknown as SharedShipment });
  expect(claim(page(broken), six[0]!)?.[0]).toBe("Holds");
  expect(page(broken)).toContain("Steed is not answering.");
  const odd = copy({ shipper: { address: parts.sponsor, name: { a: 1 } as unknown as string } });
  expect(claim(page(await view(all, { sent: odd })), six[0]!)?.[0]).toBe("Holds");
});

test("a link without its last trip never says arrived", async () => {
  const short = all.slice(0, 2);
  // The search is not finished, so nothing says that a third trip exists.
  const html = page(await view(all, { listed: short, chain: stellar(all, after, null) }));
  expect(html).toContain("\nThe box is at Bayline Depot since 08:28.\n");
  expect(html).not.toMatch(/arrived/i);
  expect(claim(html, six[3]!)?.[0]).toBe("Cannot check now");
  expect(claim(html, "Is anything hidden?")).toEqual([
    "Cannot check now",
    "The search did not finish. Try again in a moment.",
  ]);
  // The clinic did sign its report. The page has only not read that trip.
  expect(claim(html, "Did the stops sign these reports?")).toEqual([
    "Cannot check now",
    "2 reports. Each was signed by the stop it names, about the trip it names. A report is one company's statement. One report is about a trip this page has not read. It is not shown.",
  ]);
  // A false signature stays false, whichever trip it names.
  const forged = { ...reports[2]!, signature: reports[0]!.signature };
  const lie = page(
    await view(all, {
      listed: short,
      chain: stellar(all, after, null),
      sent: copy({ reports: [reports[0]!, forged] }),
    }),
  );
  expect(claim(lie, "Did the stops sign these reports?")).toEqual([
    "Does not hold",
    "One report does not check. It is not shown.",
  ]);
  // Eight days on, the public servers have forgotten the events.
  const old = page(await view(all, { chain: stellar(all, START + 8 * 86_400, null) }));
  expect(claim(old, "Is anything hidden?")).toEqual([
    "Cannot check now",
    "Public servers keep about seven days of events. After that this page cannot prove that nothing is hidden.",
  ]);
  // A search that finishes finds the trip that the link left out, and the page says so.
  const found = page(await view(all, { listed: short }));
  expect(claim(found, "Is anything hidden?")).toEqual([
    "Does not hold",
    expect.stringContaining("This link does not list a waybill of trip 3. The search found it"),
  ]);
});

test("changed order text is not shown", async () => {
  const orderFile = ORDER_FILE.replace("400", "390").replace('"204"', '"777"');
  const html = page(await view(all, { sent: copy({ orderFile, number: "777" }) }));
  expect(claim(html, "Is this the order they were opened for?")).toEqual([
    "Does not hold",
    "The order Steed sent is not the one these waybills were opened for. It is not shown.",
  ]);
  expect(html).not.toMatch(/777|390|Vaccine/);
  for (const question of six) expect(claim(html, question)?.[0]).toBe("Holds");
});

test("it_sends_no_cookie", async () => {
  asked.length = 0;
  await fetchShared(sid, readToken(key));
  expect(asked).toEqual([
    {
      url: `/api/v1/public/shipments/${sid}`,
      init: {
        headers: { "Steed-Read": readToken(key) },
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      },
    },
  ]);
  // The key opens everything. It never leaves the browser, and neither does the fragment that holds it.
  expect(JSON.stringify(asked)).not.toContain(key);
  expect(JSON.stringify(asked)).not.toContain("s1.");
  asked.length = 0;
  page(await view(all));
  expect(asked).toEqual([]);
  // Nothing on either page writes the address or an error to a log.
  for (const file of [
    "public-page.tsx",
    "receipt.tsx",
    "receipt-link.ts",
    "paper.tsx",
    "shipment-place.ts",
  ])
    expect(readFileSync(`${import.meta.dir}/${file}`, "utf8")).not.toMatch(
      /console\.|sendBeacon|localStorage/,
    );
});

test("the three sample reports check, and an edited copy does not", async () => {
  // The protocol's own signed reports, about waybills with the vectors' ids.
  const vectors = (await Bun.file(
    `${import.meta.dir}/../../../../packages/sdk/test/fixtures/shipment-vectors.json`,
  ).json()) as { trips: { waybill_id: string; terms: Waybill["terms"] }[] };
  const tries = vectors.trips.map((t, n) => ({
    index: n + 1,
    attempt: 0,
    waybill: { ...all[n]!, id: t.waybill_id, terms: t.terms },
  }));
  for (const [n, sample] of EXAMPLE.reports.entries()) {
    expect(checkReport(sample, tries)).toMatchObject({ index: n + 1, note: sample.note });
    const edited = sample.text.replace(`Counted ${sample.counted}`, "Counted 399");
    expect(edited).not.toBe(sample.text);
    expect(checkReport({ ...sample, text: edited }, tries)).toBe("refused");
    expect(checkReport({ ...sample, note: `${sample.note} Nothing is wrong.` }, tries)).toBe("refused");
    expect(checkReport({ ...sample, signature: "x" }, tries)).toBe("refused");
  }
  // A good signature about a trip that this page has not read.
  const depot = EXAMPLE.reports[1]!;
  expect(
    checkReport(
      depot,
      tries.filter((t) => t.index !== 2),
    ),
  ).toBe("unplaced");
  // Signed by a real company about a trip it had no part in.
  const outside = tries.map((t) =>
    t.index === 2 ? { ...t, waybill: { ...t.waybill, terms: all[0]!.terms } } : t,
  );
  expect(checkReport(depot, outside)).toBe("refused");
  const forged = { ...reports[1]!, text: reports[1]!.text.replace("Counted 380", "Counted 400") };
  const html = page(await view(all, { sent: copy({ reports: [reports[0]!, forged] }) }));
  expect(claim(html, "Did the stops sign these reports?")).toEqual([
    "Does not hold",
    "One report does not check. It is not shown.",
  ]);
  expect(html).not.toContain("Signed by Bayline Depot");
  expect(html).toContain("Signed by Pier 9 Cold Store");
});

test("every arrived shipment with a trip not passed says to check the goods", async () => {
  const cold = page(
    await view([trip(1), trip(2, { state: "Cold" }), trip(3)], { sent: copy({ reports: [] }) }),
  );
  expect(cold).toContain("\nOrder 204 arrived. Every trip is proven sealed and cold.\n");
  expect(cold).not.toContain("Check the goods");
  const lapsed = trip(2, { state: "Refunded", root: null, closed_at: START + 2000 });
  const none = page(await view([trip(1), lapsed, trip(3)]));
  expect(none).toContain(`\nOrder 204 arrived.\n`);
  expect(none).toContain(EXAMPLE.shipmentLine);
  // The last box is at the clinic, but its proof has not come yet.
  const open = trip(3, { state: "Delivered", closed_at: 0, root: null });
  const early = page(await view([trip(1), trip(2, { state: "Cold" }), open]));
  expect(early).toContain(EXAMPLE.shipmentLine);
  expect(early).not.toContain("Every trip is proven");
  // The other two are cold, and trip 2 is not in the link.
  const gap = page(await view([trip(1), trip(3)]));
  expect(gap).toContain("This shipment does not check. Do not rely on it.");
  expect(gap).not.toContain("Every trip is proven");
});

test("a moving shipment says who has the box", async () => {
  const rows = [trip(1), trip(2), started(3)];
  const html = page(await view(rows, { chain: stellar(rows, START + 2100) }));
  expect(html).toContain("\nThe box is on trip 3 of 3, with Swift Wing Air since 08:33.\n");
  expect(html).toContain("Trip 3: Not over yet.");
  expect(html).not.toMatch(/arrived/i);
  expect(claim(html, six[4]!)?.[1]).toBe(
    "170 to three carriers + 30 back to the shipper + 35 still locked = 235 XLM.",
  );
  const late = page(await view(rows, { chain: stellar(rows, START + 3000) }));
  expect(late).toContain("The box is with Swift Wing Air since 08:33. It was never signed for.");
});

test("while Stellar is silent nothing holds and no amount is shown", async () => {
  const down = { time: silent, read: silent, opened: silent };
  expect((await view(all, { chain: down })).found).toBeNull();
  const waiting = page({ ...(await view(all)), found: null });
  expect(waiting).toContain(
    "\nReading Order 204 from Stellar.\nCopy link\nThe amounts stay blank until the contract answers.",
  );
  expect(waiting).not.toMatch(/\d XLM|Holds|Does not hold/);
  expect(waiting.match(/\nNot read yet/g)?.length).toBeGreaterThanOrEqual(3);
  const unread = await view(all);
  const rows = Object.fromEntries(
    Object.keys(unread.found!.check.rows).map((name) => [name, "cannot-check"]),
  ) as NonNullable<PublicView["found"]>["check"]["rows"];
  const html = page({
    ...unread,
    found: {
      now: 0,
      check: { state: "unread", rows, tries: [], box: null, faults: [], notes: [], dropped: [] },
    },
  });
  expect(html).toContain("\nStellar is not answering. Nothing here is confirmed.\n");
  expect(html).toContain("That does not make this shipment false.");
  expect(html).not.toMatch(/\d XLM|\nHolds|Does not hold/);
  expect(html.match(/Cannot check now/g)?.length).toBe(9);
});

const unread = ["Cannot check now", "This needs the waybills from Stellar first."];
test("when no waybill could be read, no row accuses the link", async () => {
  const gone = page(await view(all, { chain: stellar([]) }));
  expect(gone).toContain("Nothing here is confirmed.");
  expect(claim(gone, six[0]!)?.[1]).toMatch(/^Three waybills in this link are not on Stellar now\./);
  const failed = async () => ({ kind: "failed", why: "other" }) as const;
  const other = page(await view(all, { chain: { ...stellar(all), read: failed } }));
  expect(other).toContain("This page cannot read the contract now. Nothing here is confirmed.");
  expect(claim(other, six[0]!)).toEqual([
    "Cannot check now",
    "Stellar answered, but its contract is not the one this page knows. No waybill was read.",
  ]);
  expect(other).not.toMatch(/Do not rely|did not answer|not answering|Does not hold/);
  for (const html of [gone, other]) {
    for (const question of [...six.slice(1), "Is anything hidden?"])
      expect([question, claim(html, question)]).toEqual([question, unread]);
    expect(html).not.toMatch(/belongs to this shipment|Nobody has picked up/);
  }
  // One was read and is a stranger's, so the link is at fault.
  const strange = trip(3, { swap: { nonce: "11".repeat(32) } });
  const mixed = page(await view([trip(1), strange], { chain: stellar([strange]) }));
  expect(claim(mixed, six[1]!)).toEqual([
    "Does not hold",
    "None of these waybills belongs to this shipment.",
  ]);
});

test("the page says what it does not check, and whose names these are", async () => {
  const proofs =
    "For each proven trip the contract accepted a proof. This page does not check a proof again. A trip's receipt does, when its link carries one.";
  const html = page(await view(all));
  expect(html).toContain(proofs);
  for (const words of [SIMULATED, NOT_INSIDE]) expect(html).toContain(words);
  // The header can name the reader's own company, so the page does not say that nobody is signed in.
  expect(html).not.toContain("signed in");
  expect(html).toContain(
    "Everybody with this link sees the same page. Names and places are Steed's copy.",
  );
  const down = page(await view(all, { sent: "down" }));
  expect(down).toContain(proofs);
  expect(down).not.toContain("Names and places are Steed's copy.");
  expect(page(await view([started(1)]))).not.toContain("accepted a proof");
});

const END =
  "\nTest money. Simulated trips, seals and loggers. The contract is not audited. Its proving key came from a test setup with one contributor.\n";

test("our own sample says that it is ours, with simulated loggers", async () => {
  const ours =
    "This is Steed's own sample shipment. One script of ours held every company's key. The money is test money, and the trips, seals and loggers are simulated.";
  const [path = "", fragment = ""] = (EXAMPLE_LINK ?? "").split("#");
  const id = path.replace("/shipment/", "");
  const link = openLink(id, fragment);
  expect(link).not.toHaveProperty("fault");
  for (const sent of ["waiting", "down", "none"] as const) {
    const html = page({ shipmentId: id, link, found: null, sent });
    expect(html).toContain(`\n${ours}\n`);
    expect(html).toContain(END);
  }
  // Any other shipment is not called ours.
  const other = page(await view(all, { sent: "down" }));
  expect(other).not.toContain("Steed's own sample");
  // Real companies ship here too, so the page never says that one person played them all.
  expect(other).toContain(END);
  expect(other).not.toMatch(/one (person|script)/);
  // Our id with a link that does not open it is not our sample.
  for (const broken of ["", fragment.slice(0, -4), fragment.replace("s1.", "s2.")])
    expect(
      page({ shipmentId: id, link: openLink(id, broken), found: null, sent: "waiting" }),
    ).not.toContain("Steed's own sample");
});

test("a gap, and two waybills for one trip", async () => {
  const other = trip(2, { swap: { giver: address("factory") } });
  const gap = page(await view([trip(1), other, trip(3)]));
  expect(gap).toContain("This shipment does not check. Do not rely on it.");
  expect(claim(gap, six[2]!)).toEqual([
    "Does not hold",
    expect.stringMatching(/^The box was with Pier 9 Cold Store\. Trip 2 was handed over by /),
  ]);
  const twin = trip(2, { swap: { carrier: address("carrier2b") } });
  const both = page(await view([trip(1), trip(2), twin, trip(3)]));
  expect(both).toContain("Two waybills claim to be trip 2, first try, and a box was picked up on both.");
  expect(both).toContain("Do not rely on it.");
  // Trip 2 is missing from the link and the search did not finish.
  const hole = page(await view([trip(1), trip(3)], { chain: stellar([trip(1), trip(3)], after, null) }));
  expect(claim(hole, six[1]!)).toEqual(["Does not hold", "Trip 2 is not shown."]);
  expect(hole).not.toMatch(/, try \d|G[A-Z2-7]{55}|\d{10}/);
  const idle = trip(2, {
    swap: { carrier: address("carrier2b") },
    state: "Refunded",
    picked_at: 0,
    delivered_at: 0,
    closed_at: START + 500,
    root: null,
  });
  const one = page(await view([trip(1), idle, trip(2), trip(3)]));
  expect(one).toContain("Trip 2 was opened twice. The box moved on one of them.");
  expect(one).toContain(EXAMPLE.headline);
});

test("a replaced trip, a stranger's waybill and a link with nothing in it", async () => {
  const first = trip(2, {
    state: "Refunded",
    picked_at: 0,
    delivered_at: 0,
    closed_at: START + 700,
    root: null,
  });
  const second = trip(2, { attempt: 1 });
  const html = page(await view([trip(1), first, second, trip(3)]));
  expect(html).toContain("Trip 2, first try: Withdrawn. The box never moved on it.");
  const strange = trip(3, { swap: { nonce: "11".repeat(32) } });
  const extra = page(await view([...all, strange]));
  expect(extra).toContain("One waybill in this link is not part of this shipment. It is left out.");
  expect(extra).toContain(EXAMPLE.headline);
  const gone = page(await view(all, { chain: stellar([]) }));
  expect(gone).toContain("Stellar does not have these waybills now. This page cannot read them.");
  expect(gone).not.toMatch(/\d XLM/);
  const part = page(await view(all, { chain: stellar(all.slice(0, 2)) }));
  expect(claim(part, six[0]!)).toEqual([
    "Does not hold",
    "One waybill in this link is not on Stellar now. It was never opened, or its storage has run out.",
  ]);
  expect(part).not.toMatch(/arrived/i);
  expect(page(await view([strange]))).toContain("None of these waybills belongs to this shipment.");
});

test("reports that disagree are both shown, and the page does not choose", async () => {
  const again = await report(2, { counted: 400, condition: "intact" }, "");
  const two = page(await view(all, { sent: copy({ reports: [...reports, again] }) }));
  expect(two).toContain("Bayline Depot signed two reports about trip 2. They say different things.");
  const sealed = page(await view([trip(1), trip(2, { state: "Cold" }), trip(3)]));
  expect(sealed).toContain(
    "The proof and Bayline Depot do not agree about trip 2. One of the two is wrong.",
  );
});

// Loaded when the test runs: the hosted build checks this file's types without that folder.
type Device = BrowserPasskeys & { chosen: string; keys: Map<string, { x: Uint8Array; y: Uint8Array }> };
const { SyntheticAuthenticator } = (await import(
  `${import.meta.dir}/../../../../packages/auth-service/test/authenticator`
)) as { SyntheticAuthenticator: new () => Device };
/** A company with a passkey: the key pair is real, and no account was made on Stellar. */
async function passkeyCompany(at?: string) {
  const device = new SyntheticAuthenticator();
  await device.register({ challenge: "AAAA" } as Parameters<Device["register"]>[0]);
  const { x, y } = device.keys.get(device.chosen)!;
  const publicKey = Buffer.concat([Buffer.of(4), x, y]).toString("base64url");
  const passkey = { credentialId: device.chosen, publicKey, ruleId: 0 };
  const company = at ?? deploymentFor(passkey).address;
  const signer = passkeySigner(company, passkey, {
    origin: () => "http://localhost:4310",
    passkeys: device,
    balanceOf: async () => null,
    askFaucet: async () => {},
    wait: async () => {},
  });
  return { address: company, passkey, signer };
}

test("a report signed with a passkey is shown only when Stellar says whose passkey it is", async () => {
  const depot = await passkeyCompany();
  const [one, two] = [
    trip(2, { swap: { receiver: depot.address } }),
    trip(3, { swap: { giver: depot.address } }),
  ];
  const rows = [trip(1), one, two];
  const written = async (
    counted: number,
    by = depot.signer,
    role: "receiver" | "giver" = "receiver",
  ) => {
    const text = reportText({
      waybill: role === "receiver" ? one.id : two.id,
      stop: depot.address,
      role,
      expected: 400,
      counted,
      condition: "opened",
      note: "0".repeat(64),
      time: START + 1500,
    });
    return { ...reports[0]!, text, signature: await by.message(text), note: "" } as Report;
  };
  const sent = (...mine: Report[]) =>
    copy({
      reports: mine,
      stops: SHIPMENT.stops.map((s) =>
        s.company?.address === address("depot")
          ? { ...s, company: { address: depot.address, name: "Bayline Depot" } }
          : s,
      ),
    });
  const good = await written(380);
  const asked: PasskeyOwner[] = [];
  const says = (answer: "yes" | "no" | "silent") => async (owner: PasskeyOwner) => {
    asked.push(owner);
    return answer;
  };
  const shown = async (what: SharedShipment, vouched?: PublicView["vouched"]) =>
    page({ ...(await view(rows, { sent: what })), vouched });
  const about = (html: string) => claim(html, "Did the stops sign these reports?");
  const theirs = "Signed by Bayline Depot with a passkey";

  const early = await shown(sent(good));
  expect(about(early)?.join(" ")).toContain("Waiting for Stellar.");
  expect(early).not.toMatch(/counted 380|report does not check/);

  const yes = await vouch(sent(good), undefined, says("yes"));
  const html = await shown(sent(good), yes);
  expect(asked).toEqual([{ ...depot.passkey, address: depot.address }]);
  expect(about(html)?.[0]).toBe("Holds");
  expect(html).toContain("counted 380 of 400");
  expect(html).toContain(theirs);
  expect(html.split("A passkey signed this. It owns the company's account today.")).toHaveLength(2);
  // A page with ordinary companies says nothing of passkeys.
  expect(page(await view(all))).not.toMatch(/passkey/i);

  const no = await shown(sent(good), await vouch(sent(good), undefined, says("no")));
  expect(about(no)).toEqual([
    "Does not hold",
    "One report was signed with a passkey that does not own this company now. It is not shown.",
  ]);
  expect(no).not.toContain(theirs);

  const silence = await vouch(sent(good), undefined, says("silent"));
  const quiet = await shown(sent(good), silence);
  expect(about(quiet)).toEqual([
    "Cannot check now",
    "Stellar did not answer, so this report could not be checked yet.",
  ]);
  expect(quiet).not.toContain(theirs);

  // Silence is asked about again. An answer is kept, and one passkey is asked about once for all its reports.
  asked.length = 0;
  const later = await vouch(sent(good), silence, says("yes"));
  expect(asked).toHaveLength(1);
  await vouch(sent(good), later, says("no"));
  expect(asked).toHaveLength(1);
  const both = sent(good, await written(379, depot.signer, "giver"));
  await vouch(both, undefined, says("yes"));
  expect(asked).toHaveLength(2);
  const failing = await vouch(sent(good), undefined, () => Promise.reject(Error("no code")));
  expect([...failing.values()]).toEqual(["silent"]);

  // One figure changed, and the same words signed by another passkey than the one that answers.
  asked.length = 0;
  const edited = { ...good, text: good.text.replace("Counted 380", "Counted 400") };
  const forged = await shown(sent(edited), await vouch(sent(edited), undefined, says("yes")));
  expect(about(forged)).toEqual(["Does not hold", "One report does not check. It is not shown."]);
  expect(asked).toEqual([]);
  const stranger = await passkeyCompany(depot.address);
  await vouch(sent(await written(380, stranger.signer)), undefined, says("no"));
  expect(asked).toEqual([{ ...stranger.passkey, address: depot.address }]);

  // Good words about a trip this company had no part in.
  const outside = { ...link(rows), waybillIds: [] };
  const tries = [{ index: 2, attempt: 0, waybill: { ...one, terms: all[0]!.terms } }];
  expect(readCopy(sent(good), outside, tries, yes)).toMatchObject({ refused: 1, reports: [] });
  expect(readCopy(sent(good), outside, [], yes)).toMatchObject({ unplaced: 1, reports: [] });
});

test("a company with a smart account is called by its name in every fault", async () => {
  const depot = await passkeyCompany();
  const other = await passkeyCompany();
  const rows = [
    trip(1),
    trip(2, { swap: { receiver: depot.address } }),
    trip(3, { swap: { giver: other.address } }),
  ];
  const html = page(await view(rows));
  expect(html).toContain(
    `The box was with Company ${depot.address.slice(0, 4)}…${depot.address.slice(-4)}. Trip 3 was handed over by another company.`,
  );
  expect(html).not.toMatch(/\bC[A-Z2-7]{55}\b/);
});

test("one address in two places is a note, not a fault", async () => {
  const self = trip(1, { swap: { receiver: address("shipper") } });
  const next = trip(2, { swap: { giver: address("shipper") } });
  const html = page(await view([self, next, trip(3)]));
  expect(html).toContain("The shipper is also a stop here, and signs for the box itself.");
  expect(html).toContain(EXAMPLE.headline);
});

test("a company at two stops has the place of each of them", async () => {
  const one = SHIPMENT.stops[0]!.company;
  const swap = { giver: one!.address, receiver: one!.address };
  const alone = trip(1, { swap });
  const stops = SHIPMENT.stops.slice(0, 2).map((stop) => ({ ...stop, company: one }));
  const trips = copy()
    .trips.slice(0, 1)
    .map((t) => ({ ...t, waybillId: alone.id }));
  const html = page(await view([alone], { sent: copy({ stops, trips, reports: [] }) }));
  const [from, to] = stops as [(typeof stops)[0], (typeof stops)[0]];
  expect(from.place).not.toBe(to.place);
  expect(html.split(`\n${one!.name} ${from.place}\n`)).toHaveLength(2);
  expect(html.split(`\n${one!.name} ${to.place}\n`)).toHaveLength(2);
});

test("a stop keeps its name when somebody else hands the box over at a second try", async () => {
  // Trip 2 was picked up at Pier 9 and never signed for. Its carrier keeps the box, so the shipper hands over.
  const first = trip(2, { state: "Refunded", delivered_at: 0, closed_at: START + 1300, root: null });
  const again = trip(2, { attempt: 1, swap: { giver: address("shipper") } });
  const html = page(await view([trip(1), first, again, trip(3)]));
  const stop = SHIPMENT.stops[1]!;
  expect(html).toContain(`\n${stop.company!.name} ${stop.place}\n`);
});

test("the link's receipts carry no key", async () => {
  const html = renderToStaticMarkup(createElement(ShipmentPaper, { view: await view(all) }));
  for (const w of all) expect(html).toContain(`href="/waybill/${w.id}"`);
  expect(html).not.toContain(key);
  expect(shipmentPaper(await view(all)).order).toBe("Order 204");
});

test("the shipment page hands on the proof of a receipt when this browser holds it", async () => {
  const proof = { proof: "01".repeat(256), binding: "02".repeat(32), signature: "03".repeat(64) };
  const hashes = ["04".repeat(32)];
  const [mine, other] = [trip(1), trip(2)];
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  // No proof was accepted on trip 3, and this browser still holds the one it sent.
  const late = trip(3, { state: "Refunded", root: null });
  const text = JSON.stringify({
    receipts: { [mine.id]: { proof, hashes }, [late.id]: { proof, hashes } },
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: () => text },
  });
  try {
    const html = renderToStaticMarkup(
      createElement(ShipmentPaper, { view: await view([mine, other, late]) }),
    );
    expect(html).toContain(`href="/waybill/${late.id}#${encodeReceiptLink({ proof: null, hashes })}"`);
    expect(html).toContain(`href="/waybill/${mine.id}#${encodeReceiptLink({ proof, hashes })}"`);
    expect(html).toContain(`href="/waybill/${other.id}"`);
  } finally {
    if (before) Object.defineProperty(globalThis, "localStorage", before);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

// A private order's full link. The waybills are the same trips, opened for the order text that names the stops.
const privately = { ...parts, orderHash: orderHash(bytes(PRIVATE_TEXT)) };
const hidden = shipmentId(privately);
const waybills = all.map((w, n) => {
  const terms = { ...w.terms, nonce: tripNonce(key, hidden, n + 1, 0) };
  return { ...w, terms, id: waybillId(terms) };
});
const secretLink: ShipmentLink = { ...link(waybills), ...privately, private: true };
const usual = address("shipper");
/** What the server says of the stops is all lies, so whatever the page shows of them came from the order's text. */
const boxed = (change: Partial<SharedShipment> = {}, own = usual): SharedShipment =>
  copy({
    shipmentId: hidden,
    orderFile: PRIVATE_TEXT,
    // A carrier's name is its own word, and it stays. No stop is named anywhere but in the order's text.
    trips: SHIPMENT.trips.map(
      (t, n): Trip => ({
        ...t,
        waybillId: waybills[n]!.id,
        giver: t.giver && { address: t.giver.address, name: null },
        receiver: t.receiver && { address: t.receiver.address, name: null },
      }),
    ),
    reports: [],
    stops: SHIPMENT.stops.map((s) => ({
      ...s,
      name: `Lied ${s.position}`,
      place: "Lied place",
      company: s.company && {
        address: s.company.address,
        name: s.position === 1 ? "Pier 9 Limited" : null,
        ...(s.position === 1 && { usual: own }),
      },
    })),
    ...change,
  });
async function privateView(
  sent: SharedShipment,
  made?: PublicView["made"],
  rows: Waybill[] = waybills,
): Promise<PublicView> {
  const opened = openLink(
    hidden,
    `#${encodeLink({ ...secretLink, waybillIds: rows.map((w) => w.id) })}`,
  );
  if ("fault" in opened) throw Error(opened.fault);
  const found = await readShipment(hidden, opened, stellar(rows));
  return { shipmentId: hidden, link: opened, found, sent, made };
}
const at = (kind: "ok" | "bad" | "again" | "silent", sent = boxed()) =>
  new Map([[checkedAs(1, sent.stops[1]!.company!), kind]]);

test("a private order's full link takes the names and places of its stops from the shipper's text alone", async () => {
  const html = page(await privateView(boxed()));
  for (const stop of SHIPMENT.stops) {
    expect(html).toContain(stop.name);
    expect(html).toContain(stop.place);
  }
  expect(html).not.toContain("Lied");
  for (const said of [FULL.names, FULL.source, FULL.tag, FULL.wroteName]) expect(html).toContain(said);
  expect(html).not.toContain("Steed's copy");
  expect(html).not.toContain("The name is Steed's word.");
  // A text that is not the one the waybills were opened for gives no name, no place and no goods.
  const other = page(
    await privateView(boxed({ orderFile: PRIVATE_TEXT.replace("East dock", "West dock") })),
  );
  for (const word of ["West dock", "East dock", "Lied", "Vaccine", SHIPMENT.stops[0]!.name])
    expect(other).not.toContain(word);
  for (const said of [FULL.names, FULL.tag, FULL.wroteName]) expect(other).not.toContain(said);
  expect(other).toContain("The order Steed sent does not fit this link. It is not shown.");
});

test("an address made for the order is tied to a company only when its statement checks", async () => {
  const short = `${usual.slice(0, 4)}…${usual.slice(-4)}`;
  const good = page(await privateView(boxed(), at("ok")));
  expect(good).toContain(beforePickup.ok(short, "Pier 9 Limited"));
  expect(good.replaceAll("\n", "")).toContain(usual);
  expect(good).toContain("\nCopy\n");
  expect(good).toContain(FULL.shipperStop);
  for (const kind of ["bad", "again", "silent"] as const) {
    const html = page(await privateView(boxed(), at(kind)));
    expect(html).toContain(FULL[kind]);
    expect(html.replaceAll("\n", "")).not.toContain(usual);
    expect(html).not.toContain(FULL.shipperStop);
  }
  // Until it is checked the page says nothing of it.
  expect(page(await privateView(boxed())).replaceAll("\n", "")).not.toContain(usual);
  const held = boxed({}, address("carrier1"));
  const carrier = page(await privateView(held, at("ok", held)));
  expect(carrier).toContain(FULL.carrierStop);
});

test("reports that did not open are counted as ones that do not check", async () => {
  const html = page(await privateView(boxed({ badReports: [{ position: 2, count: 2, unread: 0 }] })));
  expect(claim(html, "Did the stops sign these reports?")).toEqual([
    "Does not hold",
    "2 reports do not check. They are not shown.",
  ]);
});

test("the key of a private link is not sent", async () => {
  asked.length = 0;
  await copyFor(hidden, secretLink).catch(() => {});
  const sent = JSON.stringify(asked);
  expect(sent).not.toContain(key);
  expect(sent).not.toContain(readToken(key));
  expect(asked.some(({ init }) => JSON.stringify(init?.headers ?? {}).includes("Steed-Read"))).toBe(
    false,
  );
});

/** The copy with one thing about the company at a stop changed, as a server may change it at a later read. */
function changed(
  stop: number,
  change: Partial<NonNullable<SharedShipment["stops"][number]["company"]>>,
) {
  const sent = boxed();
  sent.stops[stop]!.company = { ...sent.stops[stop]!.company!, ...change };
  return sent;
}
const statement = {
  round: 1,
  company: usual,
  name: "Pier 9 Limited",
  address: SHIPMENT.stops[1]!.company!.address,
  byCompany: "c2ln",
  byAddress: "c2ln",
};

test("a yes about a made address holds only for the very values that were checked", async () => {
  const first = changed(1, { statement });
  const asked: unknown[] = [];
  const made = new Map<string, "ok" | "bad" | "again" | "silent">();
  const ask = async (_: string, [place]: readonly { company: { usual?: string } }[]) => {
    asked.push(place!.company.usual);
    return { kind: "ok" as const };
  };
  await tieStops(first, "p1", made, () => {}, ask);
  // The same copy at the next read is not asked about again.
  await tieStops(first, "p1", made, () => {}, ask);
  expect(asked).toEqual([usual]);
  const short = (of: string) => `${of.slice(0, 4)}…${of.slice(-4)}`;
  expect(page(await privateView(first, made))).toContain(
    beforePickup.ok(short(usual), "Pier 9 Limited"),
  );
  const stranger = address("carrier3");
  for (const [sent, words] of [
    [changed(1, { statement, usual: stranger }), beforePickup.ok(short(stranger), "Pier 9 Limited")],
    [changed(1, { statement, name: "Harbor Master" }), beforePickup.ok(short(usual), "Harbor Master")],
    [
      changed(1, { statement: { ...statement, byAddress: "b3RoZXI=" } }),
      beforePickup.ok(short(usual), "Pier 9 Limited"),
    ],
  ] as const) {
    // Until these values are checked, the page says nothing of them, neither the old yes nor a new one.
    const before = page(await privateView(sent, made));
    expect(before).not.toContain(words);
    expect(before.replaceAll("\n", "")).not.toContain(usual);
    expect(before.replaceAll("\n", "")).not.toContain(stranger);
    const times = asked.length;
    await tieStops(sent, "p1", made, () => {}, ask);
    expect(asked.length).toBe(times + 1);
  }
});

const names = SHIPMENT.stops.map((s) => s.name);

test("two stops swapped in Steed's copy get no name, and the page says that the address is not tied", async () => {
  const sent = boxed();
  const [one, two] = [sent.stops[1]!.company, sent.stops[2]!.company];
  sent.stops[1]!.company = two;
  sent.stops[2]!.company = one;
  const html = page(await privateView(sent));
  expect(html.split(FULL.bad).length - 1).toBe(2);
  for (const word of [names[1]!, names[2]!, "East dock", "East shore"]) expect(html).not.toContain(word);
  // The two ends are still named, because the link itself fixes them.
  expect(html).toContain(names[0]!);
  expect(html).toContain(names[3]!);
});

test("a stranger's address at a stop gets no name, and nothing says that the shipper wrote one", async () => {
  const stranger = address("carrier2b");
  const html = page(await privateView(changed(3, { address: stranger })));
  expect(html).toContain(FULL.bad);
  expect(html).not.toContain(names[3]!);
  expect(html).not.toContain("North point");
  expect(claim(html, "Did it reach the last stop the shipper named?")![1]).not.toContain(FULL.wroteName);
  // A name that is a company's own word, and not the order's, never carries the sentence either.
  const own = boxed();
  own.stops[3]!.company = { address: stranger, name: null };
  own.trips[2]!.receiver = { address: own.trips[2]!.receiver!.address, name: "Harbor Annex" };
  const said = claim(page(await privateView(own)), "Did it reach the last stop the shipper named?")![1];
  expect(said).not.toContain(FULL.wroteName);
  expect(said).not.toContain("Harbor Annex");
});

test("an honest page names every stop from the order's text, with Stellar alone for who stood there", async () => {
  // The server says nothing of who was at a stop.
  const html = page(await privateView(boxed({ stops: [] })));
  for (const stop of SHIPMENT.stops) {
    expect(html).toContain(stop.name);
    expect(html).toContain(stop.place);
  }
  expect(html).not.toContain(FULL.bad);
  expect(claim(html, "Did it reach the last stop the shipper named?")![1]).toContain(FULL.wroteName);
});

/** Trip 1, 2 or 3 of the private order with other terms, which gives it another id. */
function privateTrip(position: 1 | 2 | 3, change: Change = {}): Waybill {
  const nonce = tripNonce(key, hidden, position, change.attempt ?? 0);
  return trip(position, { ...change, swap: { nonce, ...change.swap } });
}
const shortly = (of: string) => `${of.slice(0, 4)}…${of.slice(-4)}`;

test("an address at a stop takes no name from any other place in Steed's copy", async () => {
  const hub = address("hub");
  const said = { address: hub, name: "Harbor Annex" };
  const untied = () => changed(1, { address: address("carrier2b") });
  const stop = SHIPMENT.stops[1]!;
  const lies: [string, (sent: SharedShipment) => unknown][] = [
    ["a carrier", (sent) => Object.assign(sent.trips[0]!, { carrier: said })],
    ["a giver", (sent) => Object.assign(sent.trips[1]!, { giver: said })],
    ["a receiver", (sent) => Object.assign(sent.trips[0]!, { receiver: said })],
    ["the shipper", (sent) => Object.assign(sent, { shipper: said })],
    ["the same stop again", (sent) => sent.stops.push({ ...stop, company: said })],
    ...[9, -1, 1.5, Number.NaN, "1" as unknown as number].map(
      (position): [string, (sent: SharedShipment) => unknown] => [
        `a stop at ${position}`,
        (sent) => sent.stops.push({ ...stop, position, company: said }),
      ],
    ),
  ];
  for (const [what, lie] of lies)
    for (const sent of [untied(), boxed(), boxed({ orderFile: ORDER_FILE })]) {
      lie(sent);
      const html = page(await privateView(sent));
      expect([what, html.includes("Harbor Annex")]).toEqual([what, false]);
      expect([what, html.includes("Lied")]).toEqual([what, false]);
    }
  // A company that is no carrier and no shipper of these waybills is not in it at all, whatever it is called.
  const other = boxed();
  other.trips[0]!.carrier = { address: address("carrier2b"), name: "Harbor Annex" };
  other.shipper = { address: address("carrier2b"), name: "Harbor Annex" };
  const copied = readCopy(other, secretLink, (await privateView(other)).found!.check.tries);
  expect([...copied.names.values()]).not.toContain("Harbor Annex");
  // A carrier that Stellar has keeps its own word for itself.
  const own = boxed();
  own.trips[0]!.carrier = { address: address("carrier1"), name: "Harbor Annex" };
  expect(page(await privateView(own))).toContain("Harbor Annex");
});

test("a stop where Stellar has two companies gives its name to neither, and keeps its place", async () => {
  const [stranger, stopName] = [address("carrier2b"), SHIPMENT.stops[1]!.name];
  // Trip 2 was handed over by another company than the one that trip 1 was delivered to.
  const giver = [waybills[0]!, privateTrip(2, { swap: { giver: stranger } }), waybills[2]!];
  // The first try of trip 1 was to end at another company than the second one did.
  const missed: Change = {
    ...{ state: "Refunded", picked_at: 0, delivered_at: 0, closed_at: START + 610, root: null },
  };
  const replaced = [
    privateTrip(1, { ...missed, swap: { receiver: stranger } }),
    privateTrip(1, { attempt: 1 }),
    waybills[1]!,
    waybills[2]!,
  ];
  for (const [what, rows] of [
    ["another giver", giver],
    ["a replaced stop", replaced],
  ] as const) {
    const sent = boxed();
    // The copy names one of the two, as its shipper would.
    const html = page(await privateView(sent, undefined, [...rows]));
    expect([what, html.includes(stopName)]).toEqual([what, false]);
    expect([what, html.includes("East dock")]).toEqual([what, true]);
    expect([what, html.includes("Harbor Annex")]).toEqual([what, false]);
    for (const other of [SHIPMENT.stops[0]!, SHIPMENT.stops[2]!, SHIPMENT.stops[3]!])
      expect([what, html.includes(other.name)]).toEqual([what, true]);
  }
  const html = page(await privateView(boxed(), undefined, giver));
  for (const at of [stranger, address("hub")]) expect(html).toContain(shortly(at));
  expect(html).toContain("was handed over by another company.");
});

test("a stop keeps its name when the last carrier hands the box over at a second try", async () => {
  const lost: Change = { state: "Refunded", delivered_at: 0, root: null, closed_at: START + 1500 };
  const rows = [
    waybills[0]!,
    privateTrip(2, lost),
    privateTrip(2, {
      attempt: 1,
      swap: { giver: address("carrier2"), carrier: address("carrier2b") },
      picked_at: START + 1510,
      delivered_at: START + 1520,
    }),
    waybills[2]!,
  ];
  const html = page(await privateView(boxed(), undefined, rows));
  for (const stop of SHIPMENT.stops) expect(html).toContain(stop.name);
});

test("a carrier that also stands at a stop gets no name from Steed's list", async () => {
  const both = [waybills[0]!, privateTrip(2, { swap: { giver: address("carrier1") } }), waybills[2]!];
  const sent = boxed();
  sent.trips[0]!.carrier = { address: address("carrier1"), name: "Harbor Annex" };
  const { tries } = (await privateView(sent, undefined, both)).found!.check;
  expect(readCopy(sent, secretLink, tries).names.get(address("carrier1"))).toBeUndefined();
});

test("the link's own two ends name the first and the last stop before their trips are locked", async () => {
  const named = async (rows: Waybill[]) => {
    const { tries } = (await privateView(boxed(), undefined, rows)).found!.check;
    const { stopNames } = readCopy(boxed(), secretLink, tries);
    return [stopNames.get(`0 ${secretLink.origin}`), stopNames.get(`3 ${secretLink.destination}`)];
  };
  const ends = [SHIPMENT.stops[0]!.name, SHIPMENT.stops[3]!.name];
  expect(await named(waybills.slice(0, 2))).toEqual(ends);
  expect(await named(waybills.slice(1))).toEqual(ends);
});

test("a stop that Steed names twice shows no usual address", async () => {
  const sent = boxed();
  const stop = SHIPMENT.stops[1]!;
  const { tries } = (await privateView(sent)).found!.check;
  expect(readCopy(sent, secretLink, tries).usual.size).toBe(1);
  sent.stops.push({ ...stop, company: { address: address("carrier2b"), name: "Lied" } });
  const twice = readCopy(sent, secretLink, tries);
  expect([[...twice.untied], twice.usual.size]).toEqual([[1], 0]);
});

test("a page with a check that does not hold says so at its top and takes the good sentence back", async () => {
  const well = "Every trip is proven sealed and cold.";
  const cold = [trip(1), trip(2, { state: "Cold" as WaybillState }), trip(3)];
  const whole = page(await view(cold));
  expect(whole).toContain(`arrived. ${well}`);
  expect(whole).not.toContain("not hold");
  // The link names a waybill that Stellar does not have in place of the last one, as a link with changed letters does.
  const opened = openLink(sid, fragment([cold[0]!, cold[1]!, { ...cold[2]!, id: "0".repeat(64) }]));
  if ("fault" in opened) throw Error(opened.fault);
  const found = await readShipment(sid, opened, stellar(cold));
  const html = page({ shipmentId: sid, link: opened, found, sent: copy() });
  const failed = html.match(/\nDoes not hold\n/g)?.length ?? 0;
  expect(failed).toBeGreaterThan(0);
  expect(html).not.toContain(well);
  expect(html).toContain("\nOrder 204 arrived.\n");
  const said = html.search(/checks? on this page do(es)? not hold\.\s+See which/);
  expect(said).toBeGreaterThan(0);
  expect(said).toBeLessThan(html.indexOf(six[0]!));
  // A fault of Steed's copy alone is said there too. What Stellar proves stands.
  const text = page(await view(cold, { sent: copy({ orderFile: ORDER_FILE.replace("400", "900") }) }));
  expect(text).toMatch(/One check on this page does not hold\.\s+See which/);
  expect(text).toContain(well);
});

test("missing goods stand at the top of an order that arrived, by the last stop's own word", async () => {
  const top = async (sent: PublicView["sent"], rows = all) =>
    page(await view(rows, { sent })).split("Don’t take our word")[0] ?? "";
  expect(await top(copy())).toContain("\n380 of 400 counted at Harbor Street Clinic.\n");
  const right = await report(3, { counted: 400, condition: "intact" });
  expect(await top(copy({ reports: [reports[0]!, reports[1]!, right] }))).not.toContain("counted at");
  const broken = await report(3, { counted: 400, condition: "opened" });
  expect(await top(copy({ reports: [broken] }))).toContain(
    "400 of 400 counted at Harbor Street Clinic, opened.",
  );
  // Nothing is over while the box is on its way.
  expect(await top(copy({ reports: [reports[0]!] }), [trip(1), started(2)])).not.toContain("counted at");
  expect(await top("down")).not.toContain("counted at");
});

test("a copy that this link does not open is not called a Steed that is silent", async () => {
  expect(whyAbsent(new ShipFault(409, "DAMAGED", "x"))).toBe("closed");
  expect(whyAbsent(new ShipFault(404, "NOT_FOUND", "x"))).toBe("none");
  expect(() => whyAbsent(new ShipFault(503, "BUSY", "x"))).toThrow();
  const html = page(await view(all, { sent: "closed" }));
  expect(html).toContain(
    "Steed's copy does not open with this link. The trips, the money and the proofs below still check.",
  );
  expect(html).not.toContain("Steed is not answering");
  expect(claim(html, "Is this the order they were opened for?")).toEqual([
    "Cannot check now",
    "Steed's copy does not open with this link.",
  ]);
});
