// The sign and report pages with what they read stood in for, to reach what each one hands its button.
import { afterEach, expect, spyOn, test } from "bun:test";
import type { Report, Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { Signer } from "@steed/sdk/waybill-types";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import * as React from "react";
import { type ComponentProps, createElement, type FunctionComponent } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { NOT_THE_LEDGER } from "../../lib/ship/agreed";
import { fakePlay, fakeSigner, fakeWorld } from "../../lib/ship/fake";
import * as playing from "../../lib/ship/play";
import { draftReport } from "../../lib/ship/report";
import { SHIPMENT, START } from "../../lib/ship/sample";
import { answerWords } from "../../lib/ship/words";
import { Arrivals, ArrivalsView } from "./arrivals";
import * as company from "./company";
import * as journey from "./journey";
import { encodeReceiptLink } from "./receipt-link";
import { ReportScreen } from "./report";
import { ShipmentView } from "./shipment";
import { SignFor } from "./sign";
import { Work, WorkView } from "./work";

const stubs: { mockRestore(): void }[] = [];
const realState = React.useState;
/** What the pages set as their message, while a test listens. */
let said: unknown[] = [];
afterEach(() => {
  for (const stub of stubs.splice(0)) stub.mockRestore();
  said = [];
});
const CLEAN = { how: "intact" as const, counted: 400, note: "" };

/** The page for the receiver of trip 1, with the box on its way. lie: the ledger holds another fee than the page shows. */
function open(
  page: FunctionComponent<{ id: string; position: number }>,
  lie = false,
  over: {
    trip?: Partial<Trip>;
    reports?: Report[];
    read?: () => Promise<unknown>;
    /** This browser plays the trip's carrier too. */
    guided?: boolean;
    /** The delivery lands. */
    lands?: boolean;
    /** What the person has answered. null: nothing yet. */
    answer?: typeof CLEAN | null;
    /** What the page says already. */
    message?: string;
  } = {},
) {
  // A page's state does not survive a static render. So its form starts with the answer, and its message is caught.
  stubs.push(
    spyOn(React, "useState").mockImplementation(((first: unknown) => {
      const start = first === null ? (over.answer === undefined ? CLEAN : over.answer) : first;
      const [value, set] = realState(start === "" ? (over.message ?? "") : start);
      return [
        value,
        (next: unknown) => {
          if (typeof next === "string" && next) said.push(next);
          set(next);
        },
      ];
    }) as typeof React.useState),
  );
  const now = Math.floor(Date.now() / 1000);
  const sent = { deliveries: 0, reports: 0, asked: 0 };
  const key = fakeSigner("11".repeat(32));
  const signer: Signer = {
    ...key,
    message: (text) => {
      sent.asked++;
      return key.message(text);
    },
  };
  const seat = { n: 6 as const, name: "The hub", short: "Hub", what: "Stop", signer };
  const first = SHIPMENT.trips[0]!;
  const trip: Trip = {
    ...first,
    status: "moving",
    waybillId: "ab".repeat(32),
    pickedAt: now - 100,
    receiver: { address: signer.address, name: "The hub" },
    terms: { ...first.terms, pickupBy: now + 600, deliverBy: now + 1200 },
    ...over.trip,
  };
  const shipment = {
    ...SHIPMENT,
    reports: over.reports ?? [],
    trips: [trip],
    ledger: { at: now, stale: false, reason: null, ledger: 1 },
  };
  const w = {
    id: trip.waybillId,
    state: "Moving",
    delivered_at: 0,
    terms: {
      sponsor: SHIPMENT.shipper.address,
      carrier: trip.carrier?.address,
      giver: trip.giver?.address,
      receiver: signer.address,
      pickup_fee: BigInt(trip.terms.pickupFee),
      delivery_fee: BigInt(trip.terms.deliveryFee) + (lie ? 1n : 0n),
      bonus: BigInt(trip.terms.bonus),
      prove_secs: trip.terms.proveSecs,
    },
  };

  const carrier = { n: 2 as const, short: "Brine Line", signer: { address: trip.carrier?.address } };
  const steps: string[] = [];
  const session = {
    seats: over.guided ? [carrier, seat] : [seat],
    me: seat,
    chain: {
      time: async () => ({ kind: "ok", value: { at: now } }),
      read: over.read ?? (async () => ({ kind: "ok", value: [w] })),
      async send() {
        sent.deliveries++;
        return over.lands ? { kind: "ok", value: {} } : { kind: "failed", why: "other" };
      },
    },
    waybillId: () => w.id,
    own: () => ({}),
    api: () => ({
      report: async () => {
        sent.reports++;
      },
    }),
  } as unknown as company.Session;
  let slip: ComponentProps<typeof journey.Act> | undefined;
  stubs.push(
    spyOn(company, "useTrip").mockReturnValue({
      session,
      data: { seat, shipment, trip },
      fault: undefined,
      reload: async () => {},
    }),
    spyOn(playing, "usePlay").mockReturnValue({
      shipment,
      refresh: async () => void steps.push("the trip screen reads the ledger"),
      told: (words: string) => void steps.push(words),
    } as unknown as ReturnType<typeof playing.usePlay>),
    spyOn(journey, "Act").mockImplementation((props) => {
      slip = props;
      return createElement("div");
    }),
  );
  const went: string[] = [];
  const router = {
    push(to: string) {
      went.push(to);
      steps.push(to);
    },
  } as unknown as ComponentProps<typeof AppRouterContext.Provider>["value"];
  const html = render(
    createElement(
      AppRouterContext.Provider,
      { value: router },
      createElement(page, { id: shipment.id, position: 1 }),
    ),
  );
  return { html, sent, shipment, went, steps, slip: slip! };
}
const settle = () => new Promise((done) => setTimeout(done, 20));

test("the link to refuse the box is the receiver's", () => {
  const { slip, shipment } = open(SignFor);
  expect(slip.ways).toEqual([
    { label: "Refuse the box", href: `/shipments/${shipment.id}/trips/1/report?refused&as=receiver` },
  ]);
});

const signedCount = (now: number): Report => {
  const address = fakeSigner("11".repeat(32)).address;
  const waybillId = "ab".repeat(32);
  return {
    id: "a",
    waybillId,
    signer: { address, name: null },
    text: draftReport({
      trip: { waybillId, receiver: { address, name: null } },
      stop: address,
      expected: 400,
      entry: { how: "intact", counted: 400, note: "" },
      time: now,
    }),
    signature: "c2ln",
    note: "",
    createdAt: now,
  };
};

test("a stop that has signed goes back to its own arrivals", async () => {
  const now = Math.floor(Date.now() / 1000);
  const { slip, went } = open(SignFor, false, {
    trip: { status: "delivered", deliveredAt: now - 10 },
    reports: [signedCount(now)],
  });
  expect(slip.action).toBe("Go to your arrivals");
  slip.onPress();
  await settle();
  expect(went).toEqual(["/arrivals?seat=6"]);
});

test("in a browser that plays the carrier too, the seat moves on to the trip by itself", async () => {
  const { slip, steps, sent, shipment } = open(SignFor, false, { guided: true, lands: true });
  slip.onPress();
  await settle();
  expect(sent).toMatchObject({ deliveries: 1, reports: 1 });
  // The trip screen knows of the delivery first, or it would send the visitor straight back here.
  const trip = `/shipments/${shipment.id}/trips/1`;
  // Its slip says what this press did, and not what an older press on that screen did.
  expect(steps).toEqual([
    "the trip screen reads the ledger",
    "Done as The hub: box signed for. Brine Line has 60.",
    trip,
  ]);

  // Opened again later, the page stays, and its button leads to the same place.
  const now = Math.floor(Date.now() / 1000);
  for (const stub of stubs.splice(0)) stub.mockRestore();
  const again = open(SignFor, false, {
    guided: true,
    trip: { status: "delivered", deliveredAt: now - 10 },
    reports: [signedCount(now)],
  });
  expect([again.slip.action, again.went]).toEqual(["Go to the next step", []]);
  again.slip.onPress();
  await settle();
  expect(again.went).toEqual([trip]);
});

test("a signing that failed stays on the sign page, also in a browser that plays the carrier", async () => {
  const { slip, went, sent } = open(SignFor, false, { guided: true });
  slip.onPress();
  await settle();
  expect(went).toEqual([]);
  expect(sent).toMatchObject({ deliveries: 1, reports: 0 });
});

test("a real stop's own browser stays on its page after it signs", async () => {
  const { slip, went, sent } = open(SignFor, false, { lands: true });
  slip.onPress();
  await settle();
  expect(sent).toMatchObject({ deliveries: 1, reports: 1 });
  expect(went).toEqual([]);
});

test("a real stop has to say how the box is before either page has anything to sign", async () => {
  for (const page of [SignFor, ReportScreen]) {
    const { html, slip, sent } = open(page, false, { answer: null });
    expect(slip.off).toBe(true);
    expect(html).not.toContain("checked");
    // Not even a press that gets past the grey button signs.
    slip.onPress();
    await settle();
    expect(sent).toEqual({ deliveries: 0, reports: 0, asked: 0 });
    for (const stub of stubs.splice(0)) stub.mockRestore();
  }
});

test("two presses on the sign page deliver once", async () => {
  const { slip, sent } = open(SignFor);
  slip.onPress();
  slip.onPress();
  await settle();
  expect(sent.deliveries).toBe(1);
});

test("two presses on the report page send one report", async () => {
  const { slip, sent } = open(ReportScreen);
  slip.onPress();
  slip.onPress();
  await settle();
  expect(sent.reports).toBe(1);
});

test("why nothing was signed is not shown as a thing done", () => {
  const { html, slip } = open(SignFor, false, { message: NOT_THE_LEDGER });
  expect(slip.done).toBeNull();
  expect(html.replaceAll("&#x27;", "'")).toContain(
    `<p class="saved" role="status">${NOT_THE_LEDGER}</p>`,
  );
});

test("a count is not sent again when the ledger has no delivery", async () => {
  const now = Math.floor(Date.now() / 1000);
  const { slip, sent } = open(SignFor, false, {
    trip: { status: "delivered", deliveredAt: now - 10 },
  });
  expect(slip.action).toBe("Send the count again");
  slip.onPress();
  await settle();
  expect(sent).toEqual({ deliveries: 0, reports: 0, asked: 0 });
  expect(said).toEqual([NOT_THE_LEDGER]);
});

test("a ledger that does not answer gets no signature, and is not called a mismatch", async () => {
  for (const page of [SignFor, ReportScreen]) {
    said = [];
    const silent = { kind: "silent", why: "down" } as const;
    const { slip, sent } = open(page, false, { read: async () => silent });
    slip.onPress();
    await settle();
    expect(sent).toEqual({ deliveries: 0, reports: 0, asked: 0 });
    expect(said).toEqual([answerWords(silent)]);
    for (const stub of stubs.splice(0)) stub.mockRestore();
  }
});

test("a trip that is not the ledger's gets no signature from either page", async () => {
  for (const page of [SignFor, ReportScreen]) {
    const { slip, sent } = open(page, true);
    slip.onPress();
    await settle();
    expect(sent).toEqual({ deliveries: 0, reports: 0, asked: 0 });
  }
});

test("the links of a list name the company in the seat", async () => {
  const world = await fakeWorld(() => 1800000000);
  await fakePlay(world, world.id).ready;
  for (const [page, n] of [
    [Arrivals, 7],
    [Work, 3],
  ] as const) {
    const me = world.seats[n - 1]!;
    const seen = await world.api.as(me.signer.address).get(world.id);
    const moving = { status: "moving", waybillId: "ab".repeat(32), pickedAt: 1800000000 } as const;
    const shipment = {
      ...seen,
      trips: seen.trips.map(
        (t): Trip => ({ ...t, ...moving, terms: { ...t.terms, deliverBy: 1800001200 } }),
      ),
    };
    const session = { me, seats: world.seats } as unknown as company.Session;
    stubs.push(
      spyOn(company, "useSession").mockReturnValue(session),
      spyOn(company, "useRead").mockReturnValue({
        data: [shipment],
        fault: undefined,
        reload: async () => {},
      }),
    );
    const links = [...render(createElement(page)).matchAll(/href="([^"]*)"/g)]
      .map(([, to]) => to!)
      // The public receipt has no company.
      .filter((to) => !to.startsWith("/waybill/"));
    expect(links.length).toBeGreaterThan(0);
    for (const to of links) expect(to).toEndWith(`seat=${n}`);
    for (const stub of stubs.splice(0)) stub.mockRestore();
  }
});

test("the receipts on every list and on the shipment page carry what this browser holds", () => {
  const id = "ab".repeat(32);
  const proof = { proof: "01".repeat(256), binding: "02".repeat(32), signature: "03".repeat(64) };
  const hashes = ["04".repeat(32), "05".repeat(32)];
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const text = JSON.stringify({ receipts: { [id]: { proof, hashes } } });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: () => text },
  });
  try {
    const now = START + 100;
    const [first, ...rest] = SHIPMENT.trips as [Trip, ...Trip[]];
    const over = { waybillId: id, pickedAt: START, deliveredAt: START + 20, closedAt: START + 40 };
    const shipment = (status: Trip["status"]): Shipment => ({
      ...SHIPMENT,
      trips: [{ ...first, ...over, status }, ...rest],
      ledger: { at: now, stale: false, reason: null, ledger: 1 },
    });
    const pages = (s: Shipment) => [
      createElement(WorkView, { shipments: [{ ...s, me: first.carrier!.address }], seat: 2 }),
      createElement(ArrivalsView, { shipments: [{ ...s, me: first.giver!.address }], seat: 5 }),
      createElement(ShipmentView, { shipment: s, me: { n: 1, name: "" }, now, mine: [], link: null }),
    ];
    const links = (status: Trip["status"]) =>
      pages(shipment(status)).map((one) => /href="\/waybill\/([^"]*)"/.exec(render(one))?.[1]);
    const whole = `${id}#${encodeReceiptLink({ proof, hashes })}`;
    expect(links("warm")).toEqual([whole, whole, whole]);
    // A proof the contract did not accept is nobody's to pass on.
    const bare = `${id}#${encodeReceiptLink({ proof: null, hashes })}`;
    expect(links("refunded")).toEqual([bare, bare, bare]);
  } finally {
    if (before) Object.defineProperty(globalThis, "localStorage", before);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
