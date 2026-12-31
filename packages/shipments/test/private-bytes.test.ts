// Every byte of a private order that leaves the browser, and every row that the server has of it afterwards. The pages'
// own client writes, fills, locks, counts and shares an order over the real server. None of its words, keys and prices
// may be found on the way or in the database, however they are written down.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  browserAnswer,
  deviceKeys,
  openBox,
  pageKey,
  readPart,
  replyKey,
  reportKey,
  resultSecret,
  seatSecret,
} from "@steed/sdk/private";
import { encodeLink, orderHash, type ShipmentLink } from "@steed/sdk/shipment";
import type { Draft, Shipment, Trip } from "@steed/sdk/shipment-wire";
import { keySigner } from "@steed/sdk/waybill";
import { WAYBILL_PIN } from "@steed/sdk/waybill-types";
import { origin } from "../../../apps/api/test/browser.ts";
import { type Held, seedFor, wholeId } from "../../../apps/web/lib/ship/agreed.ts";
import { shipClient } from "../../../apps/web/lib/ship/client.ts";
import { planAgain } from "../../../apps/web/lib/ship/office.ts";
import { browserShelf, type Taken } from "../../../apps/web/lib/ship/private/book.ts";
import { ON } from "../../../apps/web/lib/ship/private/on.ts";
import { seatIn } from "../../../apps/web/lib/ship/private/stop.ts";
import { DRAFT, SEATS } from "../../../apps/web/lib/ship/sample.ts";
import { change } from "../../../apps/web/lib/ship/store.ts";
import type { Seat } from "../../../apps/web/lib/ship/types.ts";
import { type Browser, count, deskChain, deskOf, press, seatOf } from "./private-desk.ts";
import { DAY, EVERYBODY, fault, served } from "./private-world.ts";
import { found, utf8 } from "./shapes.ts";
import { address, sql, vectors, type Who, type World, world } from "./world.ts";

