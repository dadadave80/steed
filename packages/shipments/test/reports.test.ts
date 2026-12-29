import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { type ReportFields, reportText } from "@steed/sdk/shipment";
import type { Report, Shipment, Trip } from "@steed/sdk/shipment-wire";
import { Keypair } from "@stellar/stellar-sdk";
import { termsOf } from "./ledger.ts";
import {
  address,
  create,
  DRAFT,
  fill,
  pair,
  planned,
  sql,
  type Who,
  type World,
  world,
} from "./world.ts";

const code = (r: { status: number; data: { error?: { code: string } } | null }) => [
  r.status,
  r.data?.error?.code,
];
const invalid = [422, "INVALID_PROOF"];
const none = "0".repeat(64);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const sign = (text: string, who: Who, note = "") => ({
  text,
  signature: Buffer.from(pair(who).signMessage(text)).toString("base64"),
  note,
});

/** Trip 1 on the ledger and delivered. Its receiver is the hub. */
async function delivered(w: World) {
  const s = await planned(w);
  const trip = s.trips[0] as Trip;
  const waybill = w.chain.open(termsOf(s, trip));
  await w.post("shipper", `/shipments/${s.id}/trips/1/waybill`, { attempt: 0, waybillId: waybill });
  w.chain.set(waybill, { state: "delivered", picked: w.now(), delivered: w.now() });
  w.wait(3);
  const fields: ReportFields = {
    waybill,
    stop: address("hub"),
    role: "receiver",
    expected: 400,
    counted: 380,
    condition: "opened",
    note: none,
    time: w.now(),
  };
  return { s, waybill, fields, url: `/shipments/${s.id}/reports` };
}

test("18 · each condition is accepted, and any altered field is refused", async () => {
  await using w = await world();
  const { s, fields, url } = await delivered(w);
  const good = sign(reportText(fields), "hub");
  const change: Record<keyof ReportFields, [string, string]> = {
    waybill: [fields.waybill, "ab".repeat(32)],
    stop: [fields.stop, address("depot")],
    role: ["Role receiver", "Role giver"],
    expected: ["Expected 400", "Expected 401"],
    counted: ["Counted 380", "Counted 400"],
    condition: ["Condition opened", "Condition intact"],
    note: [none, "ab".repeat(32)],
    time: ["2027", "2028"],
  };
  for (const [from, to] of [
    ...Object.values(change),
    ["Steed stop report 1", "Steed stop report 2"],
    ["Condition opened", "Condition lost"],
    ["\n", "\r\n"],
  ] as const) {
    const text = good.text.replace(from, to);
    expect(text).not.toBe(good.text);
    expect([from, ...code(await w.post("hub", url, { ...good, text }))]).toEqual([from, ...invalid]);
  }
  // Signed by the stop itself, and still not true or not a report.
  for (const text of [
    reportText({ ...fields, role: "giver" }),
    reportText({ ...fields, note: "ab".repeat(32) }),
    reportText({ ...fields, time: w.now() + 601 }),
    reportText({ ...fields, time: w.now() - 601 }),
    good.text.replace("Condition opened", "Condition lost"),
    `${good.text}\n`,
  ])
    expect([text, ...code(await w.post("hub", url, sign(text, "hub")))]).toEqual([text, ...invalid]);
  expect(code(await w.post("hub", url, { ...good, note: "not the signed one" }))).toEqual(invalid);
  expect((await w.get("hub", `/shipments/${s.id}`)).data.reports).toEqual([]);
  const words = ["intact", "opened", "damaged", "missing"] as const;
  for (const condition of words)
    expect((await w.post("hub", url, sign(reportText({ ...fields, condition }), "hub"))).status).toBe(
      201,
    );
  // The giver counts too, and there the fifth word is used.
  const refused = reportText({
    ...fields,
    stop: address("factory"),
    role: "giver",
    condition: "refused",
  });
  expect((await w.post("factory", url, sign(refused, "factory"))).status).toBe(201);
});

test("19 · a real report with another waybill, or sent into another shipment, is refused", async () => {
  await using w = await world();
  const { fields, url } = await delivered(w);
  const good = sign(reportText(fields), "hub");
  const mismatch = [409, "SOURCE_MISMATCH"];
  expect(
    code(await w.post("hub", url, sign(reportText({ ...fields, waybill: "ab".repeat(32) }), "hub"))),
  ).toEqual(mismatch);
  const other = await create(w, "shipper", DRAFT);
  await fill(w, other.id, [["stop:1", "hub"]]);
  expect(code(await w.post("hub", `/shipments/${other.id}/reports`, good))).toEqual(mismatch);
});

