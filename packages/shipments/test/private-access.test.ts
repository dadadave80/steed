import { expect, test } from "bun:test";
import { tokenDigest, tokenOf } from "@steed/sdk/private";
import type { OrderFacts } from "@steed/sdk/private-wire";
import { Keypair } from "@stellar/stellar-sdk";
import { browser, origin } from "../../../apps/api/test/browser.ts";
import {
  accept,
  EVERYBODY,
  invitation,
  invite,
  keptKey,
  lock,
  locked,
  newOrder,
  type Order,
  PEOPLE,
  random,
  report,
  served,
  started,
  taking,
  termsFor,
  waybillOf,
  whole,
} from "./private-world.ts";
import { address, invite as ask, create, sql, type Who, type World, world } from "./world.ts";

const code = (r: { status: number; data: { error?: { code: string } } | null }) => [
  r.status,
  r.data?.error?.code,
];
const none = [404, "NOT_FOUND"];
const bad = [400, "BAD_REQUEST"];
const all = (text: string, pattern: RegExp) => new Set(text.match(pattern) ?? []);
const ADDRESS = /\b[CG][A-Z2-7]{55}\b/g;
const BOX = /"A[Q-Za-f][A-Za-z0-9_-]{1000,}"/g;

/**
 * Trip 1 is on its way from the factory to the hub. Trip 2 was refunded and has another carrier. Trip 3 is only a plan.
 * The hub, the depot and the factory have addresses of their own here. A company that once had stop 3 was removed.
 */
async function busy(w: World) {
  const side = served(w);
  const o = await whole(side, ["stop:0", "stop:1", "stop:2"]);
  const s = side.wire("shipper");
  const one = await lock(
    side,
    o,
    { position: 1, attempt: 0 },
    { state: "delivered", picked: 5, delivered: 6 },
  );
  await lock(side, o, { position: 2, attempt: 0 }, { state: "refunded", closed: 7 });
  await side.wait(3);
  await invite(side, o, ["carrier:2"], 2);
  await accept(side, o, "carrier:2", "carrier2b", { round: 2 });
  await lock(side, o, { position: 2, attempt: 1 });
  await side.wait(3);
  await s.pages(o.ref, { full: { revision: 2, box: await locked(`full|${o.ref}`, 3) } });
  const filed = await side.wire("hub").report(o.ref, await report(o, { position: 1, attempt: 0 }, one));
  const secret = random();
  await s.result(o.ref, { digest: tokenDigest(secret), box: await locked("result"), trips: 3 });
  return { side, o, filed, secret };
}
/** The addresses on the waybills, by who holds what. */
const on = (o: Order, ...slots: string[]) => slots.map((slot) => o.at(slot));

