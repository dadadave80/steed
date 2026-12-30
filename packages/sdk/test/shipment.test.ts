// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import {
  decodeLink,
  encodeLink,
  LADDER,
  loggerSeed,
  moneyOf,
  orderHash,
  PROVE_SECS,
  parseReport,
  type ReportFields,
  readToken,
  reportText,
  type ShipmentLink,
  shipmentId,
  tripNonce,
} from "@steed/sdk/shipment";
import type { Trip } from "@steed/sdk/shipment-wire";
import { WAYBILL_ERRORS, WAYBILL_PIN } from "@steed/sdk/waybill-types";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import v from "./fixtures/shipment-vectors.json";

// The vectors' names are snake_case. Map them once.
const { key, sponsor, origin, destination, order_hash } = v.shipment;
const id = v.shipment.shipment_id;
const link: ShipmentLink = {
  contract: v.contract.address,
  key,
  sponsor,
  origin,
  destination,
  orderHash: order_hash,
  waybillIds: v.link.waybill_ids,
};
const fields = v.stop_report.fields as ReportFields;
const verifies = (text: string, signature: string) =>
  Keypair.fromPublicKey(parseReport(text)!.stop).verifyMessage(text, Buffer.from(signature, "base64"));

test("the pin names the frozen contract", () => {
  expect(WAYBILL_PIN.wasmSha256).toBe(
    "84c7652eea14959a8df48db8c56ac5cb8c63dc6340a422f9b7ae277afe491fde",
  );
  expect<string>(WAYBILL_PIN.policy).toBe(v.seal_records.policy_root);
  expect<string>(WAYBILL_PIN.passphrase).toBe(v.network.passphrase);
  for (const address of [WAYBILL_PIN.contract, WAYBILL_PIN.verifier, WAYBILL_PIN.asset])
    expect(StrKey.isValidContract(address), address).toBe(true);
  expect(Object.entries(WAYBILL_ERRORS)).toEqual([
    ["301", "Terms"],
    ["302", "Exists"],
    ["303", "Unknown"],
    ["304", "State"],
    ["305", "Late"],
    ["306", "Early"],
    ["307", "Proof"],
  ]);
});

test("ids, nonces and tokens match the vectors", () => {
  expect(orderHash(Buffer.from(v.shipment.order_hex, "hex"))).toBe(order_hash);
  expect(orderHash(new TextEncoder().encode(v.shipment.order_utf8))).toBe(order_hash);
  expect(shipmentId({ key, sponsor, origin, destination, orderHash: order_hash })).toBe(
    "0543b8a0339bf75f61b437c55add3dd288f1df49d310208599099e347f26c518",
  );
  expect(readToken(key)).toBe("850cfba5e14986f9e608552f68bc8ea2fb17b7a1e593cdefd76a71211347d32e");
  expect(tripNonce(key, id, 2, 1)).toBe(
    "40e313e7414c7d8ee30bb7b6e9a5fd604e59762dee3aa79555f71921bc2680a0",
  );
  for (const trip of v.trips) {
    expect(tripNonce(key, id, trip.index, trip.attempt)).toBe(trip.nonce);
    const seed = loggerSeed(v.shipment.box_secret_simulated_logger, trip.index, trip.attempt);
    expect(seed).toBe(trip.logger_seed);
    const logger = Keypair.fromRawEd25519Seed(Buffer.from(seed, "hex")).rawPublicKey();
    expect(Buffer.from(logger).toString("hex")).toBe(trip.logger);
  }
});

test("another key, order or shipper gives another shipment", () => {
  const { negatives } = v;
  const wrong = negatives.wrong_key.key;
  const other = shipmentId({ key: wrong, sponsor, origin, destination, orderHash: order_hash });
  expect(tripNonce(wrong, other, 1, 0)).toBe(negatives.wrong_key.nonce_trip_1);
  const changed = shipmentId({
    key,
    sponsor,
    origin,
    destination,
    orderHash: negatives.changed_order.order_hash,
  });
  expect(changed).toBe(negatives.changed_order.shipment_id);
  expect(tripNonce(key, changed, 1, 0)).toBe(negatives.right_key_wrong_shipment_id.nonce_trip_1);
  expect(
    shipmentId({ key, sponsor: v.parties.carrier1.address, origin, destination, orderHash: order_hash }),
  ).toBe(negatives.other_sponsor.shipment_id);
  const nonces = [negatives.wrong_key.nonce_trip_1, negatives.brief_formula_first_trip.nonce];
  for (const nonce of nonces) expect(nonce).not.toBe(v.trips[0]!.nonce);
});

