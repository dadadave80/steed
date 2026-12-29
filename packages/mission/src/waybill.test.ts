import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { type ProofBundle, proofInputs } from "@steed/prover";
import { prove } from "@steed/prover/engine";
import { WAYBILL_PIN } from "@steed/sdk/waybill-types";
import oldVector from "../../../circuits/release/mission.vector.json";
import fixtures from "../../../contracts/waybill/fixtures/proofs.json";
import vectors from "../../sdk/test/fixtures/shipment-vectors.json";
import {
  COLD_POLICY,
  encodeCenti,
  passes,
  policyRoot,
  proofRequest,
  type Raw,
  type SealedRecord,
  sealRecord,
  sixteen,
  toFiling,
} from "./waybill";

const NOW = 1_800_000_000;
const PICKED = NOW + 100;
const fill = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const LOGGER = fill(7);
const ID = fixtures.cases.cold.id;
const word = (decimal: string) => BigInt(decimal).toString(16).padStart(64, "0");
const signals = (record: SealedRecord) => proofInputs(proofRequest(record)).publicSignals;
const ys = (record: SealedRecord) => proofRequest(record).witness.samples.map((s) => s.y);
const closed = () => false;

/** One raw reading exactly at the end of each of the 16 slots. */
function atSlots(
  deliveredAt: number,
  centi: number[],
  opened: (slot: number) => boolean = closed,
): Raw[] {
  const step = Math.floor(((deliveredAt - PICKED) * 1000) / 15);
  return centi.map((c, i) => ({ at: PICKED * 1000 + i * step, centi: c, opened: opened(i + 1) }));
}
/** One raw reading a second, from pickup to `seconds` later. */
function everySecond(
  seconds: number,
  opened: (second: number) => boolean = closed,
  centi: (second: number) => number = () => 500,
): Raw[] {
  return Array.from({ length: seconds + 1 }, (_, s) => ({
    at: (PICKED + s) * 1000,
    centi: centi(s),
    opened: opened(s),
  }));
}
const seal = (raw: Raw[], deliveredAt: number, salt = fill(0x21), loggerSeed = LOGGER, id = ID) =>
  sealRecord({ id, loggerSeed, raw, pickedAt: PICKED, deliveredAt, salt });

test("a_closed_seal_is_0_and_an_opened_one_is_100", () => {
  const centi = [480, 455, 520, 600, 310, 480, 800, 200, 480, 455, 520, 600, 310, 480, 800, 200];
  const shut = seal(atSlots(PICKED + 2700, centi), PICKED + 2700);
  const open = seal(
    atSlots(PICKED + 2700, centi, (slot) => slot >= 5),
    PICKED + 2700,
  );
  expect(ys(shut)).toEqual(Array(16).fill(0));
  expect(ys(open)).toEqual([0, 0, 0, 0, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100]);
  const xs = (record: SealedRecord) => proofRequest(record).witness.samples.map((s) => s.x);
  expect(xs(open)).toEqual(xs(shut));
  expect(xs(shut)).toEqual(centi.map(encodeCenti));
  expect(open.root).not.toBe(shut.root);
  expect(signals(shut)[0]).toBe("1");
  expect(signals(open)[0]).toBe("0");
});

test("a_broken_seal_stays_broken", () => {
  // 60 seconds, so a slot ends every 4 seconds. The box is open for seconds 20 to 22, then shut again.
  const raw = everySecond(60, (s) => s >= 20 && s <= 22);
  const { first, step } = seal(raw, PICKED + 60);
  expect(step).toBe(4000);
  const slots = sixteen(raw, first, step, PICKED + 60);
  expect(slots.map((s) => s.opened)).toEqual(Array.from({ length: 16 }, (_, i) => i >= 5));
  expect(ys(seal(raw, PICKED + 60))).toEqual(Array.from({ length: 16 }, (_, i) => (i >= 5 ? 100 : 0)));
  // One reading between two slot ends is enough.
  const blip = sixteen(
    everySecond(60, (s) => s === 21),
    first,
    step,
    PICKED + 60,
  );
  expect(blip.map((s) => s.opened)).toEqual(Array.from({ length: 16 }, (_, i) => i >= 6));
  // Each trip starts with a new, closed seal: the next record knows nothing of this one.
  expect(ys(seal(everySecond(60), PICKED + 60))).toEqual(Array(16).fill(0));
});

