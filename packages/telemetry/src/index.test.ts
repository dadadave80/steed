import { expect, test } from "bun:test";
import { BAY_FRAME, fromMavlink, mapFlight, type ObservationLog, toBayPoint } from "./index";

test("the grid has fixed axis signs and bounded coordinates", () => {
  const { originLatitudeE7: lat, originLongitudeE7: lon } = BAY_FRAME;
  expect(toBayPoint(lat, lon)).toEqual({ x: 0, y: 0 });
  expect(toBayPoint(lat + 1000, lon - 1000)).toEqual({ x: -9, y: 11 });
  expect(toBayPoint(lat - 1000, lon + 1000)).toEqual({ x: 9, y: -11 });
  expect(() => toBayPoint(lat + 1e7, lon)).toThrow();
  expect(() => toBayPoint(lat + 0.1, lon)).toThrow();
});

test("bad clocks, coordinates, units, frame, fix quality and missing slots fail closed", () => {
  const positions = Array.from({ length: 16 }, (_, i) =>
    fromMavlink(
      {
        id: 33,
        lat: 378500000,
        lon: -1224600000,
        time_boot_ms: 30000 * i,
      },
      true,
    ),
  );
  const log = { frame: BAY_FRAME.id, launchMs: 0, observations: positions };
  const replace = (fields: object) => ({
    ...log,
    observations: [{ ...positions[0], ...fields }, ...positions.slice(1)],
  });
  for (const malformed of [
    { ...log, frame: "another frame" },
    { ...log, launchMs: 1 },
    { ...log, observations: positions.slice(0, 15) },
    { ...log, observations: [...positions].reverse() },
    { ...log, observations: [positions[0], ...positions.slice(0, 15)] },
    replace({ fixValid: false }),
    replace({ frame: "NWU" }),
    replace({ units: "ft" }),
    replace({ timeMs: -1 }),
    replace({ latitudeE7: 900000001 }),
    replace({ longitudeE7: NaN }),
  ])
    expect(() => mapFlight(malformed as ObservationLog)).toThrow();
  expect(() => fromMavlink({ id: 33, lat: 0, lon: 0, time_boot_ms: 0x100000000 }, true)).toThrow();
});
