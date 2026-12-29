import { expect, test } from "bun:test";
import { fakePlay, fakeWorld } from "../../lib/ship/fake";
import { reportHref, reportQuery, type Session, single, tripFor } from "./company";

async function session(seat: number): Promise<Session> {
  const made = await fakeWorld(() => 1800000000);
  await fakePlay(made, made.id).ready;
  return {
    seats: made.seats,
    me: made.seats[seat - 1]!,
    api: (s) => made.api.as(s.signer.address),
    time: () => made.chain.time(),
    preview: (token) => made.api.as("").preview(token),
    join: async () => made.seats[0]!,
  };
}
const [hub, depot] = [6, 7] as const;
const acts = async (seat: number, search: string) =>
  (await tripFor(await session(seat), "fake-1", 2, reportQuery(search).roles)).seat.n;

test("a report is signed by the role in the link, and without one by the company in the seat", async () => {
  // Trip 2 runs from the hub to the depot, and this browser holds both.
  expect(await acts(hub, "")).toBe(hub);
  expect(await acts(depot, "")).toBe(depot);
  expect(await acts(hub, "?as=receiver")).toBe(depot);
  expect(await acts(depot, "?refused&as=receiver")).toBe(depot);
  expect(await acts(depot, "?as=giver")).toBe(hub);
  expect(await acts(hub, "?as=giver")).toBe(hub);
});

test("the links to a report carry the role", () => {
  expect(reportHref("a", 2, "receiver")).toBe("/shipments/a/trips/2/report?as=receiver");
  expect(reportHref("a", 2, "receiver", true)).toBe("/shipments/a/trips/2/report?refused&as=receiver");
  expect(reportQuery("?refused&as=receiver")).toEqual({ roles: ["receiver"], refused: true });
  expect(reportQuery("?as=shipper")).toEqual({ roles: ["receiver", "giver"], refused: false });
});

test("two presses in one tick send once", async () => {
  const once = single();
  let sent = 0;
  const send = async () => {
    await Promise.resolve();
    sent++;
  };
  await Promise.all([once(send), once(send)]);
  expect(sent).toBe(1);
  // A send that failed does not hold the button.
  await once(() => Promise.reject(Error("x"))).catch(() => {});
  await once(send);
  expect(sent).toBe(2);
});
