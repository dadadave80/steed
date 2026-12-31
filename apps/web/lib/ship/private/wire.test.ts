import { expect, test } from "bun:test";
import { type Seat, ShipFault } from "../types";
import { privateWire } from "./wire";

test("a request has the fields of its route, whatever else the caller's object has", async () => {
  const sent: [path: string, body: unknown][] = [];
  const ref = `p${"0".repeat(32)}`;
  const wire = privateWire(async <T>(_: Seat, path: string, body?: unknown) => {
    sent.push([path, body]);
    return { ref, invites: [], report: {} } as T;
  }, {} as Seat);
  // A plan's trip and its price, a place with its label and its answer, and the order's own key.
  const more = { terms: { bonus: "350000000" }, mode: "Truck", label: "Marlow", key: "5".repeat(64) };
  const id = { position: 1, attempt: 0 };
  const seat = { slot: "stop:1", round: 1, revision: 2, box: "A" };
  const trip = { ...id, waybillId: "1".repeat(64), carrier: "C", giver: "G", receiver: "R" };
  const filed = { ...id, waybillId: trip.waybillId, box: "A" };
  const answer = { token: "t", reply: "A", signs: "G", kept: "{}", held: "S" };
  const result = { digest: "d", box: "A", trips: 3 };
  await wire.create({ ...more, ref, read: "r" });
  await wire.invite(ref, [{ ...more, ...seat, digest: "d" }]);
  await wire.pages(ref, {
    ...more,
    full: { ...more, revision: 2, box: "A" },
    seats: [{ ...more, ...seat }],
  });
  await wire.pages(ref, { seats: [seat] });
  await wire.waybill(ref, { ...more, ...trip });
  await wire.forgetWaybill(ref, { ...more, ...trip });
  const was = "2".repeat(64);
  await wire.waybill(ref, { ...more, ...trip, was });
  await wire.forgetWaybill(ref, { ...more, ...trip, was });
  await wire.report(ref, { ...more, ...filed });
  await wire.accept({ ...more, ...answer });
  await wire.accept({ token: "t", reply: "A" });
  await wire.result(ref, { ...more, ...result });
  const at = `/private/orders/${ref}`;
  expect(JSON.parse(JSON.stringify(sent))).toEqual([
    ["/private/orders", { ref, read: "r" }],
    [`${at}/invites`, { invites: [{ ...seat, digest: "d" }] }],
    [`${at}/pages`, { full: { revision: 2, box: "A" }, seats: [seat] }],
    [`${at}/pages`, { seats: [seat] }],
    [`${at}/waybill`, trip],
    [`${at}/waybill/remove`, id],
    [`${at}/waybill`, { ...trip, was }],
    [`${at}/waybill/remove`, { ...id, was }],
    [`${at}/reports`, filed],
    ["/private/invites/accept", answer],
    ["/private/invites/accept", { token: "t", reply: "A" }],
    [`${at}/result`, result],
  ]);
});

test("an answer about another order is thrown away, whatever was asked", async () => {
  const [ref, other] = ["p", "p"].map((p, n) => `${p}${String(n).repeat(32)}`) as [string, string];
  const wire = privateWire(async <T>() => ({ ref: other }) as T, {} as Seat);
  const trip = {
    position: 1,
    attempt: 0,
    waybillId: "1".repeat(64),
    carrier: "C",
    giver: "G",
    receiver: "R",
  };
  for (const ask of [
    () => wire.get(ref),
    () => wire.get(ref, 3),
    () => wire.create({ ref, read: "r" }),
    () => wire.waybill(ref, trip),
  ]) {
    const fault = await ask().then(
      () => null,
      (error) => error,
    );
    expect(fault).toBeInstanceOf(ShipFault);
    expect((fault as ShipFault).code).toBe("OTHER_SHIPMENT");
  }
  // The same answer to the one who asked for that order is taken.
  expect((await wire.get(other)).ref).toBe(other);
});