test("each company gets its own tries, its own places and nothing that leads to another company", async () => {
  await using w = await world();
  const { o, filed } = await busy(w);
  const usual = (who: Who) => address(who);
  // Which tries each one reads, and every address that its whole answer may hold.
  const own: Partial<
    Record<Who, { tries: string[]; mine: string[]; addresses: string[]; reports: number }>
  > = {
    carrier1: {
      tries: ["1/0"],
      mine: ["carrier:1/1"],
      addresses: on(o, "carrier:1", "stop:0", "stop:1"),
      reports: 1,
    },
    carrier2: {
      tries: ["2/0"],
      mine: ["carrier:2/1"],
      addresses: [usual("carrier2"), ...on(o, "stop:1", "stop:2")],
      reports: 0,
    },
    carrier2b: {
      tries: ["2/1"],
      mine: ["carrier:2/2"],
      addresses: on(o, "carrier:2", "stop:1", "stop:2"),
      reports: 0,
    },
    carrier3: { tries: [], mine: ["carrier:3/1"], addresses: [usual("carrier3")], reports: 0 },
    factory: {
      tries: ["1/0"],
      mine: ["stop:0/1"],
      addresses: [usual("factory"), ...on(o, "carrier:1", "stop:0", "stop:1")],
      reports: 1,
    },
    hub: {
      tries: ["1/0", "2/0", "2/1"],
      mine: ["stop:1/1"],
      addresses: [
        usual("hub"),
        ...on(o, "carrier:1", "carrier:2", "stop:0", "stop:1", "stop:2"),
        usual("carrier2"),
      ],
      reports: 1,
    },
    depot: {
      tries: ["2/0", "2/1"],
      mine: ["stop:2/1"],
      addresses: [usual("depot"), ...on(o, "carrier:2", "stop:1", "stop:2"), usual("carrier2")],
      reports: 0,
    },
    clinic: { tries: [], mine: ["stop:3/1"], addresses: [usual("clinic")], reports: 0 },
  };
  const boxes = await w.query<
    Record<string, string | null>
  >(sql`SELECT slot, round, page_box, reply_box, kept_box
    FROM steed_private_seat WHERE scope = ${w.scope} AND ref = ${o.ref}`);
  for (const [who, want] of Object.entries(own) as [Who, NonNullable<(typeof own)[Who]>][]) {
    const r = await w.get(who, `/private/orders/${o.ref}`);
    const f = r.data as OrderFacts;
    expect([who, f.me, f.role]).toEqual([who, usual(who), "member"]);
    expect([who, f.trips.map((t) => `${t.position}/${t.attempt}`)]).toEqual([who, want.tries]);
    expect([who, f.mine.map((m) => `${m.slot}/${m.round}`)]).toEqual([who, want.mine]);
    expect([who, f.reports?.length]).toEqual([who, want.reports]);
    expect([who, all(r.text, ADDRESS)]).toEqual([who, new Set([usual("shipper"), ...want.addresses])]);
    // Its own three boxes, the report's, and no other box.
    const [place = "", round] = (want.mine[0] ?? "").split("/");
    const row = boxes.find((b) => b.slot === place && Number(b.round) === Number(round));
    const kept = JSON.parse(row?.kept_box ?? "null");
    const allowed = [row?.page_box, row?.reply_box, ...(want.reports ? [filed.box] : [])];
    expect([who, all(r.text, BOX)]).toEqual([who, new Set(allowed.map((box) => `"${box}"`))]);
    expect(f.mine[0]?.kept).toBe(row?.kept_box ?? null);
    if (kept) expect(r.text).toContain(kept.box);
    expect(Object.keys(f).sort()).toEqual([
      "createdAt",
      "expiresAt",
      "ledger",
      "me",
      "mine",
      "ref",
      "reports",
      "revision",
      "role",
      "shipper",
      "trips",
      "updatedAt",
    ]);
    // since and any other question changes nothing for a member.
    for (const path of ["?since=0", "?since=1", "?me=x&shipper=1"])
      expect((await w.get(who, `/private/orders/${o.ref}${path}`)).data).toEqual(r.data);
    // The list says less, never more.
    const board = await w.get(who, "/private/orders");
    expect(all(board.text, BOX)).toEqual(new Set());
    expect([...all(board.text, ADDRESS)].filter((a) => !all(r.text, ADDRESS).has(a))).toEqual([]);
    expect((board.data.orders as OrderFacts[]).map((one) => one.trips)).toEqual([f.trips]);
  }
});