test("a report on a waybill nobody has seen yet waits while Stellar is silent", async () => {
  await using w = await world();
  const s = await planned(w);
  const waybill = w.chain.open(termsOf(s, s.trips[0] as Trip));
  w.chain.answer("down");
  await w.post("shipper", `/shipments/${s.id}/trips/1/waybill`, { attempt: 0, waybillId: waybill });
  const fields: ReportFields = {
    waybill,
    stop: address("hub"),
    role: "receiver",
    expected: 400,
    counted: 400,
    condition: "intact",
    note: none,
    time: w.now(),
  };
  const send = () => w.post("hub", `/shipments/${s.id}/reports`, sign(reportText(fields), "hub"));
  expect(code(await send())).toEqual([503, "PENDING_CHAIN"]);
  w.chain.answer("up");
  w.wait(3);
  expect((await send()).status).toBe(201);
});

test("20 · another company cannot send a stop's report, and only the two stops may report", async () => {
  await using w = await world();
  const { fields, url } = await delivered(w);
  const good = sign(reportText(fields), "hub");
  for (const who of ["factory", "carrier1", "shipper"] as Who[])
    expect(code(await w.post(who, url, good))).toEqual([403, "NOT_AUTHORIZED"]);
  expect(code(await w.post("carrier2b", url, good))).toEqual([404, "NOT_FOUND"]);
  // A carrier is on the trip, and it is not a stop of it.
  const carrier = reportText({ ...fields, stop: address("carrier1") });
  expect(code(await w.post("carrier1", url, sign(carrier, "carrier1")))).toEqual(invalid);
  // The depot is a stop of trip 2, so trip 1's waybill is not one of its own.
  const depot = reportText({ ...fields, stop: address("depot") });
  expect(code(await w.post("depot", url, sign(depot, "depot")))).toEqual([409, "SOURCE_MISMATCH"]);
});

test("21, 22 · the same report twice is one report, and it changes no trip and no money", async () => {
  await using w = await world();
  const { s, waybill, fields, url } = await delivered(w);
  const note = "The seal was broken. 20 vials cracked.";
  const text = reportText({ ...fields, note: sha(note) });
  const before = (await w.get("shipper", `/shipments/${s.id}`)).data as Shipment;
  const first = await w.post("hub", url, sign(text, "hub", note));
  expect(first.status).toBe(201);
  expect(first.data).toEqual({
    id: sha(text),
    waybillId: waybill,
    signer: { address: address("hub"), name: null },
    ...sign(text, "hub", note),
    createdAt: w.now(),
  } satisfies Report);
  // Sent again much later, it is still the first one.
  w.wait(1200);
  const again = await w.post("hub", url, sign(text, "hub", note));
  expect(again.data).toEqual(first.data);
  const after = (await w.get("shipper", `/shipments/${s.id}`)).data as Shipment;
  expect(after.reports).toEqual([first.data]);
  expect(after.trips).toEqual(before.trips);
  expect(after.revision).toBe(before.revision);
  expect(after.log?.filter((l) => l.kind === "report.filed")).toHaveLength(1);
  // Its two stops and its carrier see it. The next trip's companies do not.
  const seen = async (who: Who) => (await w.get(who, `/shipments/${s.id}`)).data.reports.length;
  expect([await seen("factory"), await seen("carrier1"), await seen("depot")]).toEqual([1, 1, 0]);
});

test("23 · a stored report checks with the Stellar SDK alone", async () => {
  await using w = await world();
  const { s, fields, url } = await delivered(w);
  await w.post("hub", url, sign(reportText(fields), "hub"));
  const [r] = (await w.get("clinic", `/shipments/${s.id}`)).data.reports.length
    ? []
    : ((await w.get("shipper", `/shipments/${s.id}`)).data.reports as Report[]);
  if (!r) throw Error("No report");
  const check = (text: string) =>
    Keypair.fromPublicKey(r.signer.address).verifyMessage(text, Buffer.from(r.signature, "base64"));
  expect([check(r.text), check(r.text.replace("Counted 380", "Counted 400"))]).toEqual([true, false]);
});

test("36 · a stop files four reports on one waybill, and a shipment holds 24", async () => {
  await using w = await world();
  const { s, fields, url } = await delivered(w);
  const send = (counted: number) => w.post("hub", url, sign(reportText({ ...fields, counted }), "hub"));
  for (let n = 0; n < 4; n++) expect((await send(n)).status).toBe(201);
  const full = [429, "LIMIT_EXCEEDED"];
  expect(code(await send(5))).toEqual(full);
  expect((await send(3)).status).toBe(201);
  for (let n = 4; n < 24; n++)
    await w.query(sql`INSERT INTO steed_ship_report(scope, id, shipment_id, waybill_id, signer, report_box, created_at)
      SELECT scope, ${`filler-${n}`}, shipment_id, ${"cd".repeat(32)}, signer, report_box, created_at
      FROM steed_ship_report WHERE shipment_id = ${s.id} AND id = ${sha(reportText({ ...fields, counted: 0 }))}`);
  const giver = reportText({ ...fields, stop: address("factory"), role: "giver" });
  expect(code(await w.post("factory", url, sign(giver, "factory")))).toEqual(full);
});
