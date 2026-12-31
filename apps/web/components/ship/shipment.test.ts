import { expect, test } from "bun:test";
import { decodeLink, moneyOf, readToken, tripNonce } from "@steed/sdk/shipment";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type Held, notesOf, sealedOf, wholeId } from "../../lib/ship/agreed";
import { liveTrips, needsYou, shipmentWords } from "../../lib/ship/board";
import { fakePlay, fakeSigner, fakeWorld, silence } from "../../lib/ship/fake";
import { type Lock, lockTrips } from "../../lib/ship/lock";
import { nextStep } from "../../lib/ship/next";
import { giveBack, type Office, planAgain, returnedWords, takeBack } from "../../lib/ship/office";
import { draftReport } from "../../lib/ship/report";
import { SHIPMENT, START } from "../../lib/ship/sample";
import type { Seat } from "../../lib/ship/types";
import { xlm } from "../../lib/ship/words";
import { ArrivalsView } from "./arrivals";
import { planHead, planSlip } from "./plan";
import { Replace, spareCost, termsAgain } from "./replace";
import { activity, type ShipmentProps, ShipmentView, shareLink, shipmentSlip } from "./shipment";
import { tripWords } from "./trip";
import { TakeBackWindow } from "./windows";

const words = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .replace(/ ([.,:])/g, "$1");
const at = { returning: false, online: true, done: null };
async function locked() {
  let now = START;
  const w = await fakeWorld(() => now);
  const shipper = w.seats[0] as Seat;
  const api = w.api.as(shipper.signer.address);
  const read = () => api.get(w.id);
  const press = async (
    press: Parameters<ReturnType<ReturnType<typeof fakePlay>["get"]>["press"]>[0],
    n: number,
  ) => {
    const play = fakePlay(w, w.id);
    await play.ready;
    return play.get().press(press, n);
  };
  const office: Office = {
    me: shipper,
    seats: w.seats,
    api,
    chain: w.chain,
    spare: null,
    secrets: () => w.kept.shipment(w.id) as Held,
    sealed: sealedOf(w.kept),
    held: (id) => w.kept.shipment(id),
    signed: notesOf(w.kept),
  };
  const lock = async () => (await lockTrips(office, w.id, await read())) as Lock;
  await lock();
  const trip = async (n: number) => {
    const found = liveTrips((await read()).trips).find((t) => t.position === n);
    if (!found) throw Error(`no trip ${n}`);
    return found;
  };
  const back = async (n: number) => {
    const from = await trip(n);
    return returnedWords(await takeBack(office, w.id, await read(), from), from, shipper.name);
  };
  return {
    w,
    shipper,
    api,
    read,
    press,
    lock,
    trip,
    back,
    office,
    wait: (secs: number) => (now += secs),
    time: () => now,
  };
}
const amounts = (shipment: Shipment) => {
  const m = moneyOf(shipment.trips);
  return [m.toLock, m.locked, m.carriers, m.back].map(xlm);
};
const show = (shipment: Shipment, now: number, more: Partial<ShipmentProps> = {}) =>
  words(
    renderToStaticMarkup(
      createElement(ShipmentView, {
        shipment,
        me: { n: 1, name: "Alder Vale Medical" },
        now,
        mine: [shipment.me],
        link: null,
        ...more,
      }),
    ),
  );

