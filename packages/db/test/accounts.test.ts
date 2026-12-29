import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { pgConnection, sqliteConnection } from "../src/connection.ts";
import { openStore } from "../src/index.ts";
import { testDatabase } from "./database.ts";

const day = 24 * 60 * 60;
const key = new Uint8Array(32).fill(7);
const address = (letter: string, kind = "G") => kind + letter.repeat(55);

test("clean-up deletes accounts that hold nothing after a day, and keeps every other one", async () => {
  let time = 1_800_000_000;
  const folder = mkdtempSync(join(tmpdir(), "steed-accounts-"));
  const file = join(folder, "accounts.sqlite");
  const place = testDatabase(file);
  const epoch = `accounts-${crypto.randomUUID()}`;
  const store = await openStore({
    ...place,
    epoch,
    encryptionKey: key,
    clock: () => time,
    sessionSeconds: 2 * day,
  });
  const db = place.postgresUrl ? pgConnection(place.postgresUrl, 1) : sqliteConnection(file);
  const left = async () =>
    (
      await db.read((q) => q<{ id: string }>(sql`SELECT id FROM steed_workspace WHERE epoch = ${epoch}`))
    ).map((row) => row.id);
  try {
    const guest = await store.createSession();
    const run = await store.createSession();
    await store.enqueue(run.actor, { kind: "start", key: "first-flight", input: { kind: "mission" } });
    const company = await store.upgradeSession((await store.createSession()).actor, address("A"));
    const passkey = await store.upgradeSession((await store.createSession()).actor, address("B", "C"));
    const adding = await store.upgradeSession((await store.createSession()).actor, address("D"));
    const open = await store.createSession();
    const all = [guest, run, company, passkey, adding, open].map((s) => s.actor.workspaceId);
    for (const s of [guest, run, company, passkey, adding]) await store.logout(s.actor);
    const unfinished = async () => [adding.actor.workspaceId];

    await store.purge(unfinished);
    expect((await left()).sort()).toEqual([...all].sort());
    time += day + 1;
    // Without the answer about passkey actions, accounts are left alone.
    await store.purge();
    expect(await left()).toHaveLength(6);
    await expect(
      store.purge(async () => {
        throw Error("The account database is away");
      }),
    ).rejects.toThrow("away");
    expect(await left()).toHaveLength(6);
    await store.purge(unfinished);
    expect((await left()).sort()).toEqual(
      [run, passkey, adding, open].map((s) => s.actor.workspaceId).sort(),
    );
    await store.purge(async () => []);
    expect(await left()).not.toContain(adding.actor.workspaceId);
    // The company comes back to a new account under the same address.
    const again = await store.upgradeSession((await store.createSession()).actor, address("A"));
    expect(again.actor.principalId).toBe(address("A"));
    expect(all).not.toContain(again.actor.workspaceId);
  } finally {
    await db.close();
    await store.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
