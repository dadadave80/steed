import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApi } from "@steed/api";
import { type AuthOptions, createAuthRouter } from "@steed/auth-service";
import { openStore } from "@steed/db";
import { pgConnection, sqliteConnection } from "@steed/db/connection";
import { orderHash, shipmentId } from "@steed/sdk/shipment";
import type { Shipment } from "@steed/sdk/shipment-wire";
import { WAYBILL_PIN } from "@steed/sdk/waybill-types";
import { Keypair } from "@stellar/stellar-sdk";
import { SQL } from "bun";
import { type SQL as Statement, sql } from "drizzle-orm";
import { browser, origin } from "../../../apps/api/test/browser.ts";
import { DRAFT, SEATS, START, STOPS, TRIPS } from "../../../apps/web/lib/ship/sample.ts";
import { createSteedAccounts } from "../../accounts/src/index.ts";
import { SyntheticAuthenticator } from "../../auth-service/test/authenticator.ts";
import { testDatabase } from "../../db/test/database.ts";
import vectors from "../../sdk/test/fixtures/shipment-vectors.json";
import { openShipments, type ShipmentOptions } from "../src/index.ts";
import { fakeLedger } from "./ledger.ts";

export { DRAFT, START, vectors };
export const encryptionKey = new Uint8Array(32).fill(7);
export type Who = keyof typeof vectors.parties;
export const pair = (who: Who) =>
  Keypair.fromRawEd25519Seed(Buffer.from(vectors.parties[who].seed, "hex"));
export const address = (who: Who) => vectors.parties[who].address;

/** v1's API with shipments mounted, one browser, and the nine sample companies signed in to seats 1 to 9. */
export async function world(
  options: Partial<ShipmentOptions> & {
    signIn?: boolean;
    open?: typeof openShipments;
    /** Pays for the accounts of companies with a passkey. */
    sponsor?: AuthOptions["sponsor"];
  } = {},
) {
  const { signIn = true, open = openShipments, sponsor, ...given } = options;
  let time = START;
  const now = () => time;
  const folder = mkdtempSync(join(tmpdir(), "steed-shipments-"));
  const place = testDatabase(join(folder, "steed.sqlite"));
  const epoch = given.epoch ?? `ship-${crypto.randomUUID()}`;
  const store = await openStore({ ...place, encryptionKey, epoch, network: "testnet", clock: now });
  const { contract } = WAYBILL_PIN;
  const chain = fakeLedger(contract);
  const ships = await open({
    ...place,
    encryptionKey,
    epoch,
    clock: now,
    rpc: chain.source,
    contract,
    // Off in every release so far. A test of that says madeAddresses: undefined, as the callers of openShipments do.
    madeAddresses: true,
    ...given,
  });
  const accounts = new SQL(place.postgresUrl ?? "sqlite://:memory:", { max: 1 });
  const app = createApi({
    store,
    origins: [origin],
    auth: createAuthRouter({ origin, db: accounts, epoch, now, sponsor }),
    mount: ships.mount,
    shared: ships.shared,
  });
  const db = place.postgresUrl
    ? pgConnection(place.postgresUrl, 2)
    : sqliteConnection(place.sqlitePath as string);
  const b = browser(app);
  const seat = (who: Who) => SEATS.findIndex((s) => s.key === who) + 1;
  /** A seat lasts an hour, so a test that waits longer signs its companies in again. */
  async function enter(who: Who) {
    await b.guest(seat(who));
    const r = await b.signIn(pair(who), seat(who));
    if (r.status !== 200) throw Error(r.text);
  }
  /** A person at this seat who makes a company with a passkey, or comes back to it, by the same requests as the page. */
  async function enterPasskey(who: Who, device = new SyntheticAuthenticator()) {
    const at = seat(who);
    const accounts = createSteedAccounts({
      origin,
      passkeys: device,
      onSession: (session) => session && b.tokens.set(at, session.csrfToken),
      fetch: async (url, init) => {
        const csrf = new Headers(init.headers).get("x-csrf-token") ?? "";
        const path = url.slice(`${origin}/api/v1`.length);
        const data = init.body ? JSON.parse(String(init.body)) : undefined;
        const r = await b.send(init.method as "GET", path, data, at, { "x-csrf-token": csrf });
        return new Response(r.text || null, { status: r.status });
      },
    });
    if (device.keys.size) await accounts.signIn();
    else await accounts.createPasskey();
    return { device, ...accounts.owner };
  }
  await b.guest();
  if (signIn) for (const { key } of SEATS) await enter(key as Who);
  return {
    app,
    store,
    ships,
    epoch,
    chain,
    scope: `${epoch}|${contract}`,
    place,
    folder,
    browser: b,
    now,
    signIn: enter,
    enterPasskey,
    wait: (seconds: number) => {
      time += seconds;
      chain.at.time += seconds;
    },
    get: (who: Who, path: string, headers = {}) => b.send("GET", path, undefined, seat(who), headers),
    post: (who: Who, path: string, data: unknown = {}, headers = {}) =>
      b.send("POST", path, data, seat(who), headers),
    /** A reader of a shared link or an invitation: no cookie, no seat. */
    read: (path: string, headers: Record<string, string> = {}) =>
      browser(app).send("GET", `/public/shipments/${path}`, undefined, 0, headers),
    query: <T extends Record<string, unknown>>(statement: Statement) => db.write((q) => q<T>(statement)),
    async [Symbol.asyncDispose]() {
      await db.close();
      await ships.close();
      await accounts.close();
      await store.close();
      rmSync(folder, { recursive: true, force: true });
    },
  };
}
export type World = Awaited<ReturnType<typeof world>>;

