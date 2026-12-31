import { expect, test } from "bun:test";
import { readToken } from "@steed/sdk/shipment";
import { browser } from "../../../apps/api/test/browser.ts";
import {
  address,
  create,
  DRAFT,
  fill,
  invite,
  key,
  ready,
  sealed,
  sql,
  type Who,
  world,
} from "./world.ts";

const nobody = crypto.randomUUID();
const code = (r: { status: number; data: { error?: { code: string } } | null }) => [
  r.status,
  r.data?.error?.code,
];

test("1 · someone else's shipment and one that does not exist give the same answer", async () => {
  await using w = await world();
  const { id } = await ready(w);
  for (const who of ["carrier2b"] as Who[]) {
    const foreign = await w.get(who, `/shipments/${id}`);
    const missing = await w.get(who, `/shipments/${nobody}`);
    expect(code(foreign)).toEqual([404, "NOT_FOUND"]);
    expect(foreign.status).toBe(missing.status);
    expect(foreign.text).toBe(missing.text);
    expect((await w.get(who, "/shipments")).data.shipments).toEqual([]);
  }
  expect((await w.get("shipper", "/shipments")).data.shipments).toHaveLength(1);
  expect(code(await w.get("shipper", "/shipments/not-an-id"))).toEqual([404, "NOT_FOUND"]);
});

test("2 · no POST route changes another company's shipment, for every route there is", async () => {
  await using w = await world();
  const { id, revision } = await ready(w);
  const hash = "ab".repeat(32);
  const trip = { ...DRAFT.trips[0], mode: undefined };
  // A new route fails here until it has a valid body, so it cannot be added without this check.
  const bodies: Record<string, unknown> = {
    "/shipments/:id/plan": { revision, ...DRAFT },
    "/shipments/:id/delete": {},
    "/shipments/:id/invites": { invites: [{ slot: "carrier:1", label: "Mine now" }] },
    "/shipments/:id/invites/remove": { slot: "carrier:1" },
    "/shipments/:id/seal": { key, shipmentId: sealed() },
    "/shipments/:id/trips/:position/waybill": { attempt: 0, waybillId: hash },
    "/shipments/:id/trips/:position/plan": { attempt: 0, terms: trip, newCarrier: true, giver: "stop" },
    "/shipments/:id/reports": { text: "x", signature: `${"A".repeat(86)}==`, note: "" },
  };
  const routes = [
    ...new Set(
      w.app.routes
        .filter((r) => r.method === "POST" && r.path.startsWith("/api/v1/shipments/:id"))
        .map((r) => r.path.replace("/api/v1", "").replace(/\{.*\}/, "")),
    ),
  ];
  expect(routes.length).toBeGreaterThan(4);
  const before = (await w.get("shipper", `/shipments/${id}`)).data;
  for (const route of routes) {
    const body = bodies[route];
    expect([route, body !== undefined]).toEqual([route, true]);
    const at = (shipment: string) => route.replace(":id", shipment).replace(":position", "1");
    // A stranger everywhere. A member too, except for reports, which a member may file.
    for (const who of (route.endsWith("reports") ? ["carrier2b"] : ["carrier2b", "carrier1"]) as Who[]) {
      const foreign = await w.post(who, at(id), body);
      const missing = await w.post(who, at(nobody), body);
      expect([route, who, ...code(foreign)]).toEqual([route, who, 404, "NOT_FOUND"]);
      expect(foreign.text).toBe(missing.text);
    }
  }
  expect((await w.get("shipper", `/shipments/${id}`)).data).toEqual(before);
});

test("3 · an address in the body, the URL or a header never changes who is asking", async () => {
  await using w = await world();
  const { id } = await ready(w);
  const me = address("shipper");
  for (const headers of [{ "x-principal": me }, { "steed-company": me }, { authorization: me }])
    expect((await w.get("carrier2b", `/shipments/${id}`, headers)).status).toBe(404);
  expect((await w.get("carrier2b", `/shipments/${id}?me=${me}&principalId=${me}`)).status).toBe(404);
  expect((await w.get("carrier2b", `/shipments?me=${me}`)).data.shipments).toEqual([]);
  for (const field of ["me", "shipper", "address", "principalId"])
    expect((await w.post("carrier2b", "/shipments", { ...DRAFT, [field]: me })).status).toBe(400);
  expect((await w.post("carrier2b", "/company", { name: "Marlow", address: me })).status).toBe(400);
  expect((await w.get("shipper", "/company")).data).toEqual({ address: me, name: null });
  expect((await create(w, "carrier2b")).shipper.address).toBe(address("carrier2b"));
});

