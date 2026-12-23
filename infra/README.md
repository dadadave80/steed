# Running Steed on Vercel Services

Use the repository root as the Vercel project directory. All three HTTP services build from this directory. The shared [service configuration](../vercel.json) selects three targets in [one Dockerfile](Dockerfile).

| Service | Public traffic                                          | Process                                              |
| ------- | ------------------------------------------------------- | ---------------------------------------------------- |
| web     | All paths after the API rules                           | Standalone Next.js under Bun                         |
| api     | `/api/v1` and `/api/v1/*`, including payment challenges | Hono under Bun                                       |
| worker  | None                                                    | Signed, bounded `POST /jobs` deliveries from the API |

The API receives the private worker base URL in `STEED_WORKER_URL` through a [service binding](https://vercel.com/docs/services/bindings). Leave this variable unset in project settings. Each delivery still requires its signature. The worker polls its PostgreSQL outbox while active. Instances can scale to zero, so polling cannot guarantee an exact automatic close time. A later authenticated request can resume due work for its own run.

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

### Rehearse from a clean checkout without Docker

Run the following from a committed revision with a warm Bun dependency cache.

```sh
bun --no-env-file --no-install infra/test/preflight.ts --offline
```

Omit `--offline` to allow dependency installation on a new machine. The command archives only the tracked build inputs selected by the committed `.dockerignore`. It runs the pinned MPP postinstall, validates the proof release and rebuilds Next.js in a fresh temporary directory. Bun may report a blocked `@stellar/mpp` prepare script. The workspace verifies that dependency’s source hash and compiles its Charge exports in `packages/paid-service/scripts/build-mpp.ts`. Keep the upstream script blocked. The isolated build path provides Bun and shell utilities. Local databases, credentials and uncommitted changes stay outside the build. The command removes its own temporary files when it exits.

The check runs standalone Next.js on a loopback port, confirms the public deployment is rendered, reassembles the split payment proving key and verifies image and model downloads. It follows the guide links to all three saved Testnet examples and their earlier revisions, confirms each public receipt ID and compares the license notices served by Next.js and included in the runtime to the originals. It checks browser assets for server configuration references and enforces a 4 MiB budget per static file to stay under the [buffered response limit](https://vercel.com/docs/errors/function_response_payload_too_large).

The API and worker share one runtime image. The check imports the Testnet entry point outside the build tree, creates synthetic Testnet settings and exercises both services using in-memory SQLite with outbound HTTP blocked. It verifies the read-only guard, public release and private worker routes. It does not exercise PostgreSQL, Linux binaries, Docker's ignore parser, Vercel ingress or the live Stellar ledger. Native contract builds belong to provisioning. The runtime loads the public proof manifest and both verifier keys.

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
