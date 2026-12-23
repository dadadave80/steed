import { prove, verifyProof } from "@steed/prover/engine";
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
      reply({ type: "verified", valid: await verifyProof(data.bundle, data.vk) });
    } else {
      const bundle = await prove(data.request, data, () => reply({ type: "verifying" }));
      reply({ type: "proof", bundle });
    }
  } catch (error) {
    // Neither raw inputs nor untrusted library errors can cross this boundary.
    reply({ type: "failed", code: error instanceof ProofError ? error.code : "INVALID_PROOF" });
  } finally {
    scope.close();
  }
};