test("digests and keys must be 64 lower-case hex digits", () => {
  const upper = key.toUpperCase();
  expect(() => readToken(upper)).toThrow();
  expect(() => readToken(key.slice(2))).toThrow();
  expect(() => tripNonce(key, id.slice(2), 1, 0)).toThrow();
  expect(() => tripNonce(key, id, -1, 0)).toThrow();
  expect(() => tripNonce(key, id, 1.5, 0)).toThrow();
  expect(() => tripNonce(key, id, 2 ** 32, 0)).toThrow();
  expect(() =>
    shipmentId({ key, sponsor: "GABC", origin, destination, orderHash: order_hash }),
  ).toThrow();
  for (const bad of [link.contract.slice(1), `${link.contract.slice(0, -1)}A`, "", "C", link.key])
    expect(() =>
      shipmentId({ key, sponsor, origin: bad, destination, orderHash: order_hash }),
    ).toThrow();
});

/** Each way a shipper, a first stop and a last stop can be passkey companies. kinds: 1, 2 and 4, added up. */
const mixes = Array.from({ length: 7 }, (_, n) => {
  const kinds = n + 1;
  const raw = (bit: number, g: string) =>
    kinds & bit ? Buffer.alloc(32, 0xc0 + bit) : Buffer.from(StrKey.decodeEd25519PublicKey(g));
  const raws = [raw(1, sponsor), raw(2, origin), raw(4, destination)];
  const [from, first, last] = raws.map((bytes, at) =>
    kinds & (1 << at) ? StrKey.encodeContract(bytes) : StrKey.encodeEd25519PublicKey(bytes),
  ) as [string, string, string];
  return { kinds, raws, parties: { sponsor: from, origin: first, destination: last } };
});

test("a shipment with a passkey company has an id of the second kind, one for each mix", () => {
  const ids = mixes.map(({ kinds, raws, parties }) => {
    const whole = shipmentId({ key, ...parties, orderHash: order_hash });
    const bytes = Buffer.concat([
      Buffer.from("steed/shipment/id/2"),
      Buffer.of(kinds),
      Buffer.from(key, "hex"),
      ...raws,
      Buffer.from(order_hash, "hex"),
    ]);
    expect(whole).toBe(new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));
    // The same 32 bytes as another kind of address are another shipment.
    const [as] = [StrKey.encodeEd25519PublicKey(raws[0]!), StrKey.encodeContract(raws[0]!)].filter(
      (address) => address !== parties.sponsor,
    );
    expect(shipmentId({ key, ...parties, sponsor: as!, orderHash: order_hash })).not.toBe(whole);
    return whole;
  });
  expect(new Set([...ids, id]).size).toBe(8);
  // Pinned, so a later change cannot move a shipment that is on the ledger.
  expect([ids[0], ids[6]]).toEqual([
    "14b1e8ebf0e7d3b4b66810ee4d84f2a812aa30ed19784faa817381a7a91d7683",
    "86a82def878ca985e4901ffc813e94482d485d84633ceb6bf4fa08cad12e624e",
  ]);
});

test("a link that names a passkey company comes back whole, and old links stay as they were", () => {
  for (const { kinds, raws, parties } of mixes) {
    const mixed: ShipmentLink = { ...link, ...parties };
    const text = encodeLink(mixed);
    expect(text.startsWith("s2.")).toBe(true);
    const bytes = Buffer.from(text.slice(3), "base64url");
    expect(bytes).toHaveLength(195 + 32 * link.waybillIds.length);
    expect([...bytes.subarray(0, 2)]).toEqual([2, kinds]);
    expect(bytes.subarray(66, 162).equals(Buffer.concat(raws))).toBe(true);
    expect(decodeLink(`#${text}`, link.contract)).toEqual(mixed);
    expect(decodeLink(text)).toEqual({ fault: "contract" });
    const with_ = (at: number, value: number) => {
      const changed = Buffer.from(bytes);
      changed[at] = value;
      return decodeLink(`s2.${changed.toString("base64url")}`, link.contract);
    };
    for (const kind of [0, 8, 255]) expect(with_(1, kind)).toEqual({ fault: "damaged" });
    for (const version of [0, 1, 3]) expect(with_(0, version)).toEqual({ fault: "version" });
    expect(with_(194, 0)).toEqual({ fault: "damaged" });
    expect(with_(194, 65)).toEqual({ fault: "damaged" });
    for (const cut of [bytes.subarray(0, 195), bytes.subarray(0, -1), Buffer.concat([bytes, bytes])])
      expect(decodeLink(`s2.${cut.toString("base64url")}`, link.contract)).toEqual({ fault: "damaged" });
    // A page from before this version reads the number in front and says that it cannot read this one.
    expect(decodeLink(`s1.${text.slice(3)}`, link.contract)).toEqual({ fault: "version" });
    expect(decodeLink(`s3.${text.slice(3)}`, link.contract)).toEqual({ fault: "version" });
  }
  // With ordinary accounts alone a link is what it always was.
  expect(encodeLink(link)).toBe(v.link.fragment);
});

