import { expect, test } from "bun:test";
import { loggerSeed } from "@steed/sdk/shipment";
import { invented, logger, readings } from "./prove";

const trace = { pickedAt: 1_800_000_010, deliveredAt: 1_800_000_030 };

test("the invented readings are 16 that all pass, or 16 that all fail on the seal alone", () => {
  for (const cold of [true, false]) {
    const slots = readings.slots({ ...trace, readings: invented(trace, cold) });
    expect(slots.length).toBe(16);
    expect(slots.every((slot) => slot.centi === 460 && slot.opened === !cold)).toBe(true);
    expect(slots.filter(readings.fails).length).toBe(cold ? 0 : 16);
  }
});

test("a reading fails on the seal or on the temperature, and the edges of 2 to 8 °C pass", () => {
  const fails = (centi: number, opened = false) => readings.fails({ centi, opened });
  expect([fails(200), fails(800), fails(199), fails(801), fails(500, true)]).toEqual([
    false,
    false,
    true,
    true,
    true,
  ]);
});

test("a logger's key comes from its seed alone, and a gap in the readings is refused", () => {
  const seed = loggerSeed("b0".repeat(32), 1, 0);
  expect(logger.key(seed)).toMatch(/^[0-9a-f]{64}$/);
  expect(logger.key(seed)).toBe(readings.key(seed));
  expect(logger.key(seed)).not.toBe(logger.key(loggerSeed("b0".repeat(32), 2, 0)));
  expect(() => readings.slots({ ...trace, readings: invented(trace, true).slice(0, 9) })).toThrow();
});
