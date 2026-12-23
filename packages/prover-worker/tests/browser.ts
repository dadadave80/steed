// Only the optional loopback test command receives public synthetic vectors.

import { proofInputs } from "@steed/prover";
import { EXAMPLE_CONTEXT, exampleMission, examplePayments } from "@steed/prover/fixtures";
import { type Progress, type ProofTiming, proveInWorker, verifyInWorker } from "../src";

const report = document.querySelector("pre")!;
const manifestSha256 = report.dataset.pin!;
const options = { manifestSha256 };
const example = { context: EXAMPLE_CONTEXT, witness: exampleMission() };
const log = (line: string) => {
  report.textContent += `${line}\n`;
};
function check(ok: boolean, message: string) {
  if (!ok) throw new Error(message);
}
async function rejected(work: Promise<unknown>, code: string) {
  try {
    await work;
  } catch (e) {
    if (e instanceof Error && (e.message === code || e.name === code)) return;
    throw e;
  }
  throw new Error(`Expected rejection: ${code}`);
}

async function benchmark() {
  for (const witness of [exampleMission(), examplePayments()]) {
    const cold: ProofTiming[] = [];
    const warm: ProofTiming[] = [];
    for (let i = 1; i <= 5; i++) {
      // Each pair starts at a fresh asset URL. Every attempt starts a new Worker.
      const baseUrl = `/bench-${witness.policy}-${i}/`;
      for (const timings of [cold, warm]) {
        await proveInWorker(
          { context: EXAMPLE_CONTEXT, witness },
          {
            ...options,
            baseUrl,
            onTiming: (timing) => timings.push(timing),
          },
        );
      }
    }
    for (const [label, values] of [
      ["cold", cold],
      ["warm", warm],
    ] as const) {
      check(values.length === 5, "Missing benchmark measurement");
      for (const field of ["loadMs", "witnessMs", "proveMs", "verifyMs", "totalMs"] as const) {
        const durations = values.map((timing) => Math.round(timing[field]));
        const sorted = [...durations].sort((a, b) => a - b);
        log(
          [
            witness.policy,
            label,
            field,
            durations.join("/"),
            `median ${sorted[2]}`,
            `worst ${sorted[4]}`,
          ].join(" · "),
        );
      }
    }
  }
}

async function exercise() {
  const result: string[] = [];
  for (const witness of [
    exampleMission(),
    exampleMission(0),
    examplePayments(),
    examplePayments(true),
  ]) {
    const times: ProofTiming[] = [];
    let total = 0;
    const onProgress = ({ phase, loaded, total: size }: Progress) => {
      total = size;
      if (phase === "done") check(loaded === total, "Missing download bytes");
    };
    const request = { context: EXAMPLE_CONTEXT, witness };
    const bundle = await proveInWorker(request, {
      ...options,
      onProgress,
      onTiming: (event) => times.push(event),
    });
    check(times.length === 1, "Missing worker timing");
    check(
      Object.keys(bundle).sort().join(",") === "policy,proof,publicSignals",
      "Unexpected private output",
    );
    check(
      Object.values(bundle).every((value) => value !== witness.policySalt),
      "Witness returned",
    );
    check(
      JSON.stringify(bundle.publicSignals) === JSON.stringify(proofInputs(request).publicSignals),
      "Signal order",
    );
    check(await verifyInWorker(bundle, options), "Independent proof verification failed");
    const changed = proofInputs({ witness, context: "99".repeat(32) });
    check(
      !(await verifyInWorker({ ...bundle, publicSignals: changed.publicSignals }, options)),
      "Wrong context",
    );
    if (report.dataset.capture) {
      const accepted = await fetch(report.dataset.capture, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bundle),
      });
      check(accepted.ok, "Loopback verification failed");
    }
    result.push(bundle.publicSignals[0]);
    const { loadMs, witnessMs, proveMs, verifyMs, totalMs } = times[0]!;
    log(
      [
        bundle.policy,
        bundle.publicSignals[0],
        `${total} bytes`,
        `load ${Math.round(loadMs)}ms`,
        `witness ${Math.round(witnessMs)}ms`,
        `prove ${Math.round(proveMs)}ms`,
        `verify ${Math.round(verifyMs)}ms`,
        `total ${Math.round(totalMs)}ms`,
      ].join(" · "),
    );
  }
  check(result.join(",") === "0,1,3,4", "Unexpected outcomes");
  await rejected(proveInWorker(example, { manifestSha256: "0".repeat(64) }), "ARTIFACT_MISMATCH");
  await rejected(proveInWorker(example, { ...options, baseUrl: "/corrupt/" }), "ARTIFACT_MISMATCH");
  log("Rejected stale manifest and changed Wasm");
  const controller = new AbortController();
  await rejected(
    proveInWorker(example, {
      ...options,
      signal: controller.signal,
      onProgress: ({ phase }) => {
        if (phase === "proving") controller.abort();
      },
    }),
    "AbortError",
  );
  const resumed = await proveInWorker(example, options);
  check(resumed.publicSignals[0] === "0", "Unable to resume");
  log("Cancellation and fresh restart passed");
  if (report.dataset.capture) log("Browser vectors verified in Bun");
  if (report.dataset.bench === "yes") await benchmark();
  report.dataset.status = "passed";
  log("PASS");
}

exercise().catch((error) => {
  report.dataset.status = "failed";
  log(`FAIL ${String(error)}`);
});
