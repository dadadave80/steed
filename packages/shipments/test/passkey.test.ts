import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { orderHash, reportText, shipmentId } from "@steed/sdk/shipment";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import { StrKey } from "@stellar/stellar-sdk";
import { passkeySigner } from "../../../apps/web/lib/ship/passkey.ts";
import { simulatedRpc } from "../../auth-service/test/simulated-rpc.ts";
import { termsOf } from "./ledger.ts";
import { address, create, DRAFT, fill, key, pair, START, type Who, type World, world } from "./world.ts";

const origin = "http://localhost:4310";
const hash = (text: string) => orderHash(new TextEncoder().encode(text));
const code = (r: { status: number; data: { error?: { code: string } } | null }) => [
  r.status,
  r.data?.error?.code,
];
let stellar: ReturnType<typeof simulatedRpc>;
beforeAll(() => {
  // The sign-in runs in this process, so its clock is the world's.
  setSystemTime(new Date(START * 1000));
  stellar = simulatedRpc();
});
afterAll(() => {
  stellar.stop();
  setSystemTime();
});

type Entered = Awaited<ReturnType<World["enterPasskey"]>>;
/** What the company's own browser signs with. */
const signerOf = ({ device, address, credentialId, publicKey, ruleId }: Entered) =>
  passkeySigner(
    address,
    { credentialId, publicKey, ruleId },
    {
      origin: () => origin,
      passkeys: device,
      balanceOf: async () => null,
      askFaucet: async () => {},
      wait: async () => {},
    },
  );

/** The shipper, the first carrier and the hub have passkeys. Everybody else has a key of their own. */
async function mixed() {
  const w = await world({ sponsor: stellar.sponsor });
  const shipper = await w.enterPasskey("shipper");
  const carrier1 = await w.enterPasskey("carrier1");
  const hub = await w.enterPasskey("hub");
  return { w, shipper, carrier1, hub };
}
const routesOf = (w: World) =>
  w.app.routes
    .filter(
      (r) =>
        /^(GET|POST)$/.test(r.method) &&
        /^\/api\/v1\/(company|shipments|invites)\b/.test(r.path) &&
        !r.path.endsWith("*"),
    )
    .map((r) => ({ method: r.method as "GET" | "POST", path: r.path.replace("/api/v1", "") }));

test("companies with a passkey do everything a company does, on every route there is", async () => {
  const { w, shipper, carrier1, hub } = await mixed();
  await using _ = w;
  const used = new Set<string>();
  const ok = async (method: "GET" | "POST", who: Who, path: string, data?: unknown) => {
    const r = await (method === "GET" ? w.get(who, path) : w.post(who, path, data));
    expect([method, path, r.status < 300 ? "" : r.text]).toEqual([method, path, ""]);
    const shape = path
      .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, ":id")
      .replace(/trips\/\d/, "trips/:position");
    used.add(`${method} ${shape}`);
    return r.data;
  };
  for (const { address } of [shipper, carrier1, hub]) expect(StrKey.isValidContract(address)).toBe(true);
  expect(await ok("GET", "shipper", "/company")).toEqual({ address: shipper.address, name: null });
  await ok("POST", "shipper", "/company", { name: "Alder Vale" });
  const { id }: Shipment = await ok("POST", "shipper", "/shipments", DRAFT);
  const at = `/shipments/${id}`;
  // An invitation that is taken back, and two that companies with a passkey take up.
  await ok("POST", "shipper", `${at}/invites`, { invites: [{ slot: "carrier:1", label: "x" }] });
  await ok("POST", "shipper", `${at}/invites/remove`, { slot: "carrier:1" });
  const { invites } = await ok("POST", "shipper", `${at}/invites`, {
    invites: [
      { slot: "carrier:1", label: "a" },
      { slot: "stop:1", label: "b" },
    ],
  });
  await ok("POST", "carrier1", "/invites/accept", { token: invites[0].token });
  await ok("POST", "hub", "/invites/accept", { token: invites[1].token });
  await fill(w, id, [
    ["stop:0", "factory"],
    ["stop:2", "depot"],
    ["stop:3", "clinic"],
    ["carrier:2", "carrier2"],
    ["carrier:3", "carrier3"],
  ]);
  const sealed = shipmentId({
    key,
    sponsor: shipper.address,
    origin: address("factory"),
    destination: address("clinic"),
    orderHash: hash(DRAFT.orderFile),
  });
  const { revision }: Shipment = await ok("POST", "shipper", `${at}/seal`, {
    key,
    shipmentId: sealed,
  });
  const trips = DRAFT.trips.map((t) => ({
    ...t,
    pickupBy: t.pickupBy + w.now(),
    deliverBy: t.deliverBy + w.now(),
  }));
  await ok("POST", "shipper", `${at}/plan`, { revision, ...DRAFT, trips });
  const live: Shipment = await ok("GET", "shipper", at);
  const trip = live.trips[0] as Trip;
  expect([live.me, live.role, trip.carrier?.address, trip.receiver?.address]).toEqual([
    shipper.address,
    "shipper",
    carrier1.address,
    hub.address,
  ]);
  const waybill = w.chain.open(termsOf(live, trip));
  await ok("POST", "shipper", `${at}/trips/1/waybill`, { attempt: 0, waybillId: waybill });
  w.chain.set(waybill, { state: "delivered", picked: w.now(), delivered: w.now() });
  w.wait(3);
  // The hub's count, as its browser signs it.
  const note = "Two boxes short";
  const text = reportText({
    waybill,
    stop: hub.address,
    role: "receiver",
    expected: 400,
    counted: 380,
    condition: "opened",
    note: hash(note),
    time: w.now(),
  });
  const report = { text, signature: await signerOf(hub).message(text), note };
  const filed = await ok("POST", "hub", `${at}/reports`, report);
  expect(filed).toMatchObject({ signer: { address: hub.address }, ...report });
  expect((await w.get("shipper", at)).data.reports).toEqual([filed]);
  // The ledger gave the money back, so the trip is planned again.
  w.chain.set(waybill, { state: "refunded", closed: w.now() });
  w.wait(3);
  const { mode: _mode, ...terms } = trips[0] as (typeof trips)[number];
  const again = { attempt: 1, terms, newCarrier: false, giver: "stop" };
  await ok("POST", "shipper", `${at}/trips/1/plan`, again);
  const board = await ok("GET", "carrier1", "/shipments");
  expect([board.me, board.shipments.length]).toEqual([carrier1.address, 1]);
  await ok("POST", "shipper", `/shipments/${(await create(w)).id}/delete`, {});
  // A new route fails here until a company with a passkey has used it.
  expect([...used].sort()).toEqual(
    [...new Set(routesOf(w).map((r) => `${r.method} ${r.path.replace(/\{.*?\}/g, "")}`))].sort(),
  );
});

