import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { fakePlay, fakeWorld } from "../../lib/ship/fake";
import { allShipments } from "./company";
import { destinations } from "./frame";
import { WorkView, workRows } from "./work";

async function world() {
  let now = 1800000000;
  const made = await fakeWorld(() => now);
  const play = fakePlay(made, made.id);
  await play.ready;
  const seat = (n: number) => made.seats[n - 1]!;
  const read = async (n: number) => ({
    shipments: await allShipments(made.api.as(seat(n).signer.address)),
    me: seat(n).signer.address,
    seat: n,
  });
  return {
    play,
    read,
    wait: (seconds: number) => {
      now += seconds;
    },
    press: async (press: Parameters<ReturnType<typeof play.get>["press"]>[0], position: number) =>
      expect((await play.get().press(press, position)).kind).toBe("ok"),
  };
}
const page = async (w: Awaited<ReturnType<typeof world>>, n: number) => {
  const { shipments, me, seat } = await w.read(n);
  return render(createElement(WorkView, { shipments, me, seat }));
};
const rows = async (w: Awaited<ReturnType<typeof world>>, n: number) => {
  const { shipments, me, seat } = await w.read(n);
  return workRows(shipments, me, seat);
};

test("a carrier sees 15, 70, 30, its deadlines, and that the money can still be withdrawn", async () => {
  const w = await world();
  expect((await rows(w, 3))[0]).toMatchObject({ group: "coming", line: "Not locked yet." });
  await w.press("lock", 1);
  const html = await page(w, 3);
  for (const words of [
    "Trip 2 of 3",
    "Order 204, 400 doses",
    "Pier 9 Cold Store to Bayline Depot",
    "115 XLM locked",
    "15 XLM at the pickup",
    "70 XLM when Bayline Depot signs for the box",
    "30 XLM if the box stays sealed, and between 2 and 8 °C",
    "Pick up by 08:25. Deliver by 08:35.",
    "This money can still be withdrawn until you pick up.",
    "Read the terms",
    "Coming",
  ])
    expect(html).toContain(words);
  expect(html).toContain('href="/shipments/fake-1/trips/2?seat=3"');
  expect(html).not.toContain("Brine Line");
});

test("a trip moves from do now to done with the ledger", async () => {
  const w = await world();
  await w.press("lock", 1);
  expect((await rows(w, 2))[0]).toMatchObject({
    group: "now",
    action: "Go to the pickup",
    line: "The box is at Sorrel Biologics. Pick up by 08:10.",
  });
  await w.press("pickup", 1);
  expect((await rows(w, 2))[0]).toMatchObject({
    group: "now",
    action: "Open the trip",
    line: "Due at Pier 9 Cold Store by 08:20.",
    money: "70 XLM locked",
  });
  w.wait(17 * 60);
  expect((await rows(w, 2))[0]!.line).toBe(
    "Due in 3 minutes. After 08:20 the receiver can no longer sign, and you keep only the 10.",
  );
  await w.press("deliver", 1);
  expect((await rows(w, 2))[0]).toMatchObject({
    group: "now",
    action: "File the proof",
    line: "20 XLM waits for a proof until 08:22.",
  });
  // A carrier that chose to file none is not told to. It can still open the trip and file one.
  const { shipments, me } = await w.read(2);
  expect(workRows(shipments, me, 2, () => true)[0]).toMatchObject({
    group: "coming",
    action: "Open the trip",
    line: "You filed no proof. After 08:22 the 20 XLM can go back to Alder Vale Medical.",
  });
  await w.press("prove", 1);
  expect((await rows(w, 2))[0]).toMatchObject({
    group: "done",
    action: "Open the receipt",
    line: "Proven sealed and cold.",
  });
});

test("a pickup nobody signed and a withdrawn trip say what happened", async () => {
  const w = await world();
  await w.press("lock", 1);
  await w.press("withdraw", 3);
  expect((await rows(w, 4))[0]).toMatchObject({
    group: "done",
    line: "Withdrawn. Alder Vale Medical took the money back before pickup.",
  });
  w.wait(25 * 60);
  expect((await rows(w, 3))[0]).toMatchObject({
    group: "done",
    line: "Expired. Nobody signed the pickup by 08:25.",
  });
});

test("an empty list says how a trip gets there", () => {
  // The menu calls the lists of a company of one's own by what they are for, and so does the page.
  const own = render(createElement(WorkView, { shipments: [], me: "G", seat: 9, own: true }));
  expect(own).toContain(`<h1>${destinations({ n: 9, name: "North Pier Foods" })[1]?.[1]}</h1>`);
  const html = render(createElement(WorkView, { shipments: [], me: "G", seat: 2 }));
  expect(html).toContain("No trips yet.");
  expect(html).toContain("A shipper invites you with a link. When you accept, the trip shows here.");
});

test("a list with nothing to do now says who is next, with one press to be them", () => {
  const step = {
    line: "Next: Pier 9 Cold Store signs for the box by 08:40.",
    press: { label: "Go on as Pier 9 Cold Store", href: "/shipments/a/trips/1/sign?seat=6" },
  };
  const html = render(createElement(WorkView, { shipments: [], me: "G", seat: 1, step }));
  expect(html).toContain("Next: Pier 9 Cold Store signs for the box by 08:40.");
  expect(html).toContain(
    '<a class="press main" href="/shipments/a/trips/1/sign?seat=6">Go on as Pier 9 Cold Store</a>',
  );
  // The demo's next step stands in place of the words about an invitation.
  expect(html).not.toContain("A shipper invites you with a link.");
  const alone = render(
    createElement(WorkView, { shipments: [], me: "G", seat: 9, step: { ...step, press: null } }),
  );
  expect(alone).toContain("Next: Pier 9 Cold Store signs for the box by 08:40.");
  expect(alone).not.toContain("Go on as");
});

// A build without the flag drops an import only when the test of the flag stands in front of it, in the same expression.
test("the fake is imported only behind the flag, written out at the import", async () => {
  let loads = 0;
  for (const folder of [`${import.meta.dir}`, `${import.meta.dir}/../../lib/ship`])
    for await (const file of new Bun.Glob("*.{ts,tsx}").scan({ cwd: folder, absolute: true })) {
      if (file.includes(".test.")) continue;
      const source = await Bun.file(file).text();
      for (const { index } of source.matchAll(
        /(?<!typeof )import\("(?:\.\.\/\.\.\/lib\/ship|\.)\/fake"\)/g,
      )) {
        loads++;
        const flag = source.lastIndexOf('NEXT_PUBLIC_STEED_SHIP_FAKE === "1"', index);
        const between = source.slice(flag, index);
        expect([file, flag >= 0 && !/\bfunction\b|;/.test(between)]).toEqual([file, true]);
      }
    }
  expect(loads).toBeGreaterThan(5);
});

test("after the refund an expired trip still says why", async () => {
  const w = await world();
  await w.press("lock", 1);
  w.wait(25 * 60);
  await w.press("refund", 2);
  const row = (await rows(w, 3))[0]!;
  const line = "Expired. Nobody signed the pickup by 08:25.";
  expect(row).toMatchObject({ group: "done", line, state: line });
});

test("with no ledger time the work list names none", async () => {
  const w = await world();
  const { shipments, me, seat } = await w.read(2);
  const silent = shipments.map((s) => ({
    ...s,
    ledger: { at: null, stale: true, reason: null, ledger: null },
  }));
  const html = render(createElement(WorkView, { shipments: silent, me, seat }));
  expect(html).toContain('<p class="stale">Stellar is slow to answer.</p>');
  expect(html).not.toContain("00:00");
});
