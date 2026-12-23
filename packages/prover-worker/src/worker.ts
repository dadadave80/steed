import { proveWithTiming, verifyProof } from "@steed/prover/engine";
import { ProofError } from "@steed/prover/signals";
import type { Operation, Response } from "./protocol";

// Keep the worker entry consumable by a root project with only the DOM lib.
const scope: {
  onmessage: ((event: MessageEvent<Operation>) => void) | null;
  postMessage(message: Response): void;
  close(): void;
} = self;
const reply = (message: Response) => scope.postMessage(message);

// snarkjs exposes the singleThread option for proving. Its verifier detects
// Worker support separately. Keep this disposable worker single-threaded too.
Object.defineProperty(scope, "Worker", { value: undefined });

scope.onmessage = async ({ data }: MessageEvent<Operation>) => {
  scope.onmessage = null;
  try {
    if (data.type === "verify") {
      const start = performance.now();
      const valid = await verifyProof(data.bundle, data.vk);
      const timing = { witnessMs: 0, proveMs: 0, verifyMs: performance.now() - start };
      reply({ type: "verified", valid, timing });
    } else {
      const { bundle, timing } = await proveWithTiming(data.request, data, () =>
        reply({ type: "verifying" }),
      );
      reply({ type: "proof", bundle, timing });
    }
  } catch (error) {
    // Neither raw inputs nor untrusted library errors can cross this boundary.
    reply({ type: "failed", code: error instanceof ProofError ? error.code : "INVALID_PROOF" });
  } finally {
    scope.close();
  }
};