test("a withdrawn trip gives back 115, and Marlow carries it for 120", async () => {
  const { w, shipper, api, read, press, lock, trip, back, office, wait, time } = await locked();
  expect(await back(2)).toBe("Done as Alder Vale Medical: 115 XLM is back from trip 2.");
  expect(w.chain.held()).toBe(1_200_000_000n);
  const gone = await read();
  expect(planHead(gone, false)[0]).toBe("Trip 2 is not locked now. 115 XLM came back.");
  expect(
    planSlip(gone, shipper, time(), { locking: false, busy: false, online: true, done: null }),
  ).toMatchObject({
    action: "Lock trip 2 again",
    does: null,
  });

  const marlow = w.seats.find((s) => s.n === 9) as Seat;
  const terms = { ...termsAgain(await trip(2), time()), deliveryFee: "750000000" };
  await planAgain(office, w.id, gone, await trip(2), { ...terms, carrier: { label: marlow.name } });
  const [invite] = await api.invite(w.id, [{ slot: "carrier:2", label: marlow.name }]);
  if (!invite) throw Error("no invitation");
  expect(readToken(invite.token)).not.toBeNull();
  await w.api.as(marlow.signer.address).accept(invite.token);
  const planned = await read();
  expect(await trip(2)).toMatchObject({ attempt: 1, carrier: { name: "Marlow Haulage" } });
  expect(
    planSlip(planned, shipper, time(), { locking: false, busy: false, online: true, done: null }),
  ).toMatchObject({
    action: "Lock trip 2 again, 120 XLM",
    does: "lock",
  });
  expect(await lock()).toEqual({ answer: { kind: "ok", value: null }, locked: [2], already: [] });
  expect(w.chain.held()).toBe(2_400_000_000n);

  for (const n of [1, 2, 3])
    for (const step of ["pickup", "deliver", "prove"] as const) {
      wait(15);
      expect([n, step, (await press(step, n)).kind]).toEqual([n, step, "ok"]);
    }
  const over = await read();
  const paid = (name: string) =>
    xlm(moneyOf(over.trips.filter((t) => t.carrier?.name === name)).carriers);
  expect([paid("Brine Line Marine"), paid("Marlow Haulage"), paid("Swift Wing Air")]).toEqual([
    "80",
    "120",
    "40",
  ]);
  expect(amounts(over)).toEqual(["0", "0", "240", "115"]);
  expect(w.chain.held()).toBe(0n);
  const text = show(over, time());
  expect(text).toContain("355 XLM locked in all. Never more than 240 at one time.");
  expect(text).toMatch(/Trip 2, Kestrel Freight [^:]*? 0 paid, 115 back, 0 locked\./);
  expect(text).toMatch(
    /Trip 2, Marlow Haulage Trip 2, second try\. [^:]*? 120 paid, 0 back, 0 locked\./,
  );
  expect(shipmentSlip(over, shipper, time(), at)).toMatchObject({
    who: "You are Alder Vale Medical, the shipper.",
    action: "Copy the share link",
    small:
      "Anyone with the link sees every trip, every price and the order. It cannot be changed or called back.",
    does: "share",
    ways: [
      { label: "Open the shared page", href: "shared" },
      { label: "Back to your company", href: "/board" },
    ],
  });
  // A company whose own trips are over goes back to its list. No button is dead.
  const list = async (name: string) => {
    const seat = w.seats.find((s) => s.name === name)!;
    const theirs = await w.api.as(seat.signer.address).get(over.id);
    return shipmentSlip(theirs, { ...seat, n: 9 }, time(), at);
  };
  expect(await list("Brine Line Marine")).toMatchObject({
    ...{ action: "Go to Carrying", does: "next", href: "/work", busy: false },
    small: "Every trip here is over. Nothing is locked any more.",
  });
  expect(await list("Sorrel Biologics")).toMatchObject({
    ...{ action: "Go to Receiving", does: "next", href: "/arrivals", busy: false },
  });
  // A person's own order is no demo to play again. Its next step is the next order, and the customer gets the link.
  const own = shipmentSlip(over, { ...shipper, n: 9, name: "Kestrel Foods" }, time(), at);
  expect(own).toMatchObject({
    ...{
      action: "Write the next order",
      does: "next",
      href: "/orders/new",
      copies: "Copy the link for your customer",
      busy: false,
    },
  });
  expect(own.small).not.toContain("different box");
  expect(shipmentSlip(over, shipper, time(), at).copies).toBeUndefined();
  // The number is the one in the order's own text, whatever a server lists beside it.
  expect(shipmentWords({ ...over, number: "999" }, time())).toStartWith("Order 204 arrived.");
});

test("a pickup that landed first refuses the withdrawal, and the page says why", async () => {
  const { office, shipper, press, trip, read } = await locked();
  const [shown, before] = [await read(), await trip(1)];
  await press("pickup", 1);
  const answer = await takeBack(office, shown.id, shown, before);
  expect(answer.answer).toEqual({ kind: "refused", code: 306 });
  expect(returnedWords(answer, before, shipper.name)).toBe(
    "Too late to replace. The pickup landed first, so trip 1 has started.",
  );
  expect(amounts(await read())).toEqual(["0", "225", "10", "0"]);
});

