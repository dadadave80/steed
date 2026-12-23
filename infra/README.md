# Running Steed on Vercel Services

Use the repository root as the Vercel project directory. All three HTTP services build from this directory. The shared [service configuration](../vercel.json) selects three targets in [one Dockerfile](Dockerfile).

| Service | Public traffic                                          | Process                                              |
| ------- | ------------------------------------------------------- | ---------------------------------------------------- |
| web     | All paths after the API rules                           | Standalone Next.js under Bun                         |
| api     | `/api/v1` and `/api/v1/*`, including payment challenges | Hono under Bun                                       |
| worker  | None                                                    | Signed, bounded `POST /jobs` deliveries from the API |

The API receives the private worker base URL in `STEED_WORKER_URL` through a [service binding](https://vercel.com/docs/services/bindings). Leave this variable unset in project settings. Each delivery still requires its signature. Workers can scale to zero. Keep durable operation state and retries in PostgreSQL. There is no daemon or scheduled task.

## Build and check locally

Use Bun 1.5.0. Run these commands at the repository root.

```sh
bun install --frozen-lockfile
bun test infra/test
bun run --bun tsc -p infra/tsconfig.json --noEmit
docker build --platform linux/amd64 -f infra/Dockerfile --target web -t steed-web .
docker build --platform linux/amd64 -f infra/Dockerfile --target api -t steed-api .
docker build --platform linux/amd64 -f infra/Dockerfile --target worker -t steed-worker .
docker run --rm -p 127.0.0.1:8080:8080 steed-web
```

The web image alone can serve the interface. It has no API proxy. Use the service router to exercise the API. With a running Docker daemon, `vercel dev --local` uses the local service definitions without linking a cloud project. Keep Testnet writes disabled outside an authorized test.

For a local build check without Docker, choose a fresh name for the temporary context. This copies selected tracked inputs into an ignored directory and runs the same workspace scripts. It does not exercise the Linux image or Vercel ingress.

```sh
bun infra/test/context.ts host
(
  cd infra/.work/host
  export STEED_HOSTED=1 NEXT_TELEMETRY_DISABLED=1
  bun install --frozen-lockfile --linker isolated
  bun run proofs:build
  bun scripts/stage.ts
  (cd apps/web && bun run build)
  bun infra/check-assets.ts
  bun infra/runtime.ts
)
bun infra/test/web-smoke.ts infra/.work/host
```

The frozen install runs the pinned MPP postinstall. The proof build checks the trusted release manifest, sources, assets and proof vectors. The web build verifies every staged proof asset after reassembly. It also checks public and compiled static files against a 4 MiB budget to stay below the [buffered response limit](https://vercel.com/docs/errors/function_response_payload_too_large). The smoke test starts only the extracted bundle on loopback, exercises web routes and hashes the downloaded two-part payments key.

The API and worker images keep the runtime packages, audited MPP output, public manifest and verifier keys. Native contract builds belong to provisioning. Hosted Testnet verification checks the ledger code against the deployment pin. The local Rust host, `target/`, prover binaries and Next.js stay out of these images.

## Configure an authorized release

Select one stable HTTPS origin. Use a separate database, keys and passkey origin for any independent environment. Set production credentials only on the intended production environment. Disable automatic deployments for untrusted changes. Never pass credentials as build arguments or commit local secrets.

| Setting                                                           | Value                                                                                                                                                                 |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                                                            | Set **8080** at project level for each deployed environment. [Container routing](https://vercel.com/docs/functions/runtimes/container) otherwise defaults to port 80. |
| `STEED_NETWORK`                                                   | `testnet`                                                                                                                                                             |
| `STEED_ORIGIN`                                                    | The exact HTTPS origin assigned to this release, without a trailing slash                                                                                             |
| `STEED_TESTNET_CONFIG`                                            | Private configuration from the provisioner's owner-only `server.env`                                                                                                  |
| `STEED_TESTNET_PIN`                                               | Lowercase SHA-256 from `deployment.sha256`, checked independently                                                                                                     |
| `STEED_PUBLIC_DEPLOYMENT`                                         | Public JSON object from `deployment.json`, serialized as one string                                                                                                   |
| `STEED_DATABASE_URL`                                              | Managed PostgreSQL connection string with TLS                                                                                                                         |
| `STEED_DATABASE_KEY`                                              | Independent 32-byte database encryption key, 64 lowercase hexadecimal characters                                                                                      |
| `STEED_WORKER_SECRET`                                             | Independent 32-byte delivery signing key, 64 lowercase hexadecimal characters                                                                                         |
| `STEED_GATEWAY_MODEL`, `STEED_GATEWAY_KEY`, `STEED_GATEWAY_LIMIT` | Optional hosted planner settings. Leave unset for a deployment without model calls.                                                                                   |
| `STEED_TESTNET_WRITES`                                            | Set to `enabled` only when Testnet writes are explicitly authorized.                                                                                                  |

The Dockerfile sets `STEED_HOSTED` and the API and worker roles. Do not override `STEED_SERVICE` at project level. Vercel Services share project environment variables. The web launcher passes only public release data and runtime settings into Next.js. A shared project still places the containers within one trust boundary.

Read `bun packages/provision/src/cli.ts --help` for release configuration and reset handling. Confirm the public pin, API health at `/api/v1/health`, rejection of a public `POST /jobs` and the correct passkey origin before permitting test activity. A failed or stale deployment pin requires investigation before enabling new funding.

## Eligibility and limits

[Vercel Services](https://vercel.com/docs/services) and [Container Runtime](https://vercel.com/docs/functions/runtimes/container) are in beta across plans. Check [Hobby eligibility](https://vercel.com/legal/terms), current allowances and the PostgreSQL provider's terms before choosing a free environment. Hobby is restricted to personal or noncommercial use. No hostname, account, database, paid quota or sponsor balance is included here.

[Hobby Fluid compute](https://vercel.com/docs/functions/limitations) allows up to 300 seconds and 2 GB per function. Keep the complete API request and its worker delivery within that duration. Check [service request usage](https://vercel.com/docs/services/pricing) and [container registry storage and image limits](https://vercel.com/docs/container-registry/limits-and-pricing), including the Hobby limit of 50 images per repository. Review these before enabling automated builds or a paid plan.