test("each_slot_keeps_its_worst_temperature", () => {
  // 60 seconds, so a slot ends every 4 seconds. One second at 9.40, and later one at 1.50 beside one at 7.00.
  // 4.00 and then 6.00 are equally far from 5.00, and the earlier one is kept.
  const spells: Record<number, number> = { 21: 940, 30: 150, 31: 700, 38: 400, 39: 600 };
  const raw = [
    { at: (PICKED - 2) * 1000, centi: 990, opened: false },
    { at: (PICKED - 1) * 1000, centi: 900, opened: false },
    ...everySecond(60, closed, (s) => spells[s] ?? (s === 0 ? 480 : 500)),
  ];
  const want = Array(16).fill(500);
  // Slot 1 is the reading at pickup, not the worst one before it.
  want[0] = 480;
  want[6] = 940;
  want[8] = 150;
  want[10] = 400;
  const record = seal(raw, PICKED + 60);
  expect(record.readings.map((r) => r.centi)).toEqual(want);
  expect(record.readings.map(passes)).toEqual(want.map((c) => c >= 200 && c <= 800));
  expect(signals(record)[0]).toBe("0");
  // The order the readings are kept in does not matter.
  expect(seal(raw.toReversed(), PICKED + 60)).toEqual(record);
});

test("an_opened_box_fails_at_any_temperature", async () => {
  for (let c = -4000; c <= 6000; c++) expect(passes({ centi: c, opened: true })).toBeFalse();
  // 5.00 degrees all the way, which is the middle of the rule. The seal breaks at reading 9.
  const cold = Array(16).fill(500);
  const shut = seal(atSlots(PICKED + 2700, cold), PICKED + 2700);
  const open = seal(
    atSlots(PICKED + 2700, cold, (slot) => slot >= 9),
    PICKED + 2700,
  );
  expect(signals(shut)[0]).toBe("1");
  const release = resolve(import.meta.dir, "../../../circuits/release");
  const assets = {
    wasm: await Bun.file(resolve(release, "mission.wasm")).bytes(),
    zkey: await Bun.file(resolve(release, "mission.zkey")).bytes(),
    vk: await Bun.file(resolve(release, "mission.vk.json")).json(),
  };
  const bundle = await prove(proofRequest(open), assets);
  expect(bundle.publicSignals[0]).toBe("0");
  expect(word(bundle.publicSignals[1])).toBe(WAYBILL_PIN.policy);
  expect(word(bundle.publicSignals[2])).toBe(open.root);
  const filing = toFiling(open, bundle);
  expect(filing.cold).toBeFalse();
  expect(filing.root).toBe(open.root);
  expect(filing.signature).toBe(open.signature);
  expect(filing.binding).toBe(word(bundle.publicSignals[3]));
  expect(filing.proof).toMatch(/^[0-9a-f]{512}$/);
}, 60_000);

test("an_opening_in_the_last_second_still_shows", () => {
  const deliveredAt = PICKED + 16;
  const raw = everySecond(16, (s) => s === 16);
  const record = seal(raw, deliveredAt);
  // The 16th slot ends 10 milliseconds before the delivery, and the box opens in between.
  expect(record.first * 1000 + 15 * record.step).toBe(deliveredAt * 1000 - 10);
  expect(record.readings.map((r) => r.opened)).toEqual(Array.from({ length: 16 }, (_, i) => i === 15));
  expect(signals(record)[0]).toBe("0");
  // The receiver opens the box after signing. That is not the carrier's trip any more.
  const after = [...everySecond(16), { at: (deliveredAt + 1) * 1000, centi: 500, opened: true }];
  expect(seal(after, deliveredAt).readings.some((r) => r.opened)).toBeFalse();
});

test("the_seal_records_match_the_vectors", () => {
  const v = vectors.seal_records;
  expect(COLD_POLICY.salt).toBe(v.policy_salt);
  expect(policyRoot()).toBe(v.policy_root);
  for (const kind of [v.closed, v.opened]) {
    const from = kind.opened_at_reading ?? 99;
    const record = seal(
      atSlots(PICKED + 2700, v.temperatures_hundredths, (slot) => slot >= from),
      PICKED + 2700,
      v.evidence_salt,
    );
    const samples = proofRequest(record).witness.samples;
    expect(samples.map((s) => s.x)).toEqual(kind.x);
    expect(samples.map((s) => s.y)).toEqual(kind.y);
    expect(record.root).toBe(kind.fingerprint_hex);
    expect(signals(record)[0]).toBe(String(kind.outcome));
    expect(signals(record)[2]).toBe(kind.fingerprint_decimal);
    expect(record.readings.filter((r) => !passes(r)).length).toBe(kind.y.filter((y) => y).length);
  }
});

test("every_hundredth_lands_on_the_right_side", () => {
  for (let c = -4000; c <= 6000; c++) {
    const inside = c >= 200 && c <= 800;
    expect(encodeCenti(c) ** 2 <= 2500).toBe(inside);
    expect(passes({ centi: c, opened: false })).toBe(inside);
  }
  for (const [c, yes] of [
    [199, false],
    [200, true],
    [800, true],
    [801, false],
  ] as const)
    expect(passes({ centi: c, opened: false })).toBe(yes);
  expect(() => encodeCenti(480.5)).toThrow("whole");
  expect(() => encodeCenti(200_000)).toThrow("out of range");
});

