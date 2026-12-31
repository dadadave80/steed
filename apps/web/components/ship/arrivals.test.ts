import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { fakePlay, fakeWorld } from "../../lib/ship/fake";
import { ArrivalsView } from "./arrivals";
import { allShipments } from "./company";

async function world() {
  let now = 1800000000;
  const made = await fakeWorld(() => now);
  const play = fakePlay(made, made.id);
  await play.ready;
  return {
    wait: (seconds: number) => {
      now += seconds;
    },
    press: async (press: Parameters<ReturnType<typeof play.get>["press"]>[0], position: number) =>
      expect((await play.get().press(press, position)).kind).toBe("ok"),
    /** silent: the server has had no ledger time. */
    async page(n: number, silent = false) {
      const me = made.seats[n - 1]!.signer.address;
      const read = await allShipments(made.api.as(me));
      const ledger = { at: null, stale: true, reason: null, ledger: null };
      const shipments = silent ? read.map((s) => ({ ...s, ledger })) : read;
      return render(createElement(ArrivalsView, { shipments, seat: n }));
    },
  };
}
const [hub, depot, factory, clinic] = [6, 7, 5, 8];

test("the depot sees trips 2 and 3 and no trace of trip 1", async () => {
  const w = await world();
  await w.press("lock", 1);
  const html = await w.page(depot);
  // Trip 2 is locked and not picked up, so its button is grey.
  expect(html).toContain("Sign for the box");
  expect(html).not.toContain("trips/2/sign");
  expect(html).toContain("Hand over to Swift Wing Air");
  expect(html).not.toContain("Brine Line");
  expect(html).not.toContain("trips/1");
  expect(html).not.toContain("Sorrel");
  expect(html).toContain("You cannot hand over a box you have not signed for.");
});

test("a box comes, is here and is gone", async () => {
  const w = await world();
  await w.press("lock", 1);
  expect(await w.page(factory)).toContain("Order 204, 400 doses. Ready for Brine Line Marine.");
  expect(await w.page(factory)).not.toContain("Coming to you");
  await w.press("pickup", 1);
  expect(await w.page(factory)).toContain("Order 204. Left with Brine Line Marine at 08:00.");

  let html = await w.page(hub);
  expect(html).toContain("Coming to you");
  expect(html).toContain("Order 204, 400 doses. Arriving with Brine Line Marine. Due by 08:20.");
  // Nothing is handed over yet, so nobody is asked for a new seal.
  expect(html).not.toContain("Close a new seal");
  // The box has not been out 15 seconds, so the button is grey and no link.
  expect(html).not.toContain('href="/shipments/fake-1/trips/1/sign?seat=6"');
  w.wait(6 * 60);
  expect(await w.page(hub)).toContain('href="/shipments/fake-1/trips/1/sign?seat=6"');
  await w.press("deliver", 1);
  w.wait(7 * 60);
  html = await w.page(hub);
  expect(html).toContain("Here now");
  expect(html).toContain("Order 204, 400 doses. Here since 08:06, 7 minutes.");
  expect(html).toContain("Kestrel Freight picks it up by 08:25.");
  expect(html).toContain("Hand over to Kestrel Freight");
  expect(html).toContain(
    "No seal and no record covers a box while it sits at a stop. Close a new seal when you hand it over.",
  );
  w.wait(13 * 60);
  expect(await w.page(hub)).toContain("Nobody picked it up by 08:25. The box is still with you.");
});

test("the depot's links open the next page as the depot", async () => {
  const w = await world();
  await w.press("lock", 1);
  for (const position of [1, 2]) {
    await w.press("pickup", position);
    w.wait(15);
    if (position === 1) await w.press("deliver", 1);
  }
  const links = async () =>
    [...(await w.page(depot)).matchAll(/href="(\/shipments\/[^"]+)"/g)].map((m) => m[1]);
  expect(await links()).toEqual(["/shipments/fake-1/trips/2/sign?seat=7"]);
  await w.press("deliver", 2);
  expect(await links()).toEqual([
    "/shipments/fake-1/trips/3?seat=7",
    "/shipments/fake-1/trips/2/sign?seat=7",
  ]);
});