test("the shipper gets every place, every round and every answer, and no key that a company locked", async () => {
  await using w = await world();
  const { o } = await busy(w);
  const r = await w.get("shipper", `/private/orders/${o.ref}`);
  const f = r.data as OrderFacts;
  expect(f.seats?.map((s) => `${s.slot}/${s.round}`)).toEqual([
    "carrier:1/1",
    "carrier:2/1",
    "carrier:2/2",
    "carrier:3/1",
    "stop:0/1",
    "stop:1/1",
    "stop:2/1",
    "stop:3/1",
  ]);
  expect(f.trips.map((t) => `${t.position}/${t.attempt}/${t.state}`)).toEqual([
    "1/0/delivered",
    "2/0/refunded",
    "2/1/open",
  ]);
  expect(f.seats?.every((s) => s.reply !== null)).toBeTrue();
  expect([f.fullRevision, f.reports?.length, f.mine]).toEqual([2, 1, []]);
  const rows = await w.query<{ kept_box: string | null; page_box: string }>(
    sql`SELECT kept_box, page_box FROM steed_private_seat WHERE scope = ${w.scope}`,
  );
  for (const { kept_box, page_box } of rows) {
    expect(r.text).not.toContain(page_box);
    if (kept_box) expect(r.text).not.toContain(JSON.parse(kept_box).box);
  }
  expect(rows.filter((row) => row.kept_box)).toHaveLength(3);
  // The report says which address filed it. Which company that is, the shipper already knows from the place.
  expect(r.text).not.toContain('"company":null');
  expect(Object.keys(f.reports?.[0] ?? {}).sort()).toEqual([
    "attempt",
    "box",
    "createdAt",
    "id",
    "position",
    "signer",
    "waybillId",
  ]);
});

test("a shipper that is also a stop has its place in the list of its own places, and stays the shipper", async () => {
  await using w = await world();
  const side = served(w);
  const o = newOrder();
  await side.wire("shipper").create({ ref: o.ref, read: tokenDigest(o.key) });
  await invite(side, o, ["stop:0", "stop:1"]);
  await accept(side, o, "stop:0", "shipper");
  await accept(side, o, "stop:1", "hub", { signs: Keypair.random() });
  const r = await w.get("shipper", `/private/orders/${o.ref}`);
  expect([r.data.role, r.data.mine.map((m: { slot: string }) => m.slot)]).toEqual([
    "shipper",
    ["stop:0"],
  ]);
  // A company with two places keeps the one that is left.
  await invite(side, o, ["stop:3"]);
  await accept(side, o, "stop:3", "hub", { signs: o.places.get("stop:1")?.signs });
  await side.wire("shipper").uninvite(o.ref, "stop:1", 1);
  const left = await w.get("hub", `/private/orders/${o.ref}`);
  expect(left.data.mine.map((m: { slot: string }) => m.slot)).toEqual(["stop:3"]);
});

test("a stranger, a removed company and an order that is not there all get the same answer", async () => {
  await using w = await world();
  const { side, o } = await busy(w);
  await side.wire("shipper").uninvite(o.ref, "carrier:3", 1);
  const nowhere = newOrder().ref;
  const { ref } = await started(side, "carrier2");
  await side.wire("shipper").uninvite(o.ref, "carrier:2", 1);
  for (const who of ["carrier3", "carrier2"] as Who[]) {
    const foreign = await w.get(who, `/private/orders/${o.ref}`);
    expect(code(foreign)).toEqual(none);
    for (const other of [nowhere, "p1", "%2e%2e", o.ref.toUpperCase(), crypto.randomUUID()])
      expect((await w.get(who, `/private/orders/${other}`)).text).toBe(foreign.text);
    const own = (await w.get(who, "/private/orders")).data.orders.map((f: OrderFacts) => f.ref);
    expect(own).toEqual(who === "carrier2" ? [ref] : []);
  }
});