test("4 · a carrier gets its own trip and nothing of the others", async () => {
  await using w = await world();
  await w.post("carrier2", "/company", { name: "Kestrel Freight" });
  const { id } = await ready(w);
  const r = await w.get("carrier1", `/shipments/${id}`);
  const s = r.data;
  expect([s.me, s.role, s.tripCount]).toEqual([address("carrier1"), "member", 3]);
  expect(s.trips.map((t: { position: number }) => t.position)).toEqual([1]);
  expect(s.stops.map((t: { position: number }) => t.position)).toEqual([0, 1]);
  expect(s.goods[0].quantity).toBe(400);
  for (const field of ["orderFile", "key", "invites", "log"]) expect(s).not.toHaveProperty(field);
  for (const secret of [
    address("carrier2"),
    address("carrier3"),
    address("depot"),
    address("clinic"),
    "Kestrel",
    "Bayline",
    DRAFT.trips[1]?.deliveryFee ?? "",
    key,
    "deliverTo",
    "Keep between",
  ])
    expect(r.text).not.toContain(secret);
  const board = await w.get("carrier1", "/shipments");
  expect(board.data.me).toBe(address("carrier1"));
  expect(board.data.shipments[0].trips).toHaveLength(1);
  expect(board.text).not.toContain(address("carrier2"));
});

test("5 · a hub sees the trip that arrives and the trip that leaves, and the shipper sees all", async () => {
  await using w = await world();
  const { id } = await ready(w);
  const trips = async (who: Who) =>
    (await w.get(who, `/shipments/${id}`)).data.trips.map((t: { position: number }) => t.position);
  expect(await trips("hub")).toEqual([1, 2]);
  expect(await trips("clinic")).toEqual([3]);
  expect(await trips("shipper")).toEqual([1, 2, 3]);
});

test("6 · a removed company loses access at once, and an invited one has none before it accepts", async () => {
  await using w = await world();
  const { id } = await ready(w);
  const [token] = await invite(w, (await create(w)).id, [["carrier:1", "carrier2b"]]);
  expect((await w.get("carrier2b", "/shipments")).data.shipments).toEqual([]);
  expect((await w.post("carrier2b", "/invites/accept", { token })).status).toBe(200);
  expect((await w.get("carrier2b", "/shipments")).data.shipments).toHaveLength(1);

  expect((await w.get("carrier1", `/shipments/${id}`)).status).toBe(200);
  const r = await w.post("shipper", `/shipments/${id}/invites/remove`, { slot: "carrier:1" });
  expect(r.data.trips[0].carrier).toBeNull();
  expect((await w.get("carrier1", `/shipments/${id}`)).status).toBe(404);
  expect((await w.get("carrier1", "/shipments")).data.shipments).toEqual([]);
  await w.post("shipper", `/shipments/${id}/invites/remove`, { slot: "stop:1" });
  expect((await w.get("hub", `/shipments/${id}`)).status).toBe(404);
  for (const slot of ["stop:0", "stop:3"])
    expect(code(await w.post("shipper", `/shipments/${id}/invites/remove`, { slot }))).toEqual([
      409,
      "ALREADY_APPLIED",
    ]);
});

test("7 · a guest gets 403, nobody gets 401, and a passkey's account is a company", async () => {
  await using w = await world({ signIn: false });
  const guest = w.browser;
  for (const path of ["/company", "/shipments", `/shipments/${nobody}`])
    expect(code(await guest.send("GET", path))).toEqual([403, "NOT_AUTHORIZED"]);
  for (const [path, body] of [
    ["/company", { name: "Nobody" }],
    ["/shipments", DRAFT],
    [`/shipments/${nobody}/delete`, {}],
    ["/invites/accept", { token: key }],
  ] as const)
    expect(code(await guest.send("POST", path, body))).toEqual([403, "NOT_AUTHORIZED"]);
  // An account that somebody made with a passkey in the earlier demos. It is the same person here.
  const address = `C${"B".repeat(55)}`;
  const passkey = await w.store.upgradeSession((await w.store.createSession()).actor, address);
  const account = browser(w.app);
  account.jar.set("steed_testnet", passkey.token);
  account.tokens.set(0, passkey.view.csrfToken);
  expect((await account.send("GET", "/company")).data).toEqual({ address, name: null });
  expect(code(await account.send("GET", `/shipments/${nobody}`))).toEqual([404, "NOT_FOUND"]);
  expect(code(await browser(w.app).send("GET", "/shipments"))).toEqual([401, "NO_SESSION"]);
  expect((await guest.send("GET", "/runs")).status).toBe(200);
});