test("a late carrier and the last stop", async () => {
  const w = await world();
  await w.press("lock", 1);
  await w.press("pickup", 1);
  w.wait(16 * 60);
  expect(await w.page(hub)).toContain(
    "Brine Line Marine is due in 4 minutes. After 08:20 you can no longer sign for this box.",
  );
  w.wait(5 * 60);
  expect(await w.page(hub)).toContain('href="/shipments/fake-1/trips/1/report?as=receiver&amp;seat=6"');
  expect(await w.page(factory)).toContain('href="/shipments/fake-1/trips/1/report?as=giver&amp;seat=5"');
  const html = await w.page(clinic);
  expect(html).toContain("Coming to you");
  expect(html).not.toContain("Hand over");
});

test("nothing coming says how a box gets there", () => {
  const own = render(createElement(ArrivalsView, { shipments: [], seat: 9, own: true }));
  expect(own).toContain("<h1>Receiving</h1>");
  const html = render(createElement(ArrivalsView, { shipments: [], seat: 6 }));
  expect(html).toContain("Nothing is coming.");
  expect(html).toContain(
    "A shipper invites you with a link. When you accept, boxes on their way to you show here.",
  );
});

test("a list with nothing to sign says who is next, with one press to be them", () => {
  const step = {
    line: "Next: Brine Line Marine picks up the box by 08:25.",
    press: { label: "Go on as Brine Line Marine", href: "/shipments/a/trips/1?seat=2" },
  };
  const html = render(createElement(ArrivalsView, { shipments: [], seat: 1, step }));
  expect(html).toContain("Next: Brine Line Marine picks up the box by 08:25.");
  expect(html).toContain(
    '<a class="press main" href="/shipments/a/trips/1?seat=2">Go on as Brine Line Marine</a>',
  );
  expect(html).not.toContain("A shipper invites you with a link.");
});

test("a trip the shipper withdrew does not read as expired", async () => {
  const w = await world();
  await w.press("lock", 1);
  await w.press("pickup", 1);
  w.wait(15);
  await w.press("deliver", 1);
  w.wait(5);
  await w.press("withdraw", 2);
  const html = await w.page(hub);
  expect(html).toContain(
    "Withdrawn. Alder Vale Medical took the money back before pickup. The box is still with you.",
  );
  expect(html).not.toContain("Nobody picked it up");
  expect(html).not.toContain("Hand over to Kestrel Freight");
});

test("a count still missing is offered after the box has left again", async () => {
  const w = await world();
  await w.press("lock", 1);
  await w.press("pickup", 1);
  w.wait(15);
  await w.press("deliver", 1);
  await w.press("pickup", 2);
  const html = await w.page(hub);
  expect(html).toContain("Left with Kestrel Freight");
  expect(html).toContain('href="/shipments/fake-1/trips/1/sign?seat=6"');
  expect(html).toContain("Send your count");
});

test("with no ledger time the arrivals name none and count no minutes", async () => {
  const w = await world();
  await w.press("lock", 1);
  await w.press("pickup", 1);
  w.wait(6 * 60);
  await w.press("deliver", 1);
  const html = await w.page(hub, true);
  expect(html).toContain('<p class="stale">Stellar is slow to answer.</p>');
  // Without a ledger's day the day is named too.
  expect(html).toContain("Here since 08:06 on 15 January.");
  expect(html).not.toContain("00:00");
  expect(html).not.toContain("minutes.");
});

test("before the lock a stop is told who has to lock, and is offered nothing to press", async () => {
  const w = await world();
  for (const n of [hub, depot, factory, clinic]) {
    const html = await w.page(n);
    expect(html).toContain("Order 204, 400 doses.");
    expect(html).toContain("Alder Vale Medical has not locked it yet.");
    expect(html).not.toMatch(/the carrier|a carrier has|Not locked yet|aria-disabled/);
  }
  // A grey button says why.
  await w.press("lock", 1);
  await w.press("pickup", 1);
  expect(await w.page(hub)).toContain("You can sign for it 15 seconds after the pickup.");
  w.wait(15);
  expect(await w.page(hub)).not.toContain("15 seconds after");
});