test("a stop report can name a passkey company", () => {
  const stop = mixes[6]!.parties.destination;
  const said = { ...fields, stop };
  expect(parseReport(reportText(said))).toEqual(said);
  for (const broken of [`${stop.slice(0, -1)}A`, stop.slice(1), `M${stop.slice(1)}`, stop.toLowerCase()])
    expect(parseReport(reportText({ ...fields, stop: broken }))).toBeNull();
});

test("a link carries the vectors' bytes and comes back whole", () => {
  expect(encodeLink(link)).toBe(v.link.fragment);
  expect(v.link.example.endsWith(`#${encodeLink(link)}`)).toBe(true);
  expect(decodeLink(encodeLink(link), link.contract)).toEqual(link); // the vectors use a made-up contract
  expect(decodeLink(`#${encodeLink(link)}`, link.contract)).toEqual(link);
  expect(decodeLink(encodeLink(link))).toEqual({ fault: "contract" }); // the default is WAYBILL_PIN.contract
  const pinned = { ...link, contract: WAYBILL_PIN.contract };
  expect(decodeLink(encodeLink(pinned))).toEqual(pinned);
  const one = { ...link, waybillIds: link.waybillIds.slice(0, 1) };
  expect(decodeLink(encodeLink(one), link.contract)).toEqual(one);
});

test("a link that is missing, newer, damaged or for another contract says which", () => {
  const whole = encodeLink(link);
  expect(decodeLink("")).toEqual({ fault: "missing" });
  expect(decodeLink("#")).toEqual({ fault: "missing" });
  expect(decodeLink(`s2.${whole.slice(3)}`, link.contract)).toEqual({ fault: "version" });
  const payload = Buffer.from(v.link.payload_hex, "hex");
  const newer = Buffer.from(payload);
  newer[0] = 2;
  expect(decodeLink(`s1.${newer.toString("base64url")}`, link.contract)).toEqual({ fault: "version" });
  // The same bytes under another last character: the two spare bits of base64url are not zero.
  const symbols = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const spare = whole.slice(0, -1) + symbols[symbols.indexOf(whole.at(-1)!) + 1];
  expect(payload.length % 3).toBe(2);
  expect(Buffer.from(spare.slice(3), "base64url").equals(payload)).toBe(true);
  for (const text of [
    "s1.",
    "s1",
    whole.slice(3),
    whole.slice(0, -1),
    whole.slice(0, -44),
    `${whole}A`,
    `${whole}=`,
    whole.replace("-", "+"),
    `${whole} `,
    spare,
    `s1.${Buffer.concat([payload, Buffer.alloc(32, 9)]).toString("base64url")}`,
    `s1.${payload.subarray(0, 194).toString("base64url")}`,
    "hello",
  ])
    expect(decodeLink(text, link.contract), text.slice(0, 12)).toEqual({ fault: "damaged" });
  const none = Buffer.from(payload.subarray(0, 194));
  none[193] = 0;
  expect(decodeLink(`s1.${none.toString("base64url")}`, link.contract)).toEqual({ fault: "damaged" });
  expect(() => encodeLink({ ...link, waybillIds: [] })).toThrow();
  expect(() => encodeLink({ ...link, waybillIds: Array(65).fill(link.waybillIds[0]) })).toThrow();
  expect(
    decodeLink(encodeLink({ ...link, waybillIds: Array(64).fill(link.waybillIds[0]) }), link.contract),
  ).not.toHaveProperty("fault");
});

test("the stop report is the vectors' 336 bytes", () => {
  expect(reportText(fields)).toBe(v.stop_report.text);
  expect(Buffer.from(reportText(fields)).length).toBe(336);
  expect(Buffer.from(reportText(fields)).toString("hex")).toBe(v.stop_report.text_hex);
  expect(fields.condition).toBe("damaged");
  expect(parseReport(v.stop_report.text)).toEqual(fields);
  expect(verifies(v.stop_report.text, v.stop_report.signature_base64)).toBe(true);
  expect(parseReport(v.stop_report.clean_example.text)).toEqual(
    v.stop_report.clean_example.fields as ReportFields,
  );
  expect(verifies(v.stop_report.clean_example.text, v.stop_report.clean_example.signature_base64)).toBe(
    true,
  );
  for (const changed of [v.stop_report.replayed_text, v.stop_report.edited_text]) {
    expect(parseReport(changed)).not.toBeNull();
    expect(verifies(changed, v.stop_report.signature_base64)).toBe(false);
  }
});