const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const { stops } = ON;
beforeAll(() => {
  Object.assign(ON, { stops: true });
  const kept = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
      removeItem: (key: string) => void kept.delete(key),
    },
  });
});
afterAll(() => {
  Object.assign(ON, { stops });
  if (before) Object.defineProperty(globalThis, "localStorage", before);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

/** Everything in the database, as text. */
async function rows(w: World): Promise<string> {
  const names = w.place.postgresUrl
    ? sql`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public'`
    : sql`SELECT name FROM sqlite_master WHERE type = 'table'`;
  const tables = (await w.query<{ name: string }>(names)).map((t) => t.name);
  expect(tables).toEqual(expect.arrayContaining(["steed_private_order", "steed_private_seat"]));
  const all: string[] = [];
  for (const name of tables)
    for (const row of await w.query(sql`SELECT * FROM ${sql.identifier(name)}`))
      for (const value of Object.values(row))
        if (value instanceof Uint8Array) {
          const bytes = Buffer.from(value);
          all.push(bytes.toString("hex"), bytes.toString("base64"), bytes.toString("utf8"));
        } else
          all.push(
            typeof value === "string"
              ? value
              : JSON.stringify(value, (_, v) => (typeof v === "bigint" ? String(v) : v)),
          );
  return all.join("\n");
}

test("the search finds a word and a key in every shape", () => {
  const [word, key] = ["Zwerg-Impfstoff 7 °C", "0f1e2d3c4b5a69788796a5b4c3d2e1f0".repeat(2)];
  const secrets = new Map([["it", word]]);
  const raw = Buffer.from(key, "hex");
  for (const lead of ["", "a", "ab", "abc"]) {
    const inside = Buffer.from(`${lead}${word}xyz`);
    for (const text of [
      inside.toString(),
      inside.toString("hex"),
      inside.toString("base64"),
      inside.toString("base64url"),
    ])
      expect([lead, text, found(secrets, text).length]).toEqual([lead, text, 1]);
    const bytes = Buffer.concat([Buffer.from(lead), raw, Buffer.from("xyz")]);
    for (const text of [bytes.toString("hex"), bytes.toString("base64"), bytes.toString("base64url")])
      expect([lead, text, found(new Map([["it", key]]), text).length]).toEqual([lead, text, 1]);
  }
  expect(found(secrets, JSON.stringify({ a: word }))).toHaveLength(1);
  expect(found(secrets, "Zwerg-Impfstoff 7")).toEqual([]);
});

test("nothing of a private order leaves the browser as it is, and nothing of it is in the database", async () => {
  await using w = await world({ signIn: false });
  // What left the browser, whoever asked.
  const sent: string[] = [];
  const jar = new Map<string, string>();
  const client = shipClient({
    async fetch(path, init) {
      const headers = new Headers(init.headers);
      headers.set("origin", origin);
      if (init.credentials !== "omit" && jar.size)
        headers.set("cookie", [...jar].map((pair) => pair.join("=")).join("; "));
      sent.push(
        `${init.method} ${path}`,
        ...[...headers].map((h) => h.join(": ")),
        String(init.body ?? ""),
      );
      const answer = await w.app.request(path, { method: init.method, headers, body: init.body });
      for (const line of answer.headers.getSetCookie()) {
        const [name = "", value = ""] = (line.split(";")[0] ?? "").split("=");
        jar.set(name, value);
      }
      return answer;
    },
    origin: () => origin,
    wait: async () => {},
    own: () => true,
  });
  const side = served(w, []);
  const of = (who: Who): Browser => ({
    ...{ who, shelf: browserShelf, asked: [] },
    api: client.shipApi(seatOf(who)),
  });

  const secrets = new Map<string, string>();
  const word = (what: string, text: string) => {
    secrets.set(what, text);
    return text;
  };
  const price = (n: number) => String(7_310_000_000 + n * 1_234_567);
  const prices = new Map<string, string>();
  const paid = (what: string, n: number) => {
    prices.set(what, price(n));
    return price(n);
  };
  const order: Draft = {
    orderFile: JSON.stringify({
      ...{ v: 1, number: word("the number", "ZQ-7713-204") },
      goods: [
        {
          name: word("the goods", "Zirbelfrost serum"),
          quantity: 731,
          unit: word("the unit", "Ampullen-Q"),
        },
      ],
      ...{ deliverTo: word("the address", "Quellgasse 77, Zwickau"), needBy: "2027-01-15T09:00:00Z" },
      note: word("the note", "Kühl halten, Zündholz weg"),
    }),
    stops: DRAFT.stops.map((_, n) => ({
      name: word(`the name of stop ${n}`, `Zwinger Halle ${n}`),
      place: word(`the place of stop ${n}`, `Querstrasse ${n} b`),
    })),
    trips: DRAFT.trips.map((t, n) => ({
      ...t,
      pickupFee: paid(`the pickup fee of trip ${n + 1}`, 10 * n + 1),
      deliveryFee: paid(`the delivery fee of trip ${n + 1}`, 10 * n + 2),
      bonus: paid(`the bonus of trip ${n + 1}`, 10 * n + 3),
    })),
  };

  // The browser made its companies, so each stop can make an address for the order.
  change((store) => {
    store.companies = SEATS.map(({ key: who }, n) => ({
      ...{ seat: (n + 1) as Seat["n"], secret: vectors.parties[who as Who].seed },
    })) as never;
  });
  // Every company names itself. The shipper writes the order, changes its plan and invites everybody.
  const shipper = of("shipper");
  for (const { key } of SEATS)
    await of(key as Who).api.nameCompany(word(`the name of ${key}`, `Zacke ${key} Handelshaus`));
  const { id } = await shipper.api.create(order, "a press on Write");
  const wrote = JSON.parse(order.orderFile);
  const changed = JSON.stringify({ ...wrote, note: word("the second note", "Jetzt mit Quarzsand") });
  await shipper.api.savePlan(id, 0, { ...order, orderFile: changed });
  const invited = async (slots: readonly (readonly [string, Who])[]) => {
    const links = await shipper.api.invite(
      id,
      slots.map(([slot, who]) => ({ slot, label: word(`the label of ${slot}`, `Zettel an ${who}`) })),
    );
    for (const { slot, token } of links) word(`the link of ${slot}`, token);
    return new Map(links.map(({ slot, token }) => [slot, token]));
  };
  const links = await invited(EVERYBODY);
  for (const [slot, who] of EVERYBODY) {
    const token = links.get(slot) as string;
    expect((await client.publicApi.preview(token)).shipper.name).toBe("Zacke shipper Handelshaus");
    await of(who).api.accept(token, slot.startsWith("stop:") ? "made" : "usual");
    expect(await fault(client.publicApi.preview(token))).toBe("409 ACCEPTED");
  }
  // One company leaves, and comes back by another link.
  await shipper.api.removeInvite(id, "carrier:3");
  expect(await fault(of("carrier3").api.get(id))).toBe("404 NOT_FOUND");
  const again = await invited([["carrier:3", "carrier3"]]);
  await of("carrier3").api.accept(again.get("carrier:3") as string);
  // A draft that is deleted, and one page of the list for each company.
  const { id: draft } = await shipper.api.create(order, "another press");
  await shipper.api.remove(draft);
  for (const { key } of SEATS) await of(key as Who).api.list();

  // A lock is sent and never arrives. A day later its trip is planned once more, for the same money.
  const ledger = deskChain(side);
  const desk = deskOf(shipper, ledger);
  const before = await shipper.api.get(id);
  const sealed = wholeId(before, before.key as string, address("shipper")) as string;
  desk.sealed.keep(id, sealed, order.stops.length);
  await shipper.api.link(id, 1, 0, "1".repeat(64));
  w.wait(DAY);
  await shipper.api.saveTrip(id, 1, {
    ...{ attempt: 0, terms: (before.trips[0] as Trip).terms, newCarrier: false, giver: "stop" },
  });
  expect(sent.some((line) => line.endsWith("/waybill/remove"))).toBe(true);

  // Until the lock the server has never seen a price.
  const plan = await shipper.api.get(id);
  expect(plan.stops.map((s) => s.name)).toEqual(order.stops.map((s) => s.name));
  expect(found(prices, sent.join("\n"))).toEqual([]);
  expect(found(prices, await rows(w))).toEqual([]);

  expect(await press(desk, plan)).toMatchObject({ answer: { kind: "ok" }, locked: [1, 2, 3] });
  const live = (s: Shipment, position: number) =>
    s.trips.find((t) => t.live && t.position === position) as Trip;
  // Trip 1 is carried and counted.
  w.wait(5);
  const first = live(await shipper.api.get(id), 1).waybillId as string;
  w.chain.set(first, { state: "moving", picked: w.now() });
  w.wait(5);
  w.chain.set(first, { state: "delivered", delivered: w.now() });
  w.wait(5);
  /** A count under the address that the stop made for this order. */
  const counted = async (who: Who, waybill: string, given: Parameters<typeof count>[3]) => {
    const { signer } = seatIn(seatOf(who), id);
    expect(signer.address).not.toBe(address(who));
    const it = await count(side, who, waybill, { stop: signer.address, ...given });
    return { ...it, signature: await signer.message(it.text) };
  };
  const said = await counted("hub", first, {
    note: word("the note of a count", "Zwei Ampullen zerbrochen"),
  });
  await of("hub").api.report(id, said);
  word("the text of a count", said.text);
  word("the signature of a count", said.signature);
  // Trip 2 runs out, and somebody else carries it for another price.
  const second = live(await shipper.api.get(id), 2).waybillId as string;
  w.chain.set(second, { state: "moving", picked: w.now() });
  w.wait(DAY);
  w.chain.set(second, { state: "refunded", closed: w.now() });
  w.wait(5);
  const late = await shipper.api.get(id);
  const dearer = new Map([["the bonus of the second try", price(77)]]);
  const terms = { ...live(late, 2).terms, bonus: price(77), pickupBy: 900, deliverBy: 1800 };
  await planAgain(desk, id, late, live(late, 2), { ...terms, carrier: { label: "Zettel" } });
  const spare = await invited([["carrier:2", "carrier2b"]]);
  await of("carrier2b").api.accept(spare.get("carrier:2") as string);
  const replanned = await shipper.api.get(id);
  expect(found(dearer, `${sent.join("\n")}${await rows(w)}`)).toEqual([]);
  expect(await press(desk, replanned)).toMatchObject({ answer: { kind: "ok" }, locked: [2] });
  w.wait(5);
  // The next stop refuses the box that the second carrier brings.
  const third = live(await shipper.api.get(id), 2).waybillId as string;
  w.chain.set(third, { state: "moving", picked: w.now() });
  w.wait(5);
  const no = await counted("depot", third, {
    ...{ condition: "refused", counted: 0, note: word("the note of a refusal", "Zerquetschte Kiste") },
  });
  await of("depot").api.report(id, no);
  word("the text of a refusal", no.text);
  word("the signature of a refusal", no.signature);
  expect((await shipper.api.get(id)).reports.map((r) => r.note)).toEqual([said.note, no.note]);
  for (const who of ["shipper", ...EVERYBODY.map(([, who]) => who), "carrier2b"] as Who[]) {
    const seen = await of(who).api.get(id);
    expect([who, seen.privacy, seen.badReports]).toEqual([who, "open", undefined]);
  }

  // Shared: the full link and the result link, each opened by somebody without a company.
  const whole = await shipper.api.get(id);
  const { key, box } = browserShelf.held(id) as Held;
  const signs = (who: Who) => seatIn(seatOf(who), id).signer.address;
  const link: ShipmentLink = {
    ...{ contract: WAYBILL_PIN.contract, key, private: true, waybillIds: [first] },
    ...{ sponsor: address("shipper"), origin: signs("factory"), destination: signs("clinic") },
    orderHash: orderHash(utf8(whole.orderFile as string)),
  };
  expect((await client.publicApi.full(link)).stops.map((s) => s.name)).toEqual(
    order.stops.map((s) => s.name),
  );
  const part = (await shipper.api.shareResult?.(id)) as string;
  const result = await client.publicApi.result(readPart("r1", part) as string);
  expect(result).toEqual({
    ...{ v: 1, outcome: "open", goods: whole.goods, shipper: "Zacke shipper Handelshaus" },
    to: { name: order.stops[3]?.name as string, place: order.stops[3]?.place as string },
  });
  for (const { key: who } of SEATS) await client.signOut(seatOf(who as Who).n);

  // The words of the order, its links, and every key that opens or signs something of it.
  for (const { key: who } of SEATS) word(`the key of ${who}`, vectors.parties[who as Who].seed);
  for (const [slot, who] of EVERYBODY.filter(([slot]) => slot.startsWith("stop:"))) {
    const { kept, address: made } = (browserShelf.book().taken[id] ?? []).find(
      (t) => t.slot === slot,
    ) as Taken;
    const { mark, kept: opens } = deviceKeys(browserAnswer(vectors.parties[who].seed, `stop|${id}`));
    const about = `kept|${id}|${address(who)}|${mark}`;
    const { seed, seat } = (await openBox(opens, about, kept?.box as string)) as {
      seed: string;
      seat: string;
    };
    expect([keySigner(seed).address, seat]).toEqual([
      made,
      readPart("i2", links.get(slot) as string) as string,
    ]);
    word(`the key of the address made at ${slot}`, seed);
    word(`what opens it at ${slot}`, opens);
  }
  word("the full link", encodeLink(link));
  word("the result link", part);
  word("R", box);
  word("F", key);
  word("Q", resultSecret(box));
  word("P", pageKey(resultSecret(box)));
  for (const slot of EVERYBODY.map(([slot]) => slot))
    for (const round of [1, 2, 3]) {
      const secret = seatSecret(box, slot, round);
      word(`S of ${slot}, ${round}`, secret);
      word(`the page key of ${slot}, ${round}`, pageKey(secret));
      word(`the reply key of ${slot}, ${round}`, replyKey(secret));
    }
  for (const t of whole.trips) {
    word(`the report key of ${t.position}, ${t.attempt}`, reportKey(key, t.position, t.attempt));
    word(
      `the seed of ${t.position}, ${t.attempt}`,
      seedFor(box, t, t.carrier?.address as string, null) as string,
    );
  }
  expect(secrets.size).toBeGreaterThan(90);
  expect(sent.length).toBeGreaterThan(500);
  expect(found(secrets, sent.join("\n"))).toEqual([]);
  // Of the routes for orders that a server can read, only the list was asked for.
  const posts = (path: string) =>
    sent.filter((line) => line.startsWith(`POST ${origin}/api/v1/${path}`));
  expect(["shipments", "invites", "company"].flatMap(posts)).toEqual([]);
  expect(posts("private/orders").length).toBeGreaterThan(5);
  const kept = await rows(w);
  expect(found(secrets, kept)).toEqual([]);
  // The search looked in the right place: what the server may know is there.
  for (const known of [id, first, address("hub")]) {
    expect(sent.join("\n")).toContain(known);
    expect(kept).toContain(known);
  }
});
