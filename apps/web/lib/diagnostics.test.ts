import { expect, test } from "bun:test";
import { Clicks, claimSample, files, localDiagnostics, optedIn, summary } from "./diagnostics";

test("local build and browser opt-in are both explicit", () => {
  const local = { STEED_LOCAL_DIAGNOSTICS: "1" };
  expect(localDiagnostics({})).toBeFalse();
  expect(localDiagnostics({ STEED_LOCAL_DIAGNOSTICS: "true" })).toBeFalse();
  expect(localDiagnostics(local)).toBeTrue();
  for (const flags of [
    { STEED_HOSTED: "1" },
    { STEED_ARCHIVE_ONLY: "1" },
    { VERCEL: "1" },
    { VERCEL_ENV: "preview" },
    { VERCEL_ENV: "production" },
  ]) {
    expect(localDiagnostics({ ...local, ...flags })).toBeFalse();
  }
  for (const site of ["http://localhost:4310", "http://127.0.0.1:8000", "https://[::1]"]) {
    expect(optedIn(new URL(`${site}/?measure=1`))).toBeTrue();
  }
  for (const url of [
    "https://steed.vercel.app/?measure=1",
    "http://localhost.evil.example/?measure=1",
    "https://preview.localhost/?measure=1",
    "http://localhost:4310",
    "http://localhost/?measure=0",
    "http://127.0.0.1/?measure=1&measure=1",
    "http://127.0.0.1/?token=hidden&measure=1",
    "http://localhost/r/sensitive?measure=1",
    "file://localhost/?measure=1",
  ]) {
    expect(optedIn(new URL(url))).toBeFalse();
  }
});

test("a successful timing update copies six durations only, without reading identities or other query data", () => {
  const sample = {
    loadMs: 50.2,
    witnessMs: 103,
    proveMs: 789,
    verifyMs: 45,
    totalMs: 999,
    confirmationMs: 900,
  };
  const key = ["private", "guest", "timing", "job", 1];
  const forbidden = () => {
    throw Error("attempt to read a private field");
  };
  for (const i of [1, 3, 4]) Object.defineProperty(key, i, { get: forbidden });
  const timing = {
    ...sample,
    get witness() {
      return forbidden();
    },
    session: "sensitive",
  };
  expect(claimSample(key, timing)).toEqual(sample);
  const other = ["private", "guest", "run", "job", 1];
  expect(
    claimSample(other, {
      get loadMs() {
        return forbidden();
      },
    }),
  ).toBeNull();
  for (const invalid of [-1, NaN, Number.POSITIVE_INFINITY, "300", undefined, null, {}, []]) {
    expect(claimSample(key, { ...sample, totalMs: invalid })).toBeNull();
  }
});

test("click samples are bounded, with separate estimates and native duration summaries", () => {
  const sample = new Clicks();
  expect(summary([])).toBeNull();
  expect(summary([4, 5, NaN, 1, 57, -2])).toEqual({ count: 4, median: 4.5, worst: 57 });
  sample.begin(100);
  sample.paint(100.2, 24);
  sample.frame(100, 133);
  sample.begin(140);
  sample.frame(140, 156);
  sample.paint(999, 400);
  sample.begin(160);
  sample.frame(160, 140);
  expect(sample.snapshot()).toEqual({
    frames: { count: 2, median: 24.5, worst: 33 },
    paints: { count: 1, median: 24, worst: 24 },
    latestFrame: 16,
    latestPaint: undefined,
  });
  sample.paint(140, 16);
  expect(sample.snapshot().latestPaint).toBe(16);
  for (let i = 0; i < 60; i++) {
    sample.begin(500 + i * 100);
    sample.frame(500 + i * 100, 500 + i * 100 + i);
  }
  expect(sample.snapshot().frames).toEqual({ count: 50, median: 34.5, worst: 59 });
  expect(sample.snapshot().paints).toBeNull();
  sample.clear();
  expect(sample.snapshot().frames).toBeNull();
});

const origin = "http://localhost:4310";
function row(name: string, transferSize = 1300) {
  return { name: origin + name, transferSize, encodedBodySize: 1000, decodedBodySize: 2000 };
}
test("ignore dynamic, remote and private resources. Ambiguous sizes do not establish a cold or cached response", () => {
  const data = [
    row("/_next/static/chunks/main.js"),
    row("/_next/static/media/font.woff2", 0),
    { ...row("/exhibits/dispatch.webp"), deliveryType: "cache" },
    { ...row("/exhibits/disbursement.glb", 300), responseStatus: 304 },
    row("/bay/ortho.jpg", 300),
    { ...row("/bay/relief.png", 0), workerStart: 1 },
    { ...row("/_next/static/chunks/hidden.css", 0), encodedBodySize: 0, decodedBodySize: 0 },
    row("/api/v1/guest-sessions"),
    row("/api/v1/runs/private"),
    row("/r/private"),
    row("/_next/static/chunks/main.js?token=private"),
    { ...row("/"), name: `${origin}.malicious.test/_next/static/chunks/main.js` },
    row("/proofs/worker.js"),
  ];
  expect(files(data, origin, "home")).toEqual({ transferred: 1, reused: 3, unknown: 3, bytes: 12000 });
});
test("a repeated proof load reports only the most recently observed public artifact set", () => {
  const resources = ["manifest.json", "worker.js", "payments.vk.json", "payments.wasm", "payments.zkey"];
  const first = resources.map((name) => row(`/proofs/${name}`));
  expect(files(first, origin, "proof", 5000)).toEqual({
    transferred: 0,
    reused: 0,
    unknown: 0,
    bytes: 0,
  });
  const second = resources.map((name) => row(`/proofs/${name}`, 0));
  expect(files(first, origin, "proof")).toEqual({ transferred: 5, reused: 0, unknown: 0, bytes: 10000 });
  expect(files([...first, ...second, row("/proofs/private.zkey")], origin, "proof")).toEqual({
    transferred: 0,
    reused: 5,
    unknown: 0,
    bytes: 10000,
  });
});
