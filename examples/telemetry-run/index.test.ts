import { expect, test } from "bun:test";
import { ALLOWANCE_METRES, missionTrace } from "@steed/mission";
import { fixture } from "./fixture";
import { decode, inspect } from "./index";

test("synthetic records reproduce both complete mission traces at the scheduled times", () => {
  for (const route of ["inside", "exception"] as const) {
    const log = fixture(route);
    const samples = decode(log);
    expect(samples).toHaveLength(16);
    expect(samples).toEqual(missionTrace(route === "exception"));
    expect(samples[10]).toMatchObject({ index: 11, t: 300 });
    expect(samples[15]!.t).toBe(450);
    expect(log.records[10]!.message.time_boot_ms).toBe(log.launchMs + 300_000);
  }
});

const run = (...args: string[]) =>
  Bun.spawnSync({
    cmd: [process.execPath, "--no-env-file", "--no-install", import.meta.dir + "/index.ts", ...args],
    env: {},
    timeout: 20_000,
  });

test("the CLI accepts only its built-in synthetic examples", () => {
  const result = run("--input", "another-log");
  expect(result.exitCode).toBe(2);
  expect(result.stdout.toString()).not.toContain("proof verified");
  const log = fixture("inside");
  Object.assign(log, { origin: "unverified" });
  expect(() => decode(log)).toThrow("Synthetic examples only");
});

test("the offline CLI exits after verifying both synthetic proofs and rejecting the missing record", () => {
  const result = run();
  expect(result.exitCode).toBe(0);
  const text = result.stdout.toString();
  expect(text).toContain("Synthetic Bay telemetry · Offline · Test-only");
  expect(text).toContain("delivery and settlement are unverified");
  expect(text).toContain("point 11 at 05:00 is 0 m from plan · all inside · outcome 1 · proof verified");
  expect(text).toContain(
    "point 11 at 05:00 is 75 m from plan · outside at point 11 · outcome 0 · proof verified",
  );
  expect(text).toContain("missing point 11 · rejected before proving");
  expect(text).not.toMatch(/378512343|1224561141|policySalt|evidenceSalt/);
}, 25_000);

test("the same circuit accepts exactly 50 metres and rejects 51 metres at point 11", async () => {
  expect(ALLOWANCE_METRES).toBe(50);
  const log = fixture("inside");
  const point = log.records[10]!.message;
  // Fixed decoded coordinates, respectively 30 m east + 40 m north and 51 m east.
  Object.assign(point, { lat: 378511893, lon: -1224550915 });
  expect(await inspect(log)).toMatchObject({
    origin: "synthetic",
    point11Metres: 50,
    outcome: "1",
    outside: [],
  });
  Object.assign(point, { lat: 378508289, lon: -1224548529 });
  expect(await inspect(log)).toMatchObject({ point11Metres: 51, outcome: "0", outside: [11] });
}, 20_000);

test("the proof follows the supplied samples, including deviations away from point 11", async () => {
  const log = fixture("inside");
  log.records[6]!.message.lon += 10_000;
  expect(await inspect(log)).toMatchObject({ point11Metres: 0, outside: [7], outcome: "0" });
}, 20_000);

test("a dropped point, a duplicate timestamp and a bad fix cannot be silently repaired", async () => {
  const missing = fixture("exception");
  missing.records.splice(10, 1);
  await expect(inspect(missing)).rejects.toThrow("complete Bay v1 log");
  const duplicate = fixture("inside");
  duplicate.records[10]!.message.time_boot_ms = duplicate.records[9]!.message.time_boot_ms;
  expect(() => decode(duplicate)).toThrow("Invalid observation in slot 11");
  const invalid = fixture("inside");
  invalid.records[10]!.fixValid = false;
  expect(() => decode(invalid)).toThrow("Invalid observation in slot 11");
});
