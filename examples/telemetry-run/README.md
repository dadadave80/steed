# Synthetic Bay flight log

From the repository root with Bun 1.5.0 and the locked workspace dependencies installed, run

```sh
bun --no-env-file --no-install examples/telemetry-run/index.ts
bun --no-env-file --no-install test examples/telemetry-run
```

The example runs entirely offline. It reads the synthetic fixtures in `fixture.ts` and the pinned proof files in `circuits/release/`. It accepts no external logs and needs no device, account, network or running service.

Each fixture contains the horizontal position and timestamp fields from 16 synthetic, already decoded MAVLink `GLOBAL_POSITION_INT` messages (ID 33). Latitude and longitude use ten-millionths of a degree. Boot-clock timestamps start at 4,500 ms and advance by 30,000 ms. The launch time and fix-valid flags are separate synthetic inputs. The [telemetry adapter](../../packages/telemetry/README.md) maps those records to the same integer-metre Bay grid as the simulated delivery.

The tests compare every mapped position and timestamp with the simulator. The example generates and verifies a fresh local Groth16 proof for each complete log.

| Synthetic log    | Point 11 at 05:00 | Result                                     |
| ---------------- | ----------------- | ------------------------------------------ |
| Inside           | 0 m from plan     | Outcome 1. All 16 points are within 50 m.  |
| Exception        | 75 m from plan    | Outcome 0. Only point 11 exceeds 50 m.     |
| Point 11 removed | Missing           | Rejected before proving. No interpolation. |

The threshold includes exactly 50 m. The proof checks scheduled positions only. It cannot establish the path between samples, sensor identity, fix quality, flight clearance, delivery or settlement. The example uses public test salts, a public test context and a test-only proof setup. It issues no signatures, transactions or payments.