test("no POST route changes another company's order, for every route there is", async () => {
  await using w = await world();
  const { side, o, filed } = await busy(w);
  const { ref } = o;
  const made = Keypair.random();
  const at = { position: 3, attempt: 0 };
  // A new route fails here until it has a valid body, so it cannot be added without this check.
  const bodies: Record<string, unknown> = {
    "/orders/:ref/delete": {},
    "/orders/:ref/invites": { invites: [await invitation(o, "stop:5")] },
    "/orders/:ref/invites/remove": { slot: "carrier:3", round: 1 },
    "/orders/:ref/pages": {
      seats: [{ slot: "stop:1", round: 1, revision: 9, box: await locked(`seat|${ref}`) }],
    },
    "/orders/:ref/waybill": waybillOf(side, at, termsFor(side, o, at)),
    "/orders/:ref/waybill/remove": at,
    "/orders/:ref/reports": await report(o, { position: 1, attempt: 0 }, filed.waybillId),
    "/orders/:ref/result": { digest: random(), box: await locked("result"), trips: 3 },
  };
  // These name no order in the address. Each has its own test in the shared cases.
  const others = ["/orders", "/invites/accept", "/invites/open", "/names/forget"];
  const routes = [
    ...new Set(
      w.app.routes
        .filter((r) => r.method === "POST" && r.path.startsWith("/api/v1/private/"))
        .map((r) => r.path.replace("/api/v1/private", "")),
    ),
  ];
  expect(routes.filter((r) => !others.includes(r)).sort()).toEqual(Object.keys(bodies).sort());
  const before = (await w.get("shipper", `/private/orders/${ref}`)).data;
  const nowhere = newOrder().ref;
  const member: Who = "clinic";
  await side.wire("shipper").uninvite(ref, "carrier:3", 1);
  const after = (await w.get("shipper", `/private/orders/${ref}`)).data;
  expect(after.revision).toBe(before.revision + 1);
  for (const [route, body] of Object.entries(bodies)) {
    const path = (order: string) => `/private${route.replace(":ref", order)}`;
    // A removed company everywhere. A member too, except for reports, which a member may file.
    for (const who of (route.endsWith("reports") ? ["carrier3"] : ["carrier3", member]) as Who[]) {
      const foreign = await w.post(who, path(ref), body);
      const missing = await w.post(who, path(nowhere), body);
      expect([route, who, ...code(foreign)]).toEqual([route, who, ...none]);
      expect(foreign.text).toBe(missing.text);
    }
    // Whoever it says it is, and with a field too many.
    for (const field of ["me", "company", "shipper", "extra"])
      expect([
        route,
        field,
        ...code(
          await w.post("shipper", path(ref), { ...(body as object), [field]: address("carrier3") }),
        ),
      ]).toEqual([route, field, ...bad]);
    for (const headers of [
      { "x-principal": address("shipper") },
      { "steed-company": address("shipper") },
    ])
      expect(code(await w.post("carrier3", path(ref), body, headers))).toEqual(none);
  }
  const answer = await taking(o, "stop:1", { signs: made, by: address("hub") });
  for (const who of ["clinic", "shipper", "carrier3"] as Who[]) {
    expect(code(await w.post(who, "/private/invites/open", { token: answer.token }))).toEqual(none);
    expect(code(await w.post(who, "/private/invites/accept", answer))).toEqual(none);
  }
  expect((await w.get("shipper", `/private/orders/${ref}`)).data).toEqual(after);
});

test("every private route needs a company, the site's own page and its token", async () => {
  await using w = await world({ signIn: false });
  const { ref } = newOrder();
  const asked = (headers = {}) => [
    w.browser.send("GET", "/private/orders", undefined, 0, headers),
    w.browser.send("GET", `/private/orders/${ref}`, undefined, 0, headers),
    w.browser.send("POST", "/private/orders", { ref, read: random() }, 0, headers),
    w.browser.send("POST", "/private/invites/open", { token: random() }, 0, headers),
    w.browser.send("POST", "/private/names/forget", {}, 0, headers),
  ];
  // A guest of the first version has a session and no company.
  for (const r of await Promise.all(asked())) expect(code(r)).toEqual([403, "NOT_AUTHORIZED"]);
  await w.signIn("shipper");
  const post = (headers: Record<string, string>) =>
    w.post("shipper", "/private/orders", { ref, read: random() }, headers);
  const wrong: Record<string, string>[] = [
    { origin: "https://elsewhere.example" },
    { "x-csrf-token": "x" },
    { "idempotency-key": "" },
    { "content-type": "text/plain" },
  ];
  for (const headers of wrong) expect((await post(headers)).status).toBeGreaterThanOrEqual(400);
  expect((await w.get("shipper", "/private/orders")).data.orders).toEqual([]);
  // Nobody at all.
  const nobody = browser(w.app);
  for (const path of ["/private/orders", `/private/orders/${ref}`])
    expect((await nobody.send("GET", path)).status).toBeGreaterThanOrEqual(400);
  expect(origin).toStartWith("http");
});