test("money is returned only for the shipment that this browser sealed, whoever the server calls its shipper", async () => {
  const { w, office, read, trip, wait, press } = await locked();
  // The server knows the shipment's key. A helper opens a waybill under the nonce that fits the helper as the shipper.
  const [shown, real] = [await read(), await trip(1)];
  const helper = fakeSigner("e7".repeat(32));
  const id = wholeId(shown, w.key, helper.address) as string;
  const found = await w.chain.read([real.waybillId as string]);
  const theirs = found.kind === "ok" ? found.value[0]?.terms : null;
  if (!theirs) throw Error("Trip 1 is not on the ledger.");
  const terms = { ...theirs, sponsor: helper.address, nonce: tripNonce(w.key, id, 1, 0) };
  w.chain.fund(helper.address, 1_000_000_000n);
  await w.chain.send({ kind: "open", terms }, { payer: helper, signers: [] });
  await press("pickup", 1);
  wait(3600);
  const lie: Shipment = {
    ...{ ...shown, role: "member", shipmentId: id },
    shipper: { ...shown.shipper, address: helper.address },
  };
  const sent = w.chain.sent.length;
  const copy = { ...(await trip(1)), waybillId: w.chain.waybillId(terms) };
  expect((await takeBack(office, w.id, lie, copy)).answer).toEqual({ kind: "unmatched" });
  expect(w.chain.sent).toHaveLength(sent);
  expect((await takeBack(office, w.id, await read(), await trip(1))).answer.kind).toBe("ok");
});

test("all three withdrawn leaves 235 with the shipper and nothing in the contract", async () => {
  const { w, back, read, time, trip, office } = await locked();
  for (const n of [1, 2, 3]) await back(n);
  expect(w.chain.held()).toBe(0n);
  const shipment = await read();
  expect(shipmentSlip(shipment, w.seats[0] as Seat, time(), at)).toMatchObject({
    action: "Open the plan",
    small: "Trip 1 has no waybill now. Plan it again, or take back the trips after it.",
    href: `/shipments/${w.id}/plan#trip-1`,
  });
  expect(amounts(shipment)).toEqual(["0", "0", "0", "235"]);
  expect(planHead(shipment, false)[0]).toBe("Trips 1, 2 and 3 are not locked now. 235 XLM came back.");
  // Trip 1 planned again: the other two came back too, so the contract holds nothing.
  await planAgain(office, w.id, shipment, await trip(1), {
    ...termsAgain(await trip(1), time()),
    carrier: "same",
  });
  expect(planHead(await read(), false)[0]).toBe(
    "0 of 3 trips are locked. Trip 1 is not locked yet. Trips 2 and 3 are not locked. The money came back.",
  );
  expect(show(shipment, time())).toMatch(/Trip 1, Brine Line Marine [^:]*? 0 paid, 80 back, 0 locked\./);
});

test("a withdrawal that Stellar never answered is read before it is sent again", async () => {
  const { w, office, read, trip } = await locked();
  const [shown, from] = [await read(), await trip(2)];
  const send = w.chain.send;
  w.chain.send = (act, by) => {
    silence(1, { lands: true });
    return send(act, by);
  };
  const quiet = await takeBack(office, w.id, shown, from);
  expect(quiet.answer.kind).toBe("silent");
  const sent = w.chain.sent.length;
  expect((await takeBack(office, w.id, shown, from)).answer.kind).toBe("over");
  expect(w.chain.sent).toHaveLength(sent);
});

