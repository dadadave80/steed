# Verifying Steed proofs

The bundled Groth16 artifacts are **Testnet only**. Each circuit has a separate public proving key from a single local phase-two contribution. The transcript can be verified, but a single contributor offers no independent guarantee that the setup randomness was discarded. Do not use these keys to settle real funds.

## Run the frozen release

Run these commands at the repository root with the pinned Bun version.

```sh
bun install --frozen-lockfile
bun packages/prover/scripts/artifacts.ts
bun test packages/prover
bun packages/prover-worker/scripts/browser.ts --bench --vectors
```

The offline build checks the release manifest against its SHA-256 pin, checks the circuit sources, public keys, witness Wasm files and example proofs, then compiles a self-contained browser worker. Serve the contents of `circuits/artifacts/local/site/` at the same origin under `/proofs/`. Bind the **site** manifest digest printed by this command into the app build. It covers the worker as well as the circuit artifacts. Keep the site and the app from the same build together. The browser authenticates executable bytes before posting a witness to its worker. The content security policy must permit same-origin fetches, Blob workers and Wasm compilation.

The last command prints a temporary loopback URL. Open it in a browser and wait for `PASS`. It checks both outcomes per policy, a changed context with a recomputed binding, stale assets, cancellation and restart. Stop the server with Ctrl-C.

- `--bench` adds five pairs of runs per policy. Each pair visits a fresh asset URL and then repeats it with normal browser caching. Times include a new worker and local proof verification. These figures exclude Stellar submission, network confirmation and external hosting latency.
- `--vectors` sends only the four public synthetic proof bundles back to this loopback server. The server checks the exact expected signals, verifies the proofs again in Bun and writes them in a fresh ignored directory. Each run accepts one set. Without this flag the harness serves files read-only.
- `release/` contains the public keys, witness Wasm files, public proof vectors and pinned manifest. Existing deployments and archives need those exact keys. Fresh proofs use randomness, so compare the ordered signals and verify the proof instead of comparing proof bytes.

## Check the setup independently

```sh
bun packages/prover/scripts/ceremony.ts audit
```

This check requires Circom 2.2.3. On first run it fetches the published power-13 Powers of Tau file listed in the manifest, checks its BLAKE2b digest, and verifies its contributions with snarkjs. The audit recompiles with `--O2 --inspect`, checks the public signal order, verifies each proving key against its R1CS and the phase-one transcript, exports the verification keys, compares all fingerprints with the frozen release, and generates fresh local proofs. The Circom inspector can flag the unused lower outputs of circomlib's bit decomposition inside the distance comparator. The comparator reads its top bit and the decomposition constrains the input.

The optional `probe` command runs a small interoperability circuit. The optional `generate` command creates a different test-only key set with fresh randomness. Both write to new ignored directories, leaving the checked-in release unchanged. Neither command is necessary for the application.

## Read a proof

`@steed/prover-worker` exposes `proveInWorker(request, options)` and `verifyInWorker(bundle, options)`. Pass the trusted `manifestSha256`, an optional `AbortSignal` as `signal`, and an optional `onProgress` callback. A returned bundle contains exactly `policy`, a snarkjs JSON `proof`, and six decimal strings in `publicSignals`.

| Index | Meaning                                                                        |
| ----- | ------------------------------------------------------------------------------ |
| 0     | Mission compliance bit or count of qualifying payments                         |
| 1     | Salted policy commitment                                                       |
| 2     | Committed sample log or cumulative payment root                                |
| 3     | Circuit-computed Poseidon binding over the policy salt, both roots and context |
| 4, 5  | High and low 128-bit limbs of the full claim digest, big-endian                |

`matchesStatement` checks externally determined fields, while `verifyInWorker` checks the proof against the pinned key for that policy. A receipt reader also needs the funded terms, authenticated evidence source, expected claim revision and ledger result. A proof by itself says nothing about whether a transfer settled.

- **Mission** uses sixteen ordered samples, one every 30 simulated seconds starting at zero. The horizontal distance from each reference point must be at most 50 m for a compliant result. Each signed metre coordinate lies between −25,000 and 25,000. The circuit adds 25,000 per axis, packs x below y in a 32-bit pair and groups four pairs per 128-bit word, earliest pair first in the low bits. Policy and evidence use distinct Poseidon domains and salts. The contract separately authenticates the simulator and receiving dock. No continuous path, altitude or physical flight is certified.
- **Payments** uses a salted roster of four distinct nonzero 32-byte ticket digests and up to eight distinct confirmed records in source order. The evidence root starts at zero and appends each digest with circomlib Poseidon over the previous root and both limbs. The circuit counts the intersection. Invoice rows never enter the proof. The caller must authenticate the root against the funded payment source. Stellar transfer data remains public.

Keep private inputs and salts in the execution workspace. The deterministic examples under `@steed/prover/fixtures` are public test data. Never reuse those salts for an agreement.
