import {
  type Asset,
  checkAsset,
  checkRelease,
  type SiteManifest,
  sha256,
} from "@steed/prover/artifacts";
import type { CoreTiming } from "@steed/prover/engine";
import {
  type Policy,
  type ProofBundle,
  ProofError,
  type ProofRequest,
  validBundle,
} from "@steed/prover/signals";
import { fetchParts } from "./parts";
import type { Operation, Response as WorkerResponse } from "./protocol";

export interface Progress {
  phase: "loading" | "proving" | "verifying" | "done";
  loaded: number;
  total: number;
}

/** Durations use a monotonic clock. Total includes worker startup and message transfer.
 * Verification-only requests have zero witness and proving times. */
export interface ProofTiming extends CoreTiming {
  loadMs: number;
  totalMs: number;
}

export interface WorkerOptions {
  /** Same-origin deployment directory, by default /proofs/. */
  baseUrl?: string;
  /** The hosting provider also gates the immutable artifact directory. */
  protectedPreview?: boolean;
  splitLargeAssets?: boolean;
  /** Trusted build pin. Never obtain this digest from the submitted proof. */
  manifestSha256: string;
  signal?: AbortSignal;
  onProgress?: (event: Progress) => void;
  /** One local observation on success, independent of the public proof bundle. */
  onTiming?: (timing: ProofTiming) => void;
}

const mismatch = (): never => {
  throw new ProofError("ARTIFACT_MISMATCH");
};

async function readAsset(
  url: URL,
  signal: AbortSignal,
  max: number,
  credentials: "same-origin" | "omit",
  notify?: (bytes: number) => void,
): Promise<Uint8Array<ArrayBuffer>> {
  const result = await fetch(url, {
    signal,
    redirect: "error",
    credentials,
    referrerPolicy: "no-referrer",
  });
  if (!result.ok || !result.body) return mismatch();
  const storage = new Uint8Array(max);
  const reader = result.body.getReader();
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > max) {
      await reader.cancel();
      return mismatch();
    }
    storage.set(value, size);
    size += value.length;
    notify?.(value.length);
  }
  return storage.subarray(0, size);
}

async function load(policy: Policy, proving: boolean, options: WorkerOptions, signal: AbortSignal) {
  const base = new URL(options.baseUrl ?? "/proofs/", window.location.href);
  if (
    base.origin !== window.location.origin ||
    !base.pathname.endsWith("/") ||
    base.search ||
    base.hash ||
    !/^[0-9a-f]{64}$/.test(options.manifestSha256)
  )
    return mismatch();
  const credentials = options.protectedPreview ? "same-origin" : "omit";
  const raw = await readAsset(new URL("manifest.json", base), signal, 32_768, credentials);
  if ((await sha256(raw)) !== options.manifestSha256) return mismatch();
  const site: SiteManifest = JSON.parse(new TextDecoder().decode(raw));
  checkRelease(site);
  if (site.worker?.file !== "worker.js") return mismatch();
  const circuit = site.policies[policy];
  const { worker } = site;
  const { wasm, zkey, vk } = circuit;
  const total = worker.bytes + vk.bytes + (proving ? wasm.bytes + zkey.bytes : 0);
  let loaded = 0;
  const progress = (phase: Progress["phase"]) => {
    if (!signal.aborted) options.onProgress?.({ phase, loaded, total });
  };
  const get = async (asset: Asset) => {
    if (!Number.isSafeInteger(asset.bytes) || asset.bytes < 1 || asset.bytes > 16_777_216)
      return mismatch();
    const bytes = await fetchParts(asset.file, asset.bytes, !!options.splitLargeAssets, (file, max) =>
      readAsset(new URL(file, base), signal, max, credentials, (size) => {
        loaded += size;
        progress("loading");
      }),
    );
    await checkAsset(asset, bytes);
    return bytes;
  };
  progress("loading");
  const [source, key, wasmData, zkeyData] = await Promise.all([
    get(worker),
    get(vk),
    proving ? get(wasm) : null,
    proving ? get(zkey) : null,
  ]);
  signal.throwIfAborted();
  return {
    source,
    progress,
    wasm: wasmData,
    zkey: zkeyData,
    vk: JSON.parse(new TextDecoder().decode(key)) as unknown,
  };
}