test("a trip is withdrawn before it is planned again, and the page says why", async () => {
  const { read, trip, back, time } = await locked();
  const ask = async (over: Partial<Parameters<typeof Replace>[0]> = {}) =>
    words(
      renderToStaticMarkup(
        createElement(Replace, {
          shipment: await read(),
          trip: await trip(2),
          now: time(),
          spare: null,
          busy: false,
          returning: false,
          onTakeBack: () => {},
          onAgain: async () => true,
          onSpare: () => {},
          ...over,
        }),
      ),
    );
  expect(await ask()).toContain("Take back 115 XLM");
  // The first press opens a window that says how much, from which trip and for whom, before anything is signed.
  const first = async (more: Partial<Parameters<typeof TakeBackWindow>[0]> = {}) => {
    const shipment = await read();
    const [only] = shipment.trips.filter((t) => t.position === 2);
    return words(
      renderToStaticMarkup(
        createElement(TakeBackWindow, {
          trip: only as Trip,
          trips: shipment.trips,
          now: time(),
          busy: false,
          passkey: false,
          onPress: () => {},
          onClose: () => {},
          ...more,
        }),
      ),
    );
  };
  expect(await first()).toContain("Take back 115 XLM?");
  expect(await first()).toContain("Trip 2 is locked for Kestrel Freight.");
  expect(await first()).toContain(
    "Take the money back first, then plan the trip again. The other way round, two carriers would have your money waiting for the same trip.",
  );
  expect(await first({ passkey: true })).toContain(
    "Your device does not show the amount. It is here: 115 XLM, back to you.",
  );
  expect(await first({ only: true })).not.toContain("Take the money back first");
  expect(await ask({ returning: true })).toContain("Taking back 115 XLM");
  const due = ((await trip(2)) as Trip).terms.pickupBy;
  expect((await ask({ now: due + 60 })).trim()).toBe("Return 115 XLM");
  await back(2);
  const form = await ask();
  expect(form).toContain("Plan trip 2, second try");
  expect(form).toContain("Kestrel Freight again");
  expect(form).toContain("Save trip 2");
  const spare = { name: "Marlow Haulage", address: null, ready: async () => Promise.reject() };
  expect(await ask({ spare })).toContain(
    "This browser makes Marlow Haulage when you choose it, and pays it 50 XLM of your money for its fees.",
  );
  expect(spareCost({ name: "Marlow Haulage", address: "G" })).toContain("50 XLM of your money");
  // The person's own company holds the seat that the ninth company needs, so choosing it would sign that company out.
  const beside = await ask({ spare: { ...spare, taken: "North Pier Foods" } });
  expect(beside).not.toContain("This browser plays it.");
  expect(beside).not.toContain("50 XLM of your money");
  expect(beside).toContain(
    "North Pier Foods is signed in here. To let this browser play Marlow Haulage, sign out of North Pier Foods first.",
  );
});

test("the shipment page lists the goods and the number of the order's own text", async () => {
  const { read, time } = await locked();
  const shipment = await read();
  expect(shipment.goods[0]?.quantity).toBe(400);
  expect(show(shipment, time())).toContain("400 doses, Vaccine, single-dose vials");
  // The server lists 400 doses and calls the order 999, beside a text that says 40 doses of order 204. Only the text
  // is hashed into the shipment's id.
  const lied = { ...shipment, number: "999", orderFile: shipment.orderFile?.replace("400", "40") };
  expect(lied.orderFile).not.toBe(shipment.orderFile);
  const html = show(lied, time());
  expect(html).toContain("40 doses, Vaccine, single-dose vials");
  expect(html).not.toMatch(/400|999/);
  // A text that is no order lists no goods at all.
  expect(show({ ...lied, orderFile: "not an order" }, time())).not.toMatch(/doses|400/);
});

test("a shipment with nothing locked opens its plan", () => {
  expect(show(SHIPMENT, START)).toContain("Order 204 is planned. Nothing is locked.");
  expect(
    shipmentSlip(SHIPMENT, { n: 1, name: "Alder Vale Medical", what: "" }, START, at),
  ).toMatchObject({
    action: "Open the plan",
    does: "plan",
    href: "/shipments/order-204/plan",
  });
});

test("the shipper watches the road, and reads what it cannot see", async () => {
  const { shipper, press, read, time, wait } = await locked();
  for (const [step, n] of [
    ["pickup", 1],
    ["deliver", 1],
    ["pickup", 2],
  ] as const) {
    wait(15);
    await press(step, n);
  }
  const shipment = await read();
  const text = show(shipment, time());
  expect(text).toContain(
    "You are watching as the shipper. You cannot see the seal or the temperature. Only Kestrel Freight can.",
  );
  expect(text).toContain("Counts are each stop's own statement. They move no money.");
  expect(text).not.toMatch(/tamper|trustless|guaranteed|audited|sponsor/i);
  const lines = activity(shipment, [shipper.signer.address]);
  expect(lines.map((l) => l.at)).toEqual(lines.map((l) => l.at).toSorted((a, b) => b - a));
  expect(lines.some((l) => l.you && l.what.startsWith("sent the waybill"))).toBe(true);
  wait(2200);
  expect(shipmentSlip(await read(), shipper, time(), at)).toMatchObject({
    action: "Return 20 XLM",
    does: "refund",
  });
});