test("8 · no route takes a status: a body with one is refused and nothing changes", async () => {
  await using w = await world();
  const s = await ready(w);
  const at = `/shipments/${s.id}`;
  for (const forged of [
    { state: "cold" },
    { status: "cold" },
    { pickedAt: 1 },
    { root: key },
    { waybillId: key },
  ]) {
    const trips = [{ ...DRAFT.trips[0], ...forged }, ...DRAFT.trips.slice(1)];
    for (const [path, body] of [
      ["/shipments", { ...DRAFT, ...forged }],
      ["/shipments", { ...DRAFT, trips }],
      [`${at}/plan`, { revision: s.revision, ...DRAFT, trips }],
      [`${at}/delete`, forged],
      [`${at}/invites/remove`, { slot: "carrier:1", ...forged }],
    ] as const)
      expect(code(await w.post("shipper", path, body))).toEqual([400, "BAD_REQUEST"]);
  }
  const after = (await w.get("shipper", at)).data;
  expect(after).toEqual({ ...s, ledger: after.ledger });
});

test("33 · a shared link works without a cookie, and a wrong id or token gives the same 404", async () => {
  await using w = await world();
  const { id } = await ready(w);
  const read = readToken(key);
  const good = await w.read(sealed(), { "steed-read": read });
  expect([good.status, good.cookies]).toEqual([200, []]);
  expect(good.data.trips).toHaveLength(3);
  expect(good.data.orderFile).toBe(DRAFT.orderFile);
  for (const field of ["id", "me", "key", "invites", "log", "revision"])
    expect(good.data).not.toHaveProperty(field);
  for (const secret of [key, read, id]) expect(good.text).not.toContain(secret);
  const zeros = "0".repeat(64);
  const answers = await Promise.all([
    w.read(zeros, { "steed-read": zeros }),
    w.read(zeros, { "steed-read": read }),
    w.read(sealed(), { "steed-read": zeros }),
    w.read(sealed(), { "steed-read": key }),
    w.read(sealed()),
    w.read(id, { "steed-read": read }),
  ]);
  for (const r of answers) {
    expect(code(r)).toEqual([404, "NOT_FOUND"]);
    expect(r.text).toBe(answers[0]?.text ?? "");
    expect(r.cookies).toEqual([]);
  }
});

test("a company names itself, and an unknown company has no name", async () => {
  await using w = await world();
  expect((await w.post("carrier1", "/company", { name: "  Brine Line Marine " })).data).toEqual({
    address: address("carrier1"),
    name: "Brine Line Marine",
  });
  const { id } = await create(w);
  await fill(w, id, [["carrier:1", "carrier1"]]);
  const trip = (await w.get("shipper", `/shipments/${id}`)).data.trips[0];
  expect(trip.carrier).toEqual({ address: address("carrier1"), name: "Brine Line Marine" });
  expect(trip.receiver).toBeNull();
});

test("a board page holds 50 shipments and the next one starts where it ended", async () => {
  await using w = await world();
  const made: string[] = [];
  for (let n = 0; n < 53; n++) {
    if (n % 20 === 0) w.wait(1);
    // Ten a day is a company's cap.
    if (n % 10 === 0) await w.query(sql`DELETE FROM steed_ship_limit WHERE scope = ${w.scope}`);
    made.push((await create(w)).id);
  }
  const first = (await w.get("shipper", "/shipments")).data;
  expect(first.shipments).toHaveLength(50);
  const second = (await w.get("shipper", `/shipments?before=${first.next}`)).data;
  expect(second.next).toBeNull();
  const ids = [...first.shipments, ...second.shipments].map((s: { id: string }) => s.id);
  expect(ids.sort()).toEqual(made.sort());
  for (const before of ["", "x", "1", `1.${"z".repeat(36)}`])
    expect((await w.get("shipper", `/shipments?before=${before}`)).status).toBe(400);
});