test("a report signed by a passkey is taken only from that company, about its own words", async () => {
  const { w, carrier1, hub } = await mixed();
  await using _ = w;
  const { id } = await create(w);
  await fill(w, id, [["carrier:1", "carrier1"]]);
  const words = (stop: string, counted = 380) =>
    reportText({
      waybill: "ab".repeat(32),
      stop,
      role: "receiver",
      expected: 400,
      counted,
      condition: "opened",
      note: "0".repeat(64),
      time: w.now(),
    });
  const text = words(carrier1.address);
  const signature = await signerOf(carrier1).message(text);
  const send = async (change: object = {}, who: Who = "carrier1") =>
    code(await w.post(who, `/shipments/${id}/reports`, { text, signature, note: "", ...change }));
  // It checks, and then the shipment says that this waybill is not one of its own.
  expect(await send()).toEqual([409, "SOURCE_MISMATCH"]);
  const invalid = [422, "INVALID_PROOF"];
  expect(await send({ text: words(carrier1.address, 381) })).toEqual(invalid);
  expect(await send({ text: words(hub.address) })).toEqual(invalid);
  expect(await send({ note: "Not the signed one" })).toEqual(invalid);
  expect(await send({ signature: `p1.${"A".repeat(600)}` })).toEqual(invalid);
  // A key's signature is not a passkey's, and the other way round.
  const byKey = Buffer.from(pair("carrier1").signMessage(text)).toString("base64");
  expect(await send({ signature: byKey })).toEqual(invalid);
  expect(await send({ text: words(address("carrier1")) })).toEqual(invalid);
  // The company's own good report, sent by the shipper, who may read the shipment.
  expect(await send({}, "shipper")).toEqual([403, "NOT_AUTHORIZED"]);
  for (const bad of ["p1.", `p1.${"A".repeat(3001)}`, `p2.${signature.slice(3)}`, "x"])
    expect(await send({ signature: bad })).toEqual([400, "BAD_REQUEST"]);
});

test("a guest is refused on every route, and a passkey comes back to the same company", async () => {
  await using w = await world({ signIn: false, sponsor: stellar.sponsor });
  await w.browser.guest(1);
  const routes = routesOf(w);
  expect(routes.length).toBeGreaterThan(12);
  for (const { method, path } of routes) {
    const at = path.replace(/:id(\{.*?\})?/, crypto.randomUUID()).replace(/:position(\{.*?\})?/, "1");
    const r = await w.browser.send(method, at, {}, 1);
    expect([method, path, ...code(r)]).toEqual([method, path, 403, "NOT_AUTHORIZED"]);
  }
  const made = await w.enterPasskey("shipper");
  await w.post("shipper", "/company", { name: "Alder Vale" });
  expect((await w.enterPasskey("shipper", made.device)).address).toBe(made.address);
  const { data } = await w.get("shipper", "/company");
  expect(data).toEqual({ address: made.address, name: "Alder Vale" });
});