test("the shipment link opens to the same shipment, and only the shipper has one", async () => {
  const { w, read } = await locked();
  const shipment = await read();
  const link = shareLink(shipment, "https://steed.test");
  const [page, hash] = (link ?? "").split("#");
  expect(page).toBe(`https://steed.test/shipment/${shipment.shipmentId}`);
  expect(decodeLink(hash ?? "")).toMatchObject({
    key: w.key,
    waybillIds: shipment.trips.map((t) => t.waybillId as string),
  });
  const carrier = w.seats[1]?.signer.address as string;
  const seen = await w.api.as(carrier).get(w.id);
  expect(shareLink(seen, "https://steed.test")).toBeNull();
  const text = show(seen, START);
  expect(text).toContain("You see your own trips. Alder Vale Medical sees all of it.");
  expect(text).not.toContain("Copy the share link");
});

test("a stale page says what came back, not what it showed", async () => {
  const { office, press, trip, read, wait } = await locked();
  const [shown, open] = [await read(), await trip(1)];
  await press("pickup", 1);
  wait(1300);
  const said = await giveBack(office, shown.id, shown, open);
  expect(said).toEqual({
    words: "Done as Alder Vale Medical: 70 XLM is back from trip 1.",
    back: true,
    over: true,
  });
});

test("a trip that a proof closed says who has the bonus", async () => {
  for (const [opened, back, words] of [
    [
      false,
      false,
      "Trip 1: Proven sealed and cold. The proof landed first, so Brine Line Marine was paid the last 20 XLM. Nothing came back.",
    ],
    [
      true,
      true,
      "Trip 1: Proven opened or out of range. The proof landed first, and it already sent the last 20 XLM back.",
    ],
  ] as const) {
    const { w, office, press, trip, read, wait } = await locked();
    await press("pickup", 1);
    if (opened) await press("openBox", 1);
    wait(15);
    await press("deliver", 1);
    const [shown, from] = [await read(), await trip(1)];
    await press("prove", 1);
    const sent = w.chain.sent.length;
    expect(await giveBack(office, w.id, shown, from)).toEqual({ words, back, over: true });
    expect(w.chain.sent).toHaveLength(sent);
  }
});

test("two presses on a return button send once", async () => {
  const { w, office, trip, read } = await locked();
  const [shown, from] = [await read(), await trip(2)];
  const sent = w.chain.sent.length;
  const [one, two] = [giveBack(office, w.id, shown, from), giveBack(office, w.id, shown, from)];
  expect(two).toBeNull();
  expect((await one)?.back).toBe(true);
  expect(w.chain.sent).toHaveLength(sent + 1);
});

