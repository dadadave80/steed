// The simulated logger of the browser, and the prover behind it. A trip's readings and its record's salt
// are given to nothing here but the proof worker of this page.
import { passes, proofRequest, type Raw, sealRecord, sixteen, toFiling } from "@steed/mission/waybill";
import { rawDigest } from "@steed/schema";
import type { Filing } from "@steed/sdk/waybill-types";
import { Keypair } from "@stellar/stellar-sdk";
import { protectedPreview } from "../mode";
import type { Logger, Trace } from "./play";

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const step = (trace: Pick<Trace, "pickedAt" | "deliveredAt">) =>
  Math.floor(((trace.deliveredAt - trace.pickedAt) * 1000) / 15);

/** What every logger does the same way: its key, its 16 readings and the rule. */
export const readings: Pick<Logger, "key" | "slots" | "fails"> = {
  key: (seed) => hex(Keypair.fromRawEd25519Seed(rawDigest(seed) as Buffer).rawPublicKey()),
  slots: (trace) => sixteen(trace.readings, trace.pickedAt, step(trace), trace.deliveredAt),
  fails: (slot) => !passes(slot),
};

/** 16 readings nobody measured: all at 4.60 °C, with the seal closed in every one or opened in every one. */
export const invented = (trace: Pick<Trace, "pickedAt" | "deliveredAt">, cold: boolean): Raw[] =>
  Array.from({ length: 16 }, (_, n) => ({
    at: trace.pickedAt * 1000 + n * step(trace),
    centi: 460,
    opened: !cold,
  }));

const options = () => ({
  manifestSha256: process.env.NEXT_PUBLIC_PROOFS_HASH as string,
  protectedPreview: protectedPreview(),
  splitLargeAssets: process.env.NEXT_PUBLIC_SPLIT_PROOFS === "1",
});
async function filed(trace: Trace, raw: readonly Raw[], salt: string): Promise<Filing> {
  const record = sealRecord({
    id: trace.id,
    loggerSeed: trace.seed,
    raw,
    pickedAt: trace.pickedAt,
    deliveredAt: trace.deliveredAt,
    salt,
  });
  const { proveInWorker } = await import("@steed/prover-worker");
  return toFiling(record, await proveInWorker(proofRequest(record), options()));
}

let warmed = false;
/**
 * Asks for the proof files once, so the browser has them before the first proof. The worker checks every
 * byte again when it loads them. A file that does not come only costs the wait later.
 */
function warm() {
  if (warmed || typeof window === "undefined") return;
  warmed = true;
  const { protectedPreview: gated, splitLargeAssets } = options();
  const get = (file: string) =>
    fetch(new URL(file, new URL("/proofs/", window.location.href)), {
      redirect: "error",
      credentials: gated ? "same-origin" : "omit",
      referrerPolicy: "no-referrer",
    });
  void (async () => {
    await import("@steed/prover-worker");
    const site = await (await get("manifest.json")).json();
    const { wasm, zkey, vk } = site.policies.mission;
    for (const { file, bytes } of [site.worker, vk, wasm, zkey]) {
      const parts = splitLargeAssets ? Math.ceil(bytes / 4_194_304) : 1;
      for (let part = 1; part <= parts; part++)
        void get(parts === 1 ? file : `${file}.part${part}`)
          .then((found) => found.arrayBuffer())
          .catch(() => {});
    }
  })().catch(() => {});
}

/** The logger of a real build. Each proof is made in this browser, by the worker. */
export const logger: Logger = {
  ...readings,
  file: (trace) => filed(trace, trace.readings, trace.salt),
  forge: (trace, cold) =>
    filed(trace, invented(trace, cold), hex(crypto.getRandomValues(new Uint8Array(32)))),
  warm,
};