test("a full link reads the tries and the reports, and no company behind an address that was made", async () => {
  await using w = await world();
  const { o, filed } = await busy(w);
  const r = await w.read("private/full", { "steed-read": tokenOf(o.key) });
  expect(r.status).toBe(200);
  expect(Object.keys(r.data).sort()).toEqual([
    "box",
    "ledger",
    "ref",
    "reports",
    "revision",
    "trips",
    "updatedAt",
  ]);
  expect(r.data.reports).toEqual([filed]);
  expect(r.data.trips).toHaveLength(3);
  for (const who of ["factory", "hub", "depot", "clinic"] as Who[])
    expect(r.text).not.toContain(address(who));
  const shipped = (await w.get("shipper", `/private/orders/${o.ref}`)).data as OrderFacts;
  expect(r.data.trips).toEqual(shipped.trips);
  expect(r.cookies).toEqual([]);
});

test("a link's reader who guesses learns nothing, and a link of one kind opens no other", async () => {
  await using w = await world();
  const { side, o, secret } = await busy(w);
  await invite(side, o, ["stop:4"]);
  const tokens = [tokenOf(o.key), o.token("stop:4"), tokenOf(secret)];
  const guess = await w.read("private/full", { "steed-read": random() });
  expect(code(guess)).toEqual(none);
  const ways = [
    ["private/full", "steed-read", tokens[0]],
    ["private/invite", "steed-invite", tokens[1]],
    ["private/result", "steed-read", tokens[2]],
  ] as const;
  for (const [path, header, right] of ways) {
    expect((await w.read(path, { [header]: right ?? "" })).status).toBe(200);
    for (const wrong of [
      ...tokens.filter((t) => t !== right),
      random(),
      "",
      "x",
      (right ?? "").toUpperCase(),
    ])
      expect((await w.read(path, { [header]: wrong })).text).toBe(guess.text);
    expect((await w.read(path)).text).toBe(guess.text);
    expect((await w.read(`${path}?token=${right}`)).text).toBe(guess.text);
    // What the server keeps does not open anything either.
    const digest = new Bun.CryptoHasher("sha256").update(right ?? "").digest("hex");
    expect((await w.read(path, { [header]: digest })).text).toBe(guess.text);
  }
  for (const path of ["private", "private/", "private/other", `private/${o.ref}`, "private/full/x"])
    expect((await w.read(path, { "steed-read": tokens[0] ?? "" })).status).toBe(404);
});

test("a raw answer about an invitation says nothing about who took it", async () => {
  await using w = await world();
  const { o } = await busy(w);
  for (const [slot] of EVERYBODY) {
    const r = await w.read("private/invite", { "steed-invite": o.token(slot) });
    expect([slot, r.text]).toEqual([slot, '{"accepted":true}']);
  }
});

test("answers about private orders are kept in no cache and send no address on", async () => {
  await using w = await world();
  const { o } = await busy(w);
  for (const [path, headers] of [
    ["/api/v1/public/shipments/private/full", { "steed-read": tokenOf(o.key) }],
    ["/api/v1/private/orders", {}],
  ] as const) {
    const r = await w.app.request(path, { headers: { origin, ...headers } });
    expect(r.headers.get("cache-control")).toContain("no-store");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
  }
});