test("the shipper's slip says who is next and until when, in the words of the one next step", async () => {
  const { w, shipper, press, read, time, wait } = await locked();
  const hour = (at: number) => new Date(at * 1000).toISOString().slice(11, 16);
  const slip = async (me: Pick<Seat, "n" | "name" | "what"> = shipper) =>
    shipmentSlip(await read(), me, time(), at);
  const own = { n: 9, name: "North Pier Foods", what: "Connected wallet" } as const;
  const [first] = (await read()).trips;
  // Locked and waiting for the pickup: the board's sentence, with its time.
  const pickup = `Next: Brine Line Marine picks up the box by ${hour(first?.terms.pickupBy ?? 0)}.`;
  expect(await slip()).toMatchObject({
    action: "Go to the next step",
    small: pickup,
    does: "next",
    href: `/shipments/${w.id}/trips/1`,
  });
  // A wallet's own shipment: the same line says who is next and until when, and there is no button to be them.
  expect(await slip(own)).toMatchObject({
    action: "Waiting for Brine Line Marine",
    small: `${pickup} You do not need to do anything.`,
    does: null,
    busy: true,
  });
  wait(15);
  await press("pickup", 1);
  const signs = `Next: Pier 9 Cold Store signs for the box by ${hour(first?.terms.deliverBy ?? 0)}.`;
  expect(await slip()).toMatchObject({
    action: "Go to the next step",
    small: signs,
    href: `/shipments/${w.id}/trips/1/sign`,
  });
  expect((await slip(own)).small).toBe(`${signs} You do not need to do anything.`);
  wait(15);
  await press("deliver", 1);
  const trip = (await read()).trips[0];
  const due = (trip?.deliveredAt ?? 0) + (trip?.terms.proveSecs ?? 0);
  expect((await slip()).small).toBe(
    `Next: Brine Line Marine files the proof for trip 1 by ${hour(due)}.`,
  );

  // A carrier's answer holds its own trips only, so its slip keeps its own words.
  const carrier = w.seats[1] as Seat;
  const member = await w.api.as(carrier.signer.address).get(w.id);
  expect(shipmentSlip(member, carrier, time(), at).small).toBe(
    "Next: Brine Line Marine files the proof of trip 1.",
  );

  const page = show(member, time(), { me: carrier });
  expect(page).toContain("Pier 9 Cold Store signed for the box at");
  expect(page).toContain("It leaves there with the next carrier.");
  expect(page).not.toContain("The box is");
  // The shipper sees every trip, so its page still says where the box is.
  expect(show(await read(), time())).toContain("The box is here since");

  // To a company of its own the proof is another's. The stop that has the box reads that it hands it on now, and so
  // does the shipper.
  const taken = `picks up the box by ${hour((await read()).trips[1]?.terms.pickupBy ?? 0)}.`;
  expect(await slip(own)).toMatchObject({
    action: "Waiting for Kestrel Freight",
    small: `Next: Kestrel Freight ${taken} You do not need to do anything.`,
    does: null,
  });
  const store = w.seats[5] as Seat;
  const stops = await w.api.as(store.signer.address).get(w.id);
  expect(shipmentSlip(stops, { ...own, name: store.name }, time(), at)).toMatchObject({
    who: "You are Pier 9 Cold Store.",
    action: "Go to the next step",
    small: "Next: Pier 9 Cold Store and Kestrel Freight sign the pickup of trip 2.",
    href: `/shipments/${w.id}/trips/2`,
  });
  // The carrier itself is asked for its proof.
  expect(shipmentSlip(member, { ...own, name: carrier.name }, time(), at)).toMatchObject({
    action: "Go to the next step",
    href: `/shipments/${w.id}/trips/1`,
  });

  // It chose to file none. The shipment page goes on to trip 2, and the carrier reads when the money can go back.
  const silent = (t: Trip) => t.position === 1;
  expect(shipmentSlip(await read(), shipper, time(), at, silent)).toMatchObject({
    small: `Next: Kestrel Freight picks up the box by ${hour((await read()).trips[1]?.terms.pickupBy ?? 0)}.`,
    href: `/shipments/${w.id}/trips/2`,
  });
  expect(shipmentSlip(member, carrier, time(), at, silent)).toMatchObject({
    action: "Nothing to do now",
    small: `Next: after ${hour(due)} the 20 XLM of trip 1 can go back to Alder Vale Medical.`,
    does: null,
    late: { label: "or open trip 1 to file its proof", href: `/shipments/${w.id}/trips/1` },
  });
  // With every other trip over, the shipper waits for the money. Nobody is led back to the proof.
  const whole = await read();
  const over = {
    ...whole,
    trips: whole.trips.map((t) =>
      t.position === 1
        ? t
        : { ...t, status: "cold" as const, pickedAt: time(), deliveredAt: time(), closedAt: time() },
    ),
  };
  expect(shipmentSlip(over, shipper, time(), at, silent)).toMatchObject({
    action: "Return 20 XLM",
    small: `Next: after ${hour(due)} the 20 XLM of trip 1 can go back to Alder Vale Medical.`,
    does: null,
    busy: true,
    late: { href: `/shipments/${w.id}/trips/1` },
  });
  // At the deadline the ledger takes no proof any more, and a few seconds later the money can go back.
  expect(shipmentSlip(over, shipper, due - 1, at, silent).late).toBeDefined();
  expect(shipmentSlip(over, shipper, due, at, silent).late).toBeUndefined();
  expect(shipmentSlip(over, shipper, due + 60, at, silent)).toMatchObject({
    action: "Return 20 XLM",
    does: "refund",
  });
});

