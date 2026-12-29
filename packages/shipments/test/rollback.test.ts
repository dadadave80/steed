import { expect, spyOn, test } from "bun:test";
import { openStore } from "@steed/db";
import { create, DRAFT, encryptionKey, ready, sql, world } from "./world.ts";

test("39 · v1 starts, signs in, runs and cleans up with the shipment tables present", async () => {
  await using w = await world();
  await ready(w);
  const open = () =>
    openStore({ ...w.place, encryptionKey, epoch: w.epoch, network: "testnet", clock: w.now });
  const v1 = await open();
  try {
    const guest = await v1.createSession();
    const run = { kind: "start", key: "a-first-flight", input: { kind: "mission" } } as const;
    expect((await v1.enqueue(guest.actor, run)).status).toBe("queued");
    const company = await v1.upgradeSession((await v1.createSession()).actor, `G${"A".repeat(55)}`);
    await v1.revokeSessions(`G${"A".repeat(55)}`);
    expect(await v1.getSession(company.token)).toBeNull();
    w.wait(2 * 86_400);
    await v1.purge(async () => []);
    expect((await v1.health()).available).toBeTrue();
  } finally {
    await v1.close();
  }
  const [mine] = await w.query<{ n: number }>(sql`SELECT COUNT(*) AS n FROM steed_migration`);
  expect(Number(mine?.n)).toBe(7);

  // The control: a version in v1's own list that v1 does not know still stops it.
  await w.query(sql`INSERT INTO steed_migration(version, checksum) VALUES (8, 'shipments')`);
  try {
    await expect(open()).rejects.toThrow("Database needs newer Steed services");
  } finally {
    await w.query(sql`DELETE FROM steed_migration WHERE version = 8`);
  }
});

test("39 · the shipment tables are made once, and a second start changes nothing", async () => {
  await using w = await world();
  const { id } = await create(w);
  const { openShipments } = await import("../src/index.ts");
  const again = await openShipments({
    ...w.place,
    encryptionKey,
    epoch: w.epoch,
    clock: w.now,
    rpc: w.chain.source,
  });
  await again.close();
  expect((await w.get("shipper", `/shipments/${id}`)).data.number).toBe("204");
  const rows = await w.query(sql`SELECT version FROM steed_ship_migration`);
  expect(rows).toHaveLength(1);
  // A trip cannot hold a status without a waybill, and a shipment takes everything under it along.
  await expect(
    w.query(sql`UPDATE steed_ship_trip SET state = 'cold' WHERE shipment_id = ${id}`),
  ).rejects.toThrow();
  await w.post("shipper", `/shipments/${id}/delete`);
  for (const table of ["trip", "log", "invite"])
    expect(
      await w.query(sql`SELECT 1 AS n FROM ${sql.raw(`steed_ship_${table}`)} WHERE shipment_id = ${id}`),
    ).toEqual([]);
});

test("40 · if the shipment tables cannot be made, v1 works and every shipment route answers 503", async () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    await using first = await world({ signIn: false });
    await first.query(sql`INSERT INTO steed_ship_migration(version, checksum) VALUES (2, 'newer')`);
    try {
      const { openShipments } = await import("../src/index.ts");
      const same = (o: Parameters<typeof openShipments>[0]) => openShipments({ ...o, ...first.place });
      await using w = await world({ open: same });
      expect(error.mock.calls).toEqual([["Steed shipments are off: their tables could not be made."]]);
      expect((await w.browser.send("GET", "/health")).data.ok).toBeTrue();
      expect((await w.browser.send("POST", "/runs", { kind: "mission" })).status).toBe(202);
      const id = crypto.randomUUID();
      const zeros = "0".repeat(64);
      const answers = [
        await w.get("shipper", "/company"),
        await w.post("shipper", "/company", { name: "Alder Vale" }),
        await w.get("shipper", "/shipments"),
        await w.post("shipper", "/shipments", DRAFT),
        await w.get("shipper", `/shipments/${id}`),
        await w.post("shipper", `/shipments/${id}/seal`, {}),
        await w.post("shipper", "/invites/accept", { token: zeros }),
        await w.read(zeros, { "steed-read": zeros }),
        await w.read("invite", { "steed-invite": zeros }),
      ];
      for (const r of answers)
        expect([r.status, r.data.error.code]).toEqual([503, "SERVICE_UNAVAILABLE"]);
    } finally {
      await first.query(sql`DELETE FROM steed_ship_migration WHERE version = 2`);
    }
  } finally {
    error.mockRestore();
  }
});
