// The checks on what stands in a view: whose address it is, and which reports count.
import { expect, test } from "bun:test";
import { hashParts } from "@steed/schema";
import { sealBox } from "@steed/sdk/private";
import type { OrderFacts, PagePlace, PageTrip, ReportFacts } from "@steed/sdk/private-wire";
import { type ReportFields, reportText } from "@steed/sdk/shipment";
import { packStatement, REPORT_TAG, statementChallenge } from "@steed/sdk/statement";
import { STOP_ADDRESS_TAG, stopAddressText } from "@steed/sdk/stop-address";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { type Owns, openView, type Shown } from "./view";

const NOW = 1_800_000_000;
const HOLE = "0".repeat(64);
const [shipper, carrier, clinic] = [Keypair.random(), Keypair.random(), Keypair.random()];
const company = StrKey.encodeContract(Buffer.alloc(32, 7));
const ref = `p${"1a".repeat(16)}`;
const [waybillId, key] = ["ab".repeat(32), "4b".repeat(32)];
const url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const sha = (bytes: Uint8Array | string) =>
  new Uint8Array(new Bun.CryptoHasher("sha256").update(bytes).digest());

/** One passkey. ruleId is the rule on the company's account that it signs under. */
async function passkey(ruleId = 1) {
  const curve = { name: "ECDSA", namedCurve: "P-256" };
  const pair = (await crypto.subtle.generateKey(curve, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  const credentialId = url(crypto.getRandomValues(new Uint8Array(32)));
  return async (text: string, tag = REPORT_TAG) => {
    const client = Buffer.from(
      JSON.stringify({
        type: "webauthn.get",
        challenge: url(await statementChallenge(text, tag)),
        origin: "https://steed.example",
        crossOrigin: false,
      }),
    );
    const data = Buffer.concat([sha("steed.example"), Buffer.of(5), Buffer.alloc(4)]);
    const signature = new Uint8Array(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        pair.privateKey,
        Buffer.concat([data, sha(client)]),
      ),
    );
    const parts = { authenticatorData: url(data), clientDataJSON: url(client), signature };
    return packStatement({ credentialId, publicKey, ruleId, ...parts });
  };
}
const terms = {
  ...{ pickupFee: "1", deliveryFee: "2", bonus: "3" },
  ...{ pickupBy: NOW + 60, deliverBy: NOW + 600, proveSecs: 600 },
};
const named = (address: string) => ({ address, name: "Somebody" });
const trip: PageTrip = {
  ...{ position: 1, attempt: 0, live: true, mode: "truck", from: "stop", terms, waybillId },
  carrier: named(carrier.publicKey()),
  giver: named(clinic.publicKey()),
  receiver: named(company),
};
const places: PagePlace[] = [
  { position: 0, name: "Factory", place: "", company: named(clinic.publicKey()) },
  { position: 1, name: "Clinic", place: "", company: named(company) },
];
const shown: Shown = {
  ...{ ref, me: shipper.publicKey(), shipper: named(shipper.publicKey()), number: "204", goods: [] },
  ...{ tripCount: 1, revision: 1, places, trips: [trip] },
  reportKey: (t) => (t.position === 1 && t.attempt === 0 ? key : undefined),
};
const facts = (reports: ReportFacts[] = []): OrderFacts => ({
  ...{ me: shipper.publicKey(), ref, role: "shipper", shipper: shipper.publicKey(), revision: 1 },
  trips: [
    {
      ...{ position: 1, attempt: 0, waybillId, registeredAt: NOW, state: "delivered", terms },
      ...{ carrier: carrier.publicKey(), giver: clinic.publicKey(), receiver: company },
      ...{ logger: HOLE, root: null, pickedAt: NOW, deliveredAt: NOW, closedAt: 0 },
      ...{ seenLedger: 1, seenAt: NOW },
    },
  ],
  ledger: { stale: false, reason: null, ledger: 1, at: NOW },
  ...{ createdAt: NOW, updatedAt: NOW, expiresAt: NOW + 1, mine: [], reports },
});
type Filed = {
  fields?: Partial<ReportFields>;
  note?: string;
  about?: string;
  facts?: Partial<ReportFacts>;
  sign?(text: string): Promise<string>;
};
/** A report as the server has it. */
async function filed(sign: (text: string) => Promise<string>, given: Filed = {}): Promise<ReportFacts> {
  const { note = "", fields } = given;
  const text = reportText({
    ...{ waybill: waybillId, stop: company, role: "receiver", expected: 9, counted: 8 },
    ...{ condition: "intact", time: NOW },
    note: note ? hashParts("", new TextEncoder().encode(note)) : HOLE,
    ...fields,
  });
  const about = given.about ?? `report|${ref}|1|0|${waybillId}`;
  const inside = { v: 1, text, signature: await (given.sign ?? sign)(text), note };
  return {
    ...{ id: "cd".repeat(32), position: 1, attempt: 0, waybillId, signer: company },
    ...{ box: await sealBox(key, about, inside), createdAt: NOW + 5 },
    ...given.facts,
  };
}
const see = async (reports: ReportFacts[], owns: Owns = async () => "yes") => {
  const view = await openView(shown, facts(reports), "shipper", { owns });
  return [view?.reports.length, view?.badReports];
};

test("a report counts when its stop signed it, for this waybill, in its own role and at that time", async () => {
  const sign = await passkey();
  const good = await filed(sign, { note: "Wet." });
  const view = await openView(shown, facts([good]), "shipper", { owns: async () => "yes" });
  expect(view?.reports).toMatchObject([
    { id: good.id, waybillId, signer: named(company), note: "Wet.", createdAt: NOW + 5 },
  ]);
  expect(view?.badReports).toBeUndefined();
  const stranger = await passkey();
  const other = Keypair.random();
  const raw = async (text: string) => Buffer.from(other.signMessage(text)).toString("base64");
  const bad: [string, Filed][] = [
    ["another waybill in the words", { fields: { waybill: "ef".repeat(32) } }],
    ["another role", { fields: { role: "giver" } }],
    ["a stop that is not on the waybill", { fields: { stop: other.publicKey() }, sign: raw }],
    ["another signer beside it", { facts: { signer: clinic.publicKey() } }],
    ["a time long before it was filed", { fields: { time: NOW - 700 } }],
    ["a time long after it was filed", { fields: { time: NOW + 700 } }],
    ["a note that was not signed", { fields: { note: "ee".repeat(32) }, note: "Dry." }],
    ["a note that was left out", { fields: { note: "ee".repeat(32) } }],
    ["the words of another report", { sign: () => sign("Another text") }],
    ["a signature of another kind", { sign: raw }],
    ["a signature for an address", { sign: (text) => sign(text, STOP_ADDRESS_TAG) }],
    ["a box of another order", { about: `report|p${"2b".repeat(16)}|1|0|${waybillId}` }],
    ["a box of another try", { about: `report|${ref}|1|1|${waybillId}` }],
    ["a try that this reader does not have", { facts: { attempt: 1 } }],
    ["another waybill beside it", { facts: { waybillId: "ef".repeat(32) } }],
    ["no box at all", { facts: { box: "words" } }],
  ];
  for (const [title, given] of bad)
    expect([title, await see([await filed(sign, given)])]).toEqual([
      title,
      [0, [{ position: 1, count: 1, unread: 0 }]],
    ]);
  // Whether a passkey is the company's, only Stellar can say.
  expect(await see([await filed(stranger)], async () => "no")).toEqual([
    0,
    [{ position: 1, count: 1, unread: 0 }],
  ]);
});

test("a yes about a passkey is remembered for that very passkey, and nothing else is", async () => {
  const [sign, other] = [await passkey(), await passkey()];
  const report = await filed(sign);
  let asked = 0;
  const say =
    (answer: "yes" | "no" | "silent"): Owns =>
    async () => {
      asked++;
      return answer;
    };
  // Silence is not a no. It is asked again, and so is a no.
  expect(await see([report], say("silent"))).toEqual([0, [{ position: 1, count: 0, unread: 1 }]]);
  const down: Owns = async () => {
    asked++;
    throw Error("Down");
  };
  expect(await see([report], down)).toEqual([0, [{ position: 1, count: 0, unread: 1 }]]);
  expect(await see([report], say("no"))).toEqual([0, [{ position: 1, count: 1, unread: 0 }]]);
  expect(await see([report], say("yes"))).toEqual([1, undefined]);
  expect(asked).toBe(4);
  expect(await see([report], say("no"))).toEqual([1, undefined]);
  expect(asked).toBe(4);
  // Another passkey of the same company is another question, and so is the same one under another rule.
  expect((await see([await filed(other)], say("no")))[0]).toBe(0);
  expect(asked).toBe(5);
  const mixed = await see([report, await filed(other)], say("silent"));
  expect(mixed).toEqual([1, [{ position: 1, count: 0, unread: 1 }]]);
});

test("a company with a passkey signs for its address with a prompt for exactly those words", async () => {
  const sign = await passkey();
  const made = Keypair.random();
  const words = { round: 1, company, name: "Clinic", address: made.publicKey() };
  const text = stopAddressText({ ref, slot: "stop:1" }, words);
  const byAddress = Buffer.from(made.signMessage(text)).toString("base64");
  const at = (byCompany: string, position = 1): Shown => ({
    ...shown,
    trips: [],
    places: places.map((p) =>
      p.position === position
        ? {
            ...p,
            company: { address: words.address, name: "Clinic" },
            statement: { ...words, byCompany, byAddress },
          }
        : p,
    ),
  });
  const see = (one: Shown) => openView(one, facts(), "shipper", { owns: async () => "yes" });
  const good = await sign(text, STOP_ADDRESS_TAG);
  expect((await see(at(good)))?.stops[1]?.company).toEqual({
    ...{ address: words.address, name: "Clinic", usual: company },
    statement: { ...words, byCompany: good, byAddress },
  });
  // Nothing of the order is shown beside an address that is not signed for.
  expect(await see(at(await sign(text)))).toBeNull();
  expect(await see(at(await sign(`${text} `, STOP_ADDRESS_TAG)))).toBeNull();
  // At another stop the same words say nothing, also right after they were good at theirs.
  expect(await see(at(good, 0))).toBeNull();
});

test("amounts come from the plan until the ledger has the waybill, and a difference stands beside them", async () => {
  const say = async (change: Partial<OrderFacts["trips"][number]>) => {
    const { trips, ...rest } = facts();
    const all = { ...rest, trips: trips.map((t) => ({ ...t, ...change })) };
    return (await openView(shown, all, "shipper", { owns: async () => "yes" }))?.trips[0];
  };
  const other = { ...terms, deliveryFee: "9" };
  expect(await say({ state: null, terms: other })).toMatchObject({ status: "waiting", terms });
  expect((await say({ state: null, terms: other }))?.planned).toBeUndefined();
  expect(await say({ terms: other })).toMatchObject({
    status: "delivered",
    terms: other,
    planned: terms,
  });
  expect(await say({ waybillId: "ef".repeat(32), terms: other })).toMatchObject({
    ...{ status: "planned", waybillId: null, terms },
  });
});