test("every page says that a stop refused the box, and none sends anybody to sign for it", async () => {
  const { w, shipper, read, press, trip, wait, time } = await locked();
  await press("pickup", 1);
  wait(60);
  const hub = w.seats[5] as Seat;
  const box = await trip(1);
  const entry = { how: "refused" as const, counted: 0, note: "" };
  const said = draftReport({ trip: box, stop: hub.signer.address, expected: 400, entry, time: time() });
  const signature = await hub.signer.message(said);
  await w.api.as(hub.signer.address).report(w.id, { text: said, signature, note: "" });

  const open = await read();
  expect(shipmentWords(open, time())).toBe(
    "Pier 9 Cold Store refused the box. Brine Line Marine still has it.",
  );
  expect(needsYou([open], time()).map(({ kind, what }) => [kind, what])).toEqual([
    ["refused", "Pier 9 Cold Store refused the box of trip 1"],
  ]);
  expect(nextStep(open, time())).toMatchObject({
    who: { name: "Alder Vale Medical" },
    line: "Pier 9 Cold Store refused the box of trip 1. If it does not sign by 08:20, 70 XLM can go back to Alder Vale Medical.",
    href: `/shipments/${w.id}`,
  });
  // The stop may still take the box. It is a quiet way, never the main button.
  expect(shipmentSlip(open, shipper, time(), at)).toMatchObject({
    does: null,
    late: { label: "or sign for the box after all" },
  });
  const play = fakePlay(w, w.id);
  await play.ready;
  const words1 = tripWords(play.get(), 1);
  expect(words1.title).toBe("Pier 9 Cold Store refused the box.");
  expect(words1.slip).toMatchObject({
    action: "Open the shipment page",
    link: { label: "Sign for it after all" },
  });
  const mine = await w.api.as(hub.signer.address).get(w.id);
  const arrivals = renderToStaticMarkup(createElement(ArrivalsView, { shipments: [mine], seat: 6 }));
  expect(words(arrivals)).toContain("You refused this box at 08:01. Brine Line Marine still has it.");
  expect(arrivals).not.toContain("press main");

  // It signs after all, and the refusal is over on every page.
  await press("deliver", 1);
  const taken = await read();
  expect(shipmentWords(taken, time())).not.toContain("refused");
  expect(needsYou([taken], time()).some(({ kind }) => kind === "refused")).toBe(false);
  expect(nextStep(taken, time())?.line).not.toContain("refused");
});

test("Steed's own lines are told apart from the ledger's, and the same press five times is one line", () => {
  const { shipper } = SHIPMENT;
  const actor = shipper.address;
  const log = [
    { at: START - 300, kind: "order.written", actor, position: null },
    ...[1, 2, 3, 4, 5].map((n) => ({
      at: START - 200 + n,
      kind: "invites.sent",
      actor,
      position: null,
    })),
    {
      at: START - 100,
      kind: "invite.accepted",
      actor: SHIPMENT.stops[1]?.company?.address,
      position: null,
    },
    { at: START - 90, kind: "invites.sent", actor, position: null },
  ] as unknown as Shipment["log"];
  const trips = SHIPMENT.trips.map((t) =>
    t.position === 1 ? { ...t, status: "moving" as const, pickedAt: START + 10 } : t,
  );
  const lines = activity({ ...SHIPMENT, log, trips }, []);
  expect(lines.map(({ at, who, what, ledger }) => [at - START, who, what.slice(0, 24), ledger])).toEqual(
    [
      [10, "Sorrel Biologics", "and Brine Line Marine si", true],
      [-90, "Alder Vale Medical", "invited companies.", false],
      [-100, "Pier 9 Cold Store", "accepted an invitation.", false],
      [-195, "Alder Vale Medical", "invited companies.", false],
      [-300, "Alder Vale Medical", "wrote the order.", false],
    ],
  );
});