test("the_policy_root_is_the_pinned_one", () => {
  expect(policyRoot()).toBe(WAYBILL_PIN.policy);
  expect(policyRoot()).toBe(fixtures.policy);
  expect(COLD_POLICY.salt).toBe(fixtures.policySalt);
});

test("the_judged_fixtures_come_out_byte_for_byte", () => {
  const cold = Array.from({ length: 16 }, (_, i) => [310, 480, 800, 200][i % 4]!);
  const far = NOW + 2800;
  type Case = { raw: Raw[]; salt: number; deliveredAt?: number; seed?: string; x?: number };
  const cases: Record<keyof typeof fixtures.cases, Case> = {
    cold: { raw: atSlots(far, cold), salt: 0xce },
    cold_again: { raw: atSlots(far, cold), salt: 0xce },
    warm: {
      raw: atSlots(
        far,
        cold.map((c, i) => (i === 13 ? 940 : c)),
      ),
      salt: 0xcd,
    },
    made_up: { raw: atSlots(far, Array(16).fill(500)), salt: 0x11, seed: fill(2) },
    stolen: { raw: atSlots(far, Array(16).fill(500)), salt: 0x11 },
    stolen_warm: { raw: atSlots(far, Array(16).fill(2000)), salt: 0x12 },
    short_window: { raw: atSlots(NOW + 1900, cold), salt: 0x13, deliveredAt: NOW + 1900 },
    other_rule: { raw: atSlots(far, Array(16).fill(940)), salt: 0x14, x: 74 },
    second_waybill: { raw: atSlots(far, cold), salt: 0x15 },
    quick: { raw: atSlots(NOW + 115, cold), salt: 0x16, deliveredAt: NOW + 115 },
    // An honest logger that reads once a second. The box is warm from second 16 to the end.
    warm_at_the_end: {
      raw: Array.from({ length: 30 }, (_, s) => ({
        at: (PICKED + s) * 1000,
        centi: s >= 16 ? 940 : 480,
        opened: false,
      })),
      salt: 0x17,
      deliveredAt: NOW + 129,
    },
  };
  for (const [name, c] of Object.entries(cases)) {
    const want = fixtures.cases[name as keyof typeof fixtures.cases];
    const record = seal(c.raw, c.deliveredAt ?? far, fill(c.salt), c.seed, want.id);
    expect({ name, ...record }).toMatchObject({
      name,
      id: want.id,
      root: want.root,
      first: want.first,
      step: want.step,
      context: want.context,
      signature: want.signature,
    });
    const request = proofRequest(record);
    if (c.x !== undefined)
      request.witness = {
        ...request.witness,
        reference: COLD_POLICY.reference.map((p) => ({ ...p, x: c.x as number })),
      };
    const made = proofInputs(request).publicSignals;
    expect([name, made[0] === "1", word(made[3])]).toEqual([name, want.cold, want.binding]);
  }
});

test("a_filing_is_written_as_the_contract_reads_it", () => {
  const record = seal(atSlots(NOW + 2800, Array(16).fill(500)), NOW + 2800);
  const old = oldVector as unknown as ProofBundle;
  expect(toFiling(record, old)).toEqual({
    root: record.root,
    signature: record.signature,
    cold: fixtures.v1.cold,
    binding: fixtures.v1.binding,
    proof: fixtures.v1.a + fixtures.v1.b + fixtures.v1.c,
  });
  expect(record.root).toMatch(/^[0-9a-f]{64}$/);
  expect(record.signature).toMatch(/^[0-9a-f]{128}$/);
  expect(() => toFiling(record, { ...old, policy: "payments" })).toThrow("mission");
});

test("a_missing_slot_throws", () => {
  const raw = everySecond(60);
  const { first, step } = seal(raw, PICKED + 60);
  expect(sixteen(raw, first, step, PICKED + 60)).toHaveLength(16);
  // Seconds 9 to 12 are gone, and slot 4 covers them.
  const gap = raw.filter((r) => r.at <= (PICKED + 8) * 1000 || r.at > (PICKED + 12) * 1000);
  expect(() => sixteen(gap, first, step, PICKED + 60)).toThrow("No reading for slot 4");
  expect(() => seal(gap, PICKED + 60)).toThrow("No reading for slot 4");
  expect(() => seal(raw.slice(1), PICKED + 60)).toThrow("No reading for slot 1");
  expect(() => seal([], PICKED + 60)).toThrow("No reading for slot 1");
  // A reading that does not say how the seal was is not read as closed.
  const bare = raw.map(({ at, centi }) => ({ at, centi })) as Raw[];
  expect(() => seal(bare, PICKED + 60)).toThrow("seal");
});