export const places: [string, Who][] = [
  ...STOPS.map((s): [string, Who] => [`stop:${s.position}`, s.company as Who]),
  ...TRIPS.map((t): [string, Who] => [`carrier:${t.position}`, t.carrier as Who]),
];
export async function invite(w: World, id: string, slots: [string, Who][]) {
  const r = await w.post("shipper", `/shipments/${id}/invites`, {
    invites: slots.map(([slot, who]) => ({ slot, label: `for ${who}` })),
  });
  if (r.status !== 200) throw Error(r.text);
  return (r.data.invites as { token: string }[]).map((i) => i.token);
}
export async function fill(w: World, id: string, slots: [string, Who][]) {
  const tokens = await invite(w, id, slots);
  for (const [n, [, who]] of slots.entries()) {
    const r = await w.post(who, "/invites/accept", { token: tokens[n] });
    if (r.status !== 200) throw Error(r.text);
  }
}
export async function create(w: World, who: Who = "shipper", draft: unknown = DRAFT) {
  const r = await w.post(who, "/shipments", draft);
  if (r.status !== 201) throw Error(r.text);
  return r.data as Shipment;
}
export const key = vectors.shipment.key;
export const sealed = (orderFile = DRAFT.orderFile, secret = key) =>
  shipmentId({
    key: secret,
    sponsor: address("shipper"),
    origin: address("factory"),
    destination: address("clinic"),
    orderHash: orderHash(new TextEncoder().encode(orderFile)),
  });
/** The sample shipment with every company in its place and the order sealed. */
export async function ready(w: World) {
  const { id } = await create(w);
  await fill(w, id, places);
  const r = await w.post("shipper", `/shipments/${id}/seal`, { key, shipmentId: sealed() });
  if (r.status !== 200) throw Error(r.text);
  return r.data as Shipment;
}
/** The sample, sealed, with real deadlines in its plan. Nothing is on the ledger yet. */
export async function planned(w: World) {
  const s = await ready(w);
  const trips = DRAFT.trips.map((t) => ({
    ...t,
    pickupBy: t.pickupBy + w.now(),
    deliverBy: t.deliverBy + w.now(),
  }));
  const r = await w.post("shipper", `/shipments/${s.id}/plan`, {
    revision: s.revision,
    ...DRAFT,
    trips,
  });
  if (r.status !== 200) throw Error(r.text);
  return r.data as Shipment;
}
export { sql };
