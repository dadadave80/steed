import { expect, spyOn, test } from "bun:test";
import { openStore } from "@steed/db";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import { openShipments } from "../src/index.ts";
import { termsOf } from "./ledger.ts";
import { facts, lock, newOrder, random, served, whole } from "./private-world.ts";
import { address, create, encryptionKey, invite, planned, sql, type World, world } from "./world.ts";

const versions = async (w: World, table: string) =>
  (await w.query<{ version: number }>(sql`SELECT version FROM ${sql.raw(table)} ORDER BY version`)).map(
    (r) => Number(r.version),
  );

test("the private tables have a list of their own, and the lists of the older releases stay as they were", async () => {
  await using w = await world();
  const side = served(w);
  const o = await whole(side);
  await lock(side, o, { position: 1, attempt: 0 });
  await side.wait(3);
  const before = await facts(side, o);
  // An older release counts the rows of these two. One more would stop it.
  expect(await versions(w, "steed_migration")).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(await versions(w, "steed_ship_migration")).toEqual([1]);
  expect(await versions(w, "steed_private_migration")).toEqual([1]);
  const again = await openShipments({
    ...w.place,
    encryptionKey,
    epoch: w.epoch,
    clock: w.now,
    rpc: w.chain.source,
  });
  await again.close();
  expect(await facts(side, o)).toEqual(before);
  const v1 = await openStore({
    ...w.place,
    encryptionKey,
    epoch: w.epoch,
    network: "testnet",
    clock: w.now,
  });
  expect((await v1.health()).available).toBeTrue();
  await v1.close();
});

test("older drafts, trips under way, second tries and reports go on beside private orders", async () => {
  await using w = await world();
  const side = served(w);
  await whole(side);
  const s = await planned(w);
  const trip = s.trips[0] as Trip;
  const id = w.chain.open(termsOf(s, trip));
  const at = `/shipments/${s.id}`;
  await w.post("shipper", `${at}/trips/1/waybill`, { attempt: 0, waybillId: id });
  w.chain.set(id, { state: "refunded", picked: 5, closed: 9 });
  await side.wait(3);
  const plan = { attempt: 1, terms: trip.terms, newCarrier: true, giver: "carrier" };
  const next = await w.post("shipper", `${at}/trips/1/plan`, plan);
  expect(next.status).toBe(200);
  const [token] = await invite(w, s.id, [["carrier:1", "carrier2b"]]);
  expect((await w.post("carrier2b", "/invites/accept", { token })).status).toBe(200);
  const now = (await w.get("shipper", at)).data as Shipment;
  expect(now.trips.filter((t) => t.position === 1).map((t) => [t.attempt, t.status, t.live])).toEqual([
    [0, "refunded", false],
    [1, "planned", true],
  ]);
  // Neither kind stands in the other one's list.
  expect((await w.get("shipper", "/shipments")).data.shipments).toHaveLength(1);
  expect((await side.wire("shipper").list()).orders).toHaveLength(1);
  expect((await w.get("shipper", `/private/orders/${s.id}`)).status).toBe(404);
  // Nothing that private orders do changes a row of the older kind.
  const rows = () =>
    w.query(sql`SELECT * FROM steed_ship_shipment WHERE scope = ${w.scope} ORDER BY id`);
  const before = await rows();
  const other = await whole(side);
  await side.wire("shipper").uninvite(other.ref, "stop:1", 1);
  await side.wire("shipper").remove(other.ref);
  expect(await rows()).toEqual(before);
});

test("if the private tables cannot be made, only private orders are off", async () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    await using first = await world({ signIn: false });
    await first.query(sql`INSERT INTO steed_private_migration(version, checksum) VALUES (2, 'newer')`);
    try {
      const same = (options: Parameters<typeof openShipments>[0]) =>
        openShipments({ ...options, ...first.place });
      await using w = await world({ open: same });
      expect(error.mock.calls).toEqual([
        ["Steed private orders are off: their tables could not be made."],
      ]);
      const { ref } = newOrder();
      const zeros = "0".repeat(64);
      for (const r of [
        await w.get("shipper", "/private/orders"),
        await w.post("shipper", "/private/orders", { ref, read: zeros }),
        await w.get("shipper", `/private/orders/${ref}`),
        await w.post("shipper", `/private/orders/${ref}/pages`, {}),
        await w.post("shipper", "/private/invites/accept", { token: zeros }),
        await w.post("shipper", "/private/names/forget"),
        await w.read("private/full", { "steed-read": zeros }),
        await w.read("private/result", { "steed-read": zeros }),
        await w.read("private/invite", { "steed-invite": zeros }),
      ])
        expect([r.status, r.data.error.code]).toEqual([503, "SERVICE_UNAVAILABLE"]);
      // The older kind works from the first step to a shared link.
      expect((await w.browser.send("GET", "/health")).data.ok).toBeTrue();
      const { id } = await create(w);
      const [token] = await invite(w, id, [["stop:1", "hub"]]);
      expect((await w.read("invite", { "steed-invite": token ?? "" })).status).toBe(200);
      expect((await w.post("hub", "/invites/accept", { token })).status).toBe(200);
      expect((await w.post("shipper", "/company", { name: "Alder Vale" })).data).toEqual({
        address: address("shipper"),
        name: "Alder Vale",
      });
      await w.ships.sweep();
    } finally {
      await first.query(sql`DELETE FROM steed_private_migration WHERE version = 2`);
    }
  } finally {
    error.mockRestore();
  }
});

test("private tables of another make are not touched, and nothing is written into them", async () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    await using w = await world();
    const checksum = async (value: string) =>
      w.query(sql`UPDATE steed_private_migration SET checksum = ${value} WHERE version = 1`);
    const [row] = await w.query<{ checksum: string }>(sql`SELECT checksum FROM steed_private_migration`);
    await checksum(random());
    try {
      const other = await openShipments({
        ...w.place,
        encryptionKey,
        epoch: w.epoch,
        clock: w.now,
        rpc: w.chain.source,
      });
      await other.close();
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      await checksum(row?.checksum ?? "");
    }
  } finally {
    error.mockRestore();
  }
});