async function execute(
  action: { request: ProofRequest } | { bundle: ProofBundle },
  options: WorkerOptions,
): Promise<ProofBundle | boolean> {
  const started = performance.now();
  options.signal?.throwIfAborted();
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", cancel, { once: true });
  let worker: Worker | undefined;
  let objectUrl: string | undefined;
  try {
    const proving = "request" in action;
    const policy = proving ? action.request.witness.policy : action.bundle.policy;
    if (policy !== "mission" && policy !== "payments") throw new ProofError("EVIDENCE_INCOMPLETE");
    const loadStart = performance.now();
    const { source, progress, vk, wasm, zkey } = await load(policy, proving, options, signal);
    const loadMs = performance.now() - loadStart;
    let timing: CoreTiming | undefined;
    // Authenticate the executable before it receives any private input.
    objectUrl = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    worker = new Worker(objectUrl, { type: "module", name: `steed-${policy}` });
    const thread = worker;
    const result = await new Promise<ProofBundle | boolean>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      signal.throwIfAborted();
      thread.onmessage = ({ data }: MessageEvent<WorkerResponse>) => {
        if (signal.aborted) return;
        if (data.type === "verifying") progress("verifying");
        else if (
          proving &&
          data.type === "proof" &&
          validBundle(data.bundle) &&
          data.bundle.policy === policy
        ) {
          timing = data.timing;
          resolve(data.bundle);
        } else if (!proving && data.type === "verified" && typeof data.valid === "boolean") {
          timing = data.timing;
          resolve(data.valid);
        } else {
          reject(new ProofError(data.type === "failed" ? data.code : "WORKER_FAILED"));
        }
      };
      thread.onerror = (event) => {
        event.preventDefault();
        reject(new ProofError("WORKER_FAILED"));
      };
      thread.onmessageerror = () => reject(new ProofError("WORKER_FAILED"));
      progress(proving ? "proving" : "verifying");
      signal.throwIfAborted();
      if (proving && wasm && zkey) {
        const msg: Operation = { type: "prove", request: action.request, wasm, zkey, vk };
        thread.postMessage(msg, [wasm.buffer, zkey.buffer]);
      } else if (!proving) {
        const msg: Operation = { type: "verify", bundle: action.bundle, vk };
        thread.postMessage(msg);
      } else {
        reject(new ProofError("ARTIFACT_MISMATCH"));
      }
    });
    signal.throwIfAborted();
    const totalMs = performance.now() - started;
    progress("done");
    signal.throwIfAborted();
    if (result && timing && options.onTiming) {
      // Project just the five numeric fields, never forwarding worker payloads to diagnostics.
      const { witnessMs, proveMs, verifyMs } = timing;
      const sample = { loadMs, witnessMs, proveMs, verifyMs, totalMs };
      if (Object.values(sample).every((ms) => Number.isFinite(ms) && ms >= 0)) {
        try {
          options.onTiming(sample);
        } catch {
          // Optional diagnostics must not change whether a proof succeeds.
        }
      }
    }
    return result;
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw error instanceof ProofError ? error : new ProofError("WORKER_FAILED");
  } finally {
    options.signal?.removeEventListener("abort", cancel);
    controller.abort();
    worker?.terminate();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

export async function proveInWorker(
  request: ProofRequest,
  options: WorkerOptions,
): Promise<ProofBundle> {
  const result = await execute({ request }, options);
  if (typeof result === "boolean") throw new ProofError("WORKER_FAILED");
  return result;
}

/** A valid proof is only one check. Callers must also check the funded statement and ledger. */
export async function verifyInWorker(bundle: ProofBundle, options: WorkerOptions): Promise<boolean> {
  if (!validBundle(bundle)) return false;
  return (await execute({ bundle }, options)) === true;
}
