import type { MissionWitness } from "@steed/prover";
import { BAY_FRAME, type Horizontal, type Sample } from "@steed/telemetry";

export { BAY_FRAME, type Horizontal, type Sample, toGeographic } from "@steed/telemetry";

export const SAMPLE_SECONDS = BAY_FRAME.secondsPerSample;
export const DURATION_SECONDS = (BAY_FRAME.samples - 1) * SAMPLE_SECONDS;
export const EXCEPTION_INDEX = 11;
export const EXCEPTION_PROGRESS = (EXCEPTION_INDEX - 1) / (BAY_FRAME.samples - 1);
export const ALLOWANCE_METRES = 50;
export const START_LABEL = "West hub";
export const END_LABEL = "East dock";

// Fictional sites at the edges of Horseshoe Bay and Angel Island. Each pair
// represents a scheduled measurement in the fixed east/north Bay v1 frame.
const planned: [number, number][] = [
  [-1150, -1940],
  [-950, -1790],
  [-755, -1625],
  [-565, -1442],
  [-385, -1238],
  [-216, -1020],
  [-90, -795],
  [20, -565],
  [130, -345],
  [260, -131],
  [402, 92],
  [534, 310],
  [662, 550],
  [814, 785],
  [1000, 1012],
  [1220, 1220],
];

export const REFERENCE = Object.freeze(
  planned.map(([x, y], i) => Object.freeze({ index: i + 1, t: i * SAMPLE_SECONDS, x, y })),
);

function simulate(deviation: boolean) {
  // The fixed seed is used only for sub-10 m simulator jitter. Agreement salts
  // and all signing inputs come from the caller independently.
  let seed = 0x53544545;
  const jitter = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return ((seed >>> 16) % 13) - 6;
  };
  return Object.freeze(
    REFERENCE.map((reference, i) => {
      if (i === 0 || i === REFERENCE.length - 1) return reference;
      const special = reference.index === EXCEPTION_INDEX;
      const dx = special ? (deviation ? -60 : 0) : jitter();
      const dy = special ? (deviation ? 45 : 0) : jitter();
      return Object.freeze({ ...reference, x: reference.x + dx, y: reference.y + dy });
    }),
  );
}

const inside = simulate(false);
const offRoute = simulate(true);
export function missionTrace(deviation: boolean): readonly Readonly<Sample>[] {
  if (typeof deviation !== "boolean") throw new TypeError("Expected a simulator scenario");
  return deviation ? offRoute : inside;
}

export function missionWitness(
  deviation: boolean,
  policySalt: string,
  evidenceSalt: string,
): MissionWitness {
  if (
    ![policySalt, evidenceSalt].every(
      (salt) => typeof salt === "string" && /^[0-9a-f]{64}$/.test(salt) && !/^0+$/.test(salt),
    ) ||
    policySalt === evidenceSalt
  )
    throw new Error("Two distinct nonzero 32-byte salts required");
  return Object.freeze({
    policy: "mission",
    policySalt,
    evidenceSalt,
    reference: REFERENCE,
    samples: missionTrace(deviation),
  });
}

export function sampleDistance(position: Horizontal, reference: Horizontal): number {
  return Math.hypot(position.x - reference.x, position.y - reference.y);
}

export function distanceTravelled(deviation: boolean): number {
  const points = missionTrace(deviation);
  return points.reduce((sum, point, i) => (i ? sum + sampleDistance(point, points[i - 1]!) : sum), 0);
}

/** Linearly interpolate for display only. Segment heading is clockwise from north. */
export function flightAt(progress: number, deviation: boolean) {
  if (!Number.isFinite(progress)) throw new RangeError("Expected finite progress");
  const trace = missionTrace(deviation);
  const tick = Math.max(0, Math.min(1, progress)) * (trace.length - 1);
  const i = Math.min(trace.length - 2, Math.floor(tick));
  const a = trace[i]!,
    b = trace[i + 1]!;
  const dx = b.x - a.x,
    dy = b.y - a.y;
  return {
    x: a.x + dx * (tick - i),
    y: a.y + dy * (tick - i),
    t: tick * SAMPLE_SECONDS,
    index: Math.floor(tick) + 1,
    heading: ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360,
  };
}