test("the sample's two reports verify, and their edited copies do not", () => {
  const { trip_2_opened, trip_3_missing } = v.sample_stop_reports;
  for (const report of [trip_2_opened, trip_3_missing]) {
    const parsed = parseReport(report.text)!;
    expect(parsed).toEqual(report.fields as ReportFields);
    expect(reportText(parsed)).toBe(report.text);
    expect(Buffer.from(report.text).length).toBe(report.text_bytes);
    expect(parsed.note).toBe(orderHash(new TextEncoder().encode(report.note_utf8)));
    expect(verifies(report.text, report.signature_base64)).toBe(true);
    expect(parseReport(report.edited_text)).not.toBeNull();
    expect(verifies(report.edited_text, report.signature_base64)).toBe(false);
  }
  expect(parseReport(trip_2_opened.text)!.condition).toBe("opened");
  expect(trip_2_opened.note_utf8).toBe("The seal was broken. 20 vials cracked.");
  expect([parseReport(trip_2_opened.text)!.counted, parseReport(trip_2_opened.text)!.expected]).toEqual([
    380, 400,
  ]);
});

test("a report accepts opened and refuses a sixth word", () => {
  for (const condition of ["intact", "opened", "damaged", "missing", "refused"] as const)
    expect(parseReport(reportText({ ...fields, condition }))).toEqual({ ...fields, condition });
  for (const word of ["warm", "Opened", "open", "tampered", ""])
    expect(
      parseReport(v.stop_report.text.replace("Condition damaged", `Condition ${word}`)),
      word,
    ).toBeNull();
});

test("a report is null unless it rebuilds to the same bytes", () => {
  const { text } = v.stop_report;
  const signature = v.stop_report.signature_base64;
  let refused = 0;
  for (let at = 0; at < text.length; at++)
    for (const other of ["0", "1", "a", "z", "G", " ", "\n", "-", ""]) {
      if (other === text[at]) continue;
      const changed = text.slice(0, at) + other + text.slice(at + 1);
      const parsed = parseReport(changed);
      if (!parsed) refused++;
      else {
        // What still reads as a report says something else, so the signature no longer fits.
        expect(reportText(parsed)).toBe(changed);
        expect(parsed).not.toEqual(fields);
        expect(verifies(changed, signature)).toBe(false);
      }
    }
  expect(refused).toBeGreaterThan(text.length * 6);
  for (const changed of [
    `${text}\n`,
    `\n${text}`,
    text.replaceAll("\n", "\r\n"),
    text.replace("Steed stop report 1", "Steed stop report 2"),
    text.replace("This message moves no money.", "This message moves money."),
    text.replace("Expected 400", "Expected 0400"),
    text.replace("Counted 380", "Counted 4294967296"),
    text.replace("Counted 380", "Counted -1"),
    text.replace("Counted 380", "Counted 3.8e2"),
    text.replace("Role receiver", "Role carrier"),
    text.replace("Note ff5b", "Note FF5B"),
    text.replace("T08:28:20Z", "T08:28:20.000Z"),
    text.replace("T08:28:20Z", "T08:28:20+00:00"),
    text.replace("2027-01-15", "2027-02-30"),
    text.replace(fields.stop, `${fields.stop.slice(0, -1)}A`),
    text.split("\n").slice(0, 9).join("\n"),
    `${text}\nNote ${"0".repeat(64)}`,
  ])
    expect(parseReport(changed), changed.slice(-40)).toBeNull();
  expect(parseReport(text.replace("Counted 380", "Counted 4294967295"))?.counted).toBe(4294967295);
  expect(parseReport(text.replace("Counted 380", "Counted 0"))?.counted).toBe(0);
});

