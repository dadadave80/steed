import { expect, test } from "bun:test";
import { LINES, shoreOf } from "./chart";

test("lime and orange are the two proven results, and no other line has them", () => {
  const of = (tone: string) =>
    Object.entries(LINES)
      .filter(([, line]) => line && [line.fill, line.round].includes(tone as never))
      .map(([way]) => way);
  expect(of("lime")).toEqual(["cold"]);
  expect(of("orange")).toEqual(["warm"]);
  // Without its colour no other line looks like one more: a plan is dashes, late is broken, and no proof is hollow.
  const shapes = Object.entries(LINES).map(([way, line]) => [
    way,
    line === null ? "dashes" : `${line.fill} in ${line.round}`,
    line?.broken ?? false,
    line?.runs ?? false,
  ]);
  const same = shapes.filter(
    ([a, ...one]) =>
      a !== "cold" &&
      a !== "warm" &&
      shapes.some(([b, ...two]) => a !== b && String(one) === String(two)),
  );
  expect(same).toEqual([]);
});

test("the shore lies where land meets water, at nought", () => {
  // Land in the west half. Every point is 5 metres wide.
  const wide = 40;
  const tall = 12;
  const land = Uint8Array.from({ length: wide * tall }, (_, i) => Number(i % wide < 20));
  const shore = shoreOf(new Float32Array(wide * tall), land, wide, tall, 5);
  const at = (x: number) => shore[6 * wide + x] as number;
  expect(at(19)).toBeGreaterThan(0);
  expect(at(20)).toBeLessThan(0);
  expect(at(19) + at(20)).toBeCloseTo(0, 3);
  // Away from the edges one point is one step.
  expect(at(10) - at(11)).toBeCloseTo(5, 3);
  expect(at(30)).toBeCloseTo(-52.5, 3);
});