test("the body has to be exactly right, box by box", async () => {
  await using w = await world();
  const side = served(w);
  const o = await whole(side);
  const box = await locked(`seat|${o.ref}`);
  const page = (change: object) =>
    w.post("shipper", `/private/orders/${o.ref}/pages`, {
      seats: [{ slot: "stop:1", round: 1, revision: 2, box, ...change }],
    });
  for (const change of [
    { box: box.slice(0, -1) },
    { box: `${box}A` },
    { box: `B${box.slice(1)}` },
    { box: `Ag${box.slice(2)}` },
    { box: `${box.slice(0, -1)}=` },
    { box: `${box.slice(0, -1)}\n` },
    { box: "" },
    { box: null },
    { box: await locked(`full|${o.ref}`, 21) },
    { slot: "stop:7" },
    { slot: "carrier:0" },
    { slot: "stop:1 " },
    { round: 0 },
    { round: 61 },
    { round: 1.5 },
    { round: "1" },
    { revision: 0 },
    { revision: 1_000_001 },
  ])
    expect([change, ...code(await page(change))]).toEqual([change, ...bad]);
  expect((await page({ box: await locked(`seat|${o.ref}`, 20) })).status).toBe(200);
  const at = { position: 1, attempt: 0 };
  const right = waybillOf(side, at, termsFor(side, o, at));
  for (const change of [
    { position: 0 },
    { position: 7 },
    { attempt: 5 },
    { attempt: -1 },
    { waybillId: "ab" },
    { waybillId: right.waybillId.toUpperCase() },
    { carrier: "me" },
    { giver: `${right.giver}A` },
  ])
    expect(
      code(await w.post("shipper", `/private/orders/${o.ref}/waybill`, { ...right, ...change })),
    ).toEqual(bad);
  for (const wrong of [{ ref: o.key }, { ref: "p" }, { read: "x" }, { read: random().toUpperCase() }])
    expect(
      code(
        await w.post("shipper", "/private/orders", { ref: newOrder().ref, read: random(), ...wrong }),
      ),
    ).toEqual(bad);
  for (const since of ["x", "-1", "1.5", "1e3", "9999999999999"])
    expect(code(await w.get("shipper", `/private/orders/${o.ref}?since=${since}`))).toEqual(bad);
  // A report and a locked key always have their whole length, so that it says nothing.
  const id = await lock(side, o, at);
  await side.wait(3);
  const words = await report(o, at, id);
  const short = { ...words, box: await locked(`seat|${o.ref}`, 4) };
  expect(code(await w.post("hub", `/private/orders/${o.ref}/reports`, short))).toEqual(bad);
  expect((await w.post("hub", `/private/orders/${o.ref}/reports`, words)).status).toBe(201);
  expect((await keptKey(o)).length).toBeLessThan(2000);
});

test("a company's older name goes, unless an older order still needs it", async () => {
  await using w = await world();
  const forget = (who: Who) => w.post(who, "/private/names/forget");
  const named = async () =>
    (
      await w.query<{ address: string }>(
        sql`SELECT address FROM steed_ship_company WHERE scope = ${w.scope} ORDER BY address`,
      )
    ).map((row) => row.address);
  for (const who of PEOPLE) await w.post(who, "/company", { name: `Name of ${who}` });
  expect((await forget("carrier1")).data).toEqual({ me: address("carrier1"), kept: false });
  expect(await named()).not.toContain(address("carrier1"));
  expect((await w.get("carrier1", "/company")).data.name).toBeNull();
  // Without a name there is nothing to do.
  expect((await forget("carrier1")).data.kept).toBeFalse();
  const { id } = await create(w);
  const [token] = await ask(w, id, [["stop:1", "hub"]]);
  await w.post("hub", "/invites/accept", { token });
  for (const who of ["shipper", "hub"] as Who[]) {
    expect((await forget(who)).data).toEqual({ me: address(who), kept: true });
    expect(await named()).toContain(address(who));
  }
  await w.query(
    sql`UPDATE steed_ship_invite SET accepted_by = NULL, accepted_at = NULL WHERE scope = ${w.scope}`,
  );
  await w.query(sql`UPDATE steed_ship_trip SET carrier = NULL, giver = NULL, receiver = ${address("depot")}
    WHERE scope = ${w.scope} AND position = 1`);
  expect((await forget("depot")).data.kept).toBeTrue();
  expect((await forget("clinic")).data.kept).toBeFalse();
});