const S = 10_000_000n;
const xlm = (n: bigint) => String(n);
type Ending = (typeof v.money_three_trips.endings)[number];
function played(
  w: Ending["waybills"][number],
): Pick<Trip, "terms" | "status" | "pickedAt" | "deliveredAt"> {
  const terms = {
    pickupFee: String(w.pickup_fee),
    deliveryFee: String(w.delivery_fee),
    bonus: String(w.bonus),
    pickupBy: 1_800_000_600,
    deliverBy: 1_800_001_200,
    proveSecs: PROVE_SECS,
  };
  const picked = w.end !== "unstarted" ? 1_800_000_100 : null;
  const delivered = w.end === "cold" || w.end === "warm" || w.end === "noproof" ? 1_800_000_200 : null;
  const status = w.end === "cold" ? "cold" : w.end === "warm" ? "warm" : "refunded";
  return { terms, status, pickedAt: picked, deliveredAt: delivered };
}

test("all eight endings add up to the stroop", () => {
  expect(v.money_three_trips.endings.length).toBe(8);
  for (const ending of v.money_three_trips.endings) {
    const money = moneyOf(ending.waybills.map(played));
    expect(money, ending.ending).toEqual({
      toLock: 0n,
      locked: 0n,
      carriers: BigInt(ending.shipper_cost),
      back: BigInt(ending.back_to_shipper),
    });
    expect(money.carriers + money.back).toBe(BigInt(ending.locked));
  }
  const makeUp = moneyOf(v.money_three_trips.endings[4]!.waybills.map(played));
  expect(xlm(makeUp.back)).toBe("1400000001");
});

test("money follows each trip from the plan to its end", () => {
  const terms = (p: bigint, d: bigint, b: bigint) => ({
    pickupFee: String(p * S),
    deliveryFee: String(d * S),
    bonus: String(b * S),
    pickupBy: 0,
    deliverBy: 0,
    proveSecs: PROVE_SECS,
  });
  const trip = (
    status: Trip["status"],
    p: bigint,
    d: bigint,
    b: bigint,
    picked = false,
    delivered = false,
  ) => ({
    terms: terms(p, d, b),
    status,
    pickedAt: picked ? 1 : null,
    deliveredAt: delivered ? 2 : null,
  });
  const line = (...trips: ReturnType<typeof trip>[]) => {
    const m = moneyOf(trips);
    return [m.toLock, m.back, m.locked, m.carriers].map((n) => Number(n / S));
  };
  const [a, b, c] = [
    [10n, 50n, 20n],
    [15n, 70n, 30n],
    [5n, 25n, 10n],
  ] as const;
  expect(line(trip("planned", ...a), trip("planned", ...b), trip("planned", ...c))).toEqual([
    235, 0, 0, 0,
  ]);
  expect(line(trip("open", ...a), trip("waiting", ...b), trip("planned", ...c))).toEqual([
    155, 0, 80, 0,
  ]);
  expect(line(trip("open", ...a), trip("open", ...b), trip("open", ...c))).toEqual([0, 0, 235, 0]);
  expect(line(trip("moving", ...a, true), trip("open", ...b), trip("open", ...c))).toEqual([
    0, 0, 225, 10,
  ]);
  expect(line(trip("delivered", ...a, true, true), trip("open", ...b), trip("open", ...c))).toEqual([
    0, 0, 175, 60,
  ]);
  expect(
    line(trip("cold", ...a, true, true), trip("warm", ...b, true, true), trip("cold", ...c, true, true)),
  ).toEqual([0, 30, 0, 205]);
  // A trip was replaced and the new one is not locked yet.
  expect(
    line(
      trip("cold", ...a, true, true),
      trip("refunded", ...b),
      trip("planned", 15n, 75n, 30n),
      trip("open", ...c),
    ),
  ).toEqual([120, 115, 40, 80]);
  expect(line(trip("refunded", ...c, true))).toEqual([0, 35, 0, 5]);
  expect(line(trip("refunded", ...c, true, true))).toEqual([0, 10, 0, 30]);
  expect(moneyOf([])).toEqual({ toLock: 0n, locked: 0n, carriers: 0n, back: 0n });
  expect(() => moneyOf([{ ...trip("open", ...a), terms: { ...terms(...a), bonus: "1.5" } }])).toThrow();
});

test("the ladder leaves each pickup open until the trip before must have arrived", () => {
  expect(LADDER).toEqual([
    [600, 1200],
    [1500, 2100],
    [2400, 3000],
  ]);
  expect(PROVE_SECS).toBe(300);
  for (const [n, trip] of v.trips.slice(0, 3).entries()) {
    expect(trip.terms.pickup_by - 1_800_000_000).toBe(LADDER[n]![0]);
    expect(trip.terms.deliver_by - 1_800_000_000).toBe(LADDER[n]![1]);
    expect(trip.terms.prove_secs).toBe(PROVE_SECS);
  }
});
