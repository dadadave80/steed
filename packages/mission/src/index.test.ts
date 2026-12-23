import { expect, test } from "bun:test";
import { proofInputs } from "@steed/prover";
import { fromMavlink, mapFlight } from "@steed/telemetry";
import {
  BAY_FRAME,
  DURATION_SECONDS,
  EXCEPTION_PROGRESS,
  flightAt,
  missionTrace,
  missionWitness,
  REFERENCE,
  sampleDistance,
  toGeographic,
} from "./index";

test("the proof and playback use one immutable trace with a single sampled exception", () => {
  for (const deviates of [false, true]) {
    const witness = missionWitness(deviates, "01".repeat(32), "02".repeat(32));
    expect(witness.reference).toBe(REFERENCE);
    expect(witness.samples).toBe(missionTrace(deviates));
    expect(Object.isFrozen(witness.samples)).toBeTrue();
    const { publicSignals } = proofInputs({ context: "44".repeat(32), witness });
    expect(publicSignals[0]).toBe(deviates ? "0" : "1");
    expect(publicSignals[1]).toBe(
      "14682564483969955432895835352674982419477687511547160681257995773268252642162",
    );
    expect(publicSignals[2]).toBe(
      deviates
        ? "6986479950117483676407287824807789188400597325086445259004485566532447582286"
        : "3294959339739734476705308160881437343713888376606622842442205688181794625582",
    );
    for (const sample of witness.samples) {
      expect(flightAt(sample.t / DURATION_SECONDS, deviates)).toMatchObject(sample);
      expect(Object.isFrozen(sample)).toBeTrue();
      const metres = sampleDistance(sample, REFERENCE[sample.index - 1]!);
      if (sample.index === 11) expect(metres).toBe(deviates ? 75 : 0);
      else expect(metres).toBeLessThan(10);
    }
  }
  expect(flightAt(EXCEPTION_PROGRESS, true).t).toBe(300);
  expect(flightAt(1, true).t).toBe(450);
  expect(() => missionWitness(false, "ab".repeat(32), "ab".repeat(32))).toThrow();
});

test("decoded MAVLink positions on the same clock reproduce every proof coordinate", () => {
  const samples = missionTrace(true);
  const launchMs = 4290;
  const observations = samples.map((sample) => {
    const { longitude, latitude } = toGeographic(sample);
    return fromMavlink(
      {
        id: 33,
        time_boot_ms: launchMs + 1000 * sample.t,
        lat: Math.round(latitude * 1e7),
        lon: Math.round(longitude * 1e7),
      },
      true,
    );
  });
  expect(mapFlight({ frame: BAY_FRAME.id, launchMs, observations })).toEqual(samples);
});
