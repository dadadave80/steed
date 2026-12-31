# Running Steed on Vercel Services

The shared [service configuration](../vercel.json) selects four targets in [one Dockerfile](Dockerfile). Deploy the filtered export below with the exported directory as the project root.

| Service | Public traffic                | Process                                              |
| ------- | ----------------------------- | ---------------------------------------------------- |
| web     | All paths after the API rules | Standalone Next.js under Bun                         |
| api     | `/api/v1` and `/api/v1/*`     | Hono under Bun                                       |
| worker  | None                          | Signed, bounded `POST /jobs` deliveries from the API |
| paid    | None                          | Signed x402 and MPP report requests from the worker  |

[Service bindings](https://vercel.com/docs/services/bindings) supply `STEED_WORKER_URL` to the API and `STEED_PAID_URL` to the worker. Leave both unset in project settings. Each service requires its binding at startup. The worker sends report requests only through the paid binding. It never follows redirects or retries against the public site.

The worker and paid service authenticate the same HTTPS report URL under `STEED_ORIGIN` even when the internal transport uses another host. Keep the public origin, release, database and keys identical across services. Deploy the new worker and paid service together. Their request signatures cover the canonical URL. Existing report authorizations and receipts keep the original resource identity.

The worker polls its PostgreSQL outbox while active. Instances can scale to zero, so polling cannot guarantee an exact automatic close time. A later authenticated request can resume due work for its own run.

## Build and check locally

Use Bun 1.5.0. Run these commands at the repository root.

```sh
bun install --frozen-lockfile
bun test infra/test
bun run --bun tsc -p infra/tsconfig.json --noEmit
docker build --platform linux/amd64 -f infra/Dockerfile --target web -t steed-web .
docker build --platform linux/amd64 -f infra/Dockerfile --target api -t steed-api .
docker build --platform linux/amd64 -f infra/Dockerfile --target worker -t steed-worker .
docker build --platform linux/amd64 -f infra/Dockerfile --target paid -t steed-paid .
docker run --rm -p 127.0.0.1:8080:8080 steed-web
```

The web image alone can serve the interface. It has no API proxy. Use the service router to exercise the API. With a running Docker daemon, `vercel dev --local` uses the local service definitions without linking a cloud project. Keep Testnet writes disabled outside an authorized test.

### Rehearse from a clean checkout without Docker

Run the following from a committed revision with a warm Bun dependency cache.

```sh
bun --no-env-file --no-install infra/test/preflight.ts --offline
```

Omit `--offline` to allow dependency installation on a new machine. The command archives only the tracked build inputs selected by the committed `infra/build-inputs.txt`. It runs the pinned MPP postinstall, validates the proof release and rebuilds Next.js in a fresh temporary directory. Bun may report a blocked `@stellar/mpp` prepare script. The workspace verifies that dependency’s source hash and compiles its Charge exports in `packages/paid-service/scripts/build-mpp.ts`. Keep the upstream script blocked. The isolated build path provides Bun and shell utilities. Local databases, credentials and uncommitted changes stay outside the build. The command removes its own temporary files when it exits.

The check runs standalone Next.js on a loopback port, confirms the public deployment is rendered, reassembles the split payment proving key and verifies image and model downloads. It follows the guide links to all six saved Testnet examples and their earlier revisions, confirms each public receipt ID and compares the license notices served by Next.js and included in the runtime to the originals. It checks browser assets for server configuration references and enforces a 4 MiB budget per static file to stay under the [buffered response limit](https://vercel.com/docs/errors/function_response_payload_too_large).

The API, worker and paid service share one runtime image. The check imports the Testnet entry point outside the build tree, creates synthetic Testnet settings and exercises these roles using in-memory SQLite with outbound HTTP blocked. It verifies the read-only guard, public release and private worker and report routes. Run `bun test apps/runtime/test/paid-recovery.test.ts` to exercise both payment rails across separate Hono instances with mocked ledger access and lost responses. These checks exclude PostgreSQL, Linux binaries, Docker's ignore parser, Vercel ingress and the live Stellar ledger. Native contract builds belong to provisioning. The runtime loads the public proof manifest and both verifier keys.

### Files that enter the build

`infra/build-inputs.txt` holds the rules. `.dockerignore` is written from it and names every file, because Vercel's builder skips folders that only a wildcard reaches. After you add, rename or remove a file that belongs in the build, write it again. A test fails when it is out of date.

```sh
bun --no-env-file infra/dockerignore.ts
```

### Export the four services for Vercel

Use a new directory outside Git. The same preflight can produce the service build inputs after the checks pass.

```sh
packet=$(mktemp -d)
bun --no-env-file --no-install infra/test/preflight.ts --offline --output "$packet/services"
```

The export contains the selected tracked files, `vercel.json` and a generated `.dockerignore`. It names every included directory explicitly. Buildah can otherwise skip whole workspaces when an exclusion precedes a wildcard exception. The top-level directory is private. Source files inside it are readable by the container's unprivileged Bun process. Use a separate project link for the export and check the file list with `vercel deploy --dry --json` before uploading. Keep environment files, credentials and installed dependencies out of the export.

## Package the saved Testnet examples separately

The archive preview runs just the web container. It serves six saved Testnet agreements, ten receipt revisions, the proof lab, a ten-step budget history, four refund checks and a browser verifier. It cannot fund an agreement, enroll a passkey or sign in to a workspace. The proof lab creates synthetic proofs in a local browser worker. Only the public circuit Wasm and proving keys pinned by the release manifest ship alongside the two verifier keys. Payment key chunks are reassembled and checked against the full digest. The preview holds no contract signing authority.

With the pinned Bun version and a warm package cache, run the local rehearsal from a committed revision.

```sh
bun --no-env-file --no-install infra/archive-preview.ts --offline
```

To keep the verified build inputs, specify a new directory outside every Git working tree. Its parent must already exist. The command writes the directory only after the checks succeed.

```sh
preview=$(mktemp -d)
bun --no-env-file --no-install infra/archive-preview.ts --offline --output "$preview/web"
```

The tool selects tracked, regular files from the [archive allowlist](archive/inputs.ts) and checks all eight public JSON files against their reviewed hashes. It trims workspace manifests to the web graph, compares each dependency resolution with the original lockfile and installs with lifecycle scripts disabled. The browser client, desk types and wire types remain for Next.js type checking. API handlers, database connections, worker services, private settings and repository metadata stay outside the directory.

The rehearsal compiles standalone Next.js with `STEED_HOSTED=1` and `STEED_ARCHIVE_ONLY=1`, then serves it on loopback. It follows the saved receipt links, verifies the bundled worker against each saved proof and checks that unknown receipts, live runs and API requests return 404. This tests the host's Bun runtime. To check the actual Linux image with a Docker daemon, build from the exported directory.

```sh
docker build --platform linux/amd64 --target web -t steed-archive "$preview/web"
docker run --rm -e PORT=8080 -p 127.0.0.1:8080:8080 steed-archive
```

### Download and rebuild the web preview

In archive mode, `/docs` links to the [source build instructions](archive/README.md), license terms and notices through the download and its companion links. Download `/licenses/steed-source.tar.gz` and extract it into an empty directory. Follow the included `README.md` with Bun 1.5.0. No original checkout or environment file is needed.

During staging, Bun reads only the sorted packet index and creates a reproducible tarball at `apps/web/steed-source.tar.gz`. The tarball contains the reduced frozen lockfile, the exact site inputs and the included license files. It excludes generated artifacts, itself and installed dependencies. The server streams this prebuilt download directly. This avoids buffering the archive inside the function and keeps ordinary public files within the existing file-size budget. To serve the source separately, copy that same tarball to the desired static download location.

For an authorized preview, upload **only the contents of the exported web directory** to a separate Vercel Services project without secrets, service bindings, integrations or custom build commands. Keep the build inputs private. The generated `vercel.json` routes every request to `Dockerfile#web`. The Linux build and launcher both pin archive mode. The server defaults to port 80 and honors `PORT=8080` when configured. Check for the **Testnet archive** label at `/examples`, open a receipt and verify it. Confirm `/api/v1/health` and `/jobs` return 404. The repository's root configuration still targets all four services.

## Sponsorship limits

Set `STEED_SPONSORSHIP=public` for writable, stable hosted Testnet services. Missing or invalid configuration fails at startup. A local operator can opt in with the same setting. This flag selects admission limits. It does not start a deployment or enable Testnet signing by itself. The protected guest rehearsal uses a separate deployment scope.

| Whole Testnet XLM                | Default ceiling | Optional lower limit                |
| -------------------------------- | --------------: | ----------------------------------- |
| Per deployment epoch             |           2,000 | `STEED_SPONSOR_EPOCH_XLM`           |
| Per rolling hour                 |             500 | `STEED_SPONSOR_HOUR_XLM`            |
| Per workspace across the epoch   |             288 | `STEED_SPONSOR_WORKSPACE_EPOCH_XLM` |
| Per workspace per rolling hour   |             144 | `STEED_SPONSOR_WORKSPACE_HOUR_XLM`  |
| Start allowance across the epoch |             100 | `STEED_SPONSOR_FEES_XLM`            |

Each accepted flight reserves 100 XLM and each payment job reserves 44 XLM. The start allowance also charges two units per admitted start, including permanently failed starts. This estimates fee exposure and does not measure actual network charges. Retries, passkey sponsorship, provisioning and any model costs have separate controls. A run that definitively failed before funding releases its principal and fee reservation. A refund after funding does not reset gross authority. An existing epoch retains the tightest limits accepted by any replica. Restarting a process cannot raise those limits.

New funding pauses when the applicable limits prevent admission. Resuming an interrupted request uses its original identifier. Existing jobs can still submit evidence, correct a missing payment, claim and recover their unused balance. A job admission pause preserves sign-in, new companies and owner changes. They have the separate limits below. Disabling Testnet writes, losing database access or turning off the worker has different effects.

### New companies and passkeys

A company made with a passkey is paid for by its own fee payer. These limits are per UTC day and are kept in the database, so all API replicas share them.

| Counted                                                              | Limit |
| -------------------------------------------------------------------- | ----: |
| Every passkey change for everybody: new companies, backups, removals |    48 |
| New companies for everybody, within those 48                         |    32 |
| Passkey changes from one network address                             |    12 |
| Passkey changes in one workspace                                     |     8 |
| Changes that are being sent at the same time                         |     3 |

At least 16 of the 48 are therefore left for the owners of companies that exist. A failed attempt stays counted. A spent demo budget, or old demo contracts that have expired, stop no new company. Setting `STEED_TESTNET_WRITES` to `disabled` and deploying again stops them all, and every other write too.

One company is sent at a time. A second one waits up to 20 seconds for its turn. After that the page says that Steed is busy and that nothing was sent. The next press uses the same new passkey, within an hour and while the page stays open.

The network address is the first entry of `X-Forwarded-For`, which the host must set itself and must not take from the visitor. It is stored only as a keyed digest that changes every day. When a request has no address, its limit for one network is off, and the log says so at most once an hour: `Steed: a request came without a network address`. Look for that line after every first deployment on a new host. The limits for everybody still apply. Vercel [sets this header itself](https://vercel.com/docs/headers/request-headers#x-forwarded-for) and replaces what a visitor sends. The local pages of `next start` do not set it, so the line appears in every local run.

Add one firewall rule at the host: path starts with `/api/v1/`, method `POST`, more than 100 requests in 60 seconds from one address, answer 429. New sessions stop at 120 a minute for everybody, so a higher number lets one address use them all. A whole demo shipment with its eight companies, played as fast as a script can press, sends about 50 in its busiest minute.

Keep the worker available for unattended close attempts. After a restart, inspect the pending operation and original transaction hash before starting another operation. A signed transaction whose outcome cannot be determined must be reconciled. If a worker cannot run, use the [direct close SDK](../packages/sdk/src/direct-close.ts) or a Testnet build’s `/recover` screen at or after the filing deadline. Use the original deployment and agreement ID. A dispatch job additionally requires the budget owner’s public address. A browser using the saved archive can only inspect the four public refunds.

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
| `STEED_FUNDING_GATEWAY`                                           | Optional sponsor pin. Set the same reviewed `address:gatewayWasmHash:policyHash` on the API and worker. See [policy operation](../packages/provision/README.md).      |
| `STEED_DATABASE_URL`                                              | Managed PostgreSQL connection string with TLS                                                                                                                         |
| `STEED_DATABASE_KEY`                                              | Independent 32-byte database encryption key, 64 lowercase hexadecimal characters                                                                                      |
| `STEED_WORKER_SECRET`                                             | Independent 32-byte delivery signing key, 64 lowercase hexadecimal characters                                                                                         |
| `STEED_GATEWAY_MODEL`, `STEED_GATEWAY_KEY`, `STEED_GATEWAY_LIMIT` | Optional hosted planner settings. Leave unset for a deployment without model calls.                                                                                   |
| `STEED_TESTNET_WRITES`                                            | Set to `enabled` only when Testnet writes are explicitly authorized.                                                                                                  |

For a gateway rollout, drain existing starts and update every worker before enabling a pinned API. Each new start records its server-selected route inside the existing encrypted operation. A worker with a different pin can reconcile a submitted transaction by its original hash. It cannot sign a fresh start for that route. Keep both governance keys outside all hosted services. Updating the gateway policy also requires deliberately updating the sponsor pin. Unset means direct funding, so keep a previously required gateway configured during a pause.

The Dockerfile sets `STEED_HOSTED` and the API, worker and paid roles. Do not override `STEED_SERVICE` at project level. Vercel Services share project environment variables. The web launcher passes only public release data and runtime settings into Next.js. A shared project still places the containers within one trust boundary.

Read `bun packages/provision/src/cli.ts --help` for release configuration and reset handling. Confirm the public pin, API health at `/api/v1/health`, rejection of a public `POST /jobs` and the correct passkey origin before permitting test activity. A failed or stale deployment pin requires investigation before enabling new funding.

### Connect Neon through Vercel

Create a separate [Neon Free](https://neon.com/pricing) database near the services. Connect it to the intended Vercel environment only. The `STEED` prefix supplies `STEED_DATABASE_URL` directly. Check the variable name and target without printing its value. Steed manages its own accounts and needs neither Neon Auth nor Realtime.

Keep the database encryption key and worker secret stable across redeployments of the same release. Losing the encryption key can prevent recovery of outstanding jobs. A new container instance must open the same database to preserve guest sessions, leases and sponsorship limits.

### Check a hosted Testnet release without starting a job

Use the canonical HTTPS origin. These anonymous reads create no guest session and sign no transaction.

| GET path                             | What to check                                                                                                                                                                                                           |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/v1/health`                     | Expect HTTP 200, `ok: true` and `network: "testnet"`. A healthy database can still report `paused: true`. A 503 can also mean that the old demos' contracts have expired. Shipments and new companies do not need them. |
| `/api/v1/public/deployments/current` | Compare the [deployment digest](../packages/provision/src/release.ts) to the independently saved `deployment.sha256`.                                                                                                   |
| `/api/v1/network`                    | Match the core and epoch to that deployment. Check the funding route, available payment rails and admission for each scenario.                                                                                          |

Check `passkeys` and `wallet` on the stable origin. Both stay off for a protected guest rehearsal. A working example page alone cannot establish database connectivity or live sponsorship. A full worker check requires an authorized synthetic settlement and confirmation of its transaction on Testnet.

### Protected guest rehearsals

Use a separate project with Vercel Authentication enabled on Preview. Connect a new database only to Preview and keep the Testnet signing packet, database key and worker secret in that environment as Secrets. Do not attach a production alias or create a share link. Validate the protection settings on the provider before enabling any Testnet writes.

For an immutable rehearsal URL, omit `STEED_ORIGIN` and set `STEED_PREVIEW_SCOPE` to `<project-name>:<team-slug>` in Preview. Enable [system environment variables](https://vercel.com/docs/environment-variables/system-environment-variables). Services require a Preview deployment and its generated `VERCEL_URL`. The app uses that single HTTPS origin to validate writes and authorize paid reports. Branch aliases, forwarded host headers and production targets cannot supply this value.

The rehearsal permits sponsored guests only. It does not register passkeys, connect wallets or sponsor account operations. The browser includes same-origin access cookies for protected proof files and receipt reads. Downloads remain hash-checked and the standalone SDK still fetches public records anonymously. Export the receipt and its release manifest from the signed-in browser for independent verification.

Finish or reconcile outstanding purchases on their original deployment. Changing a hostname changes the signed report URL. Use a new release and a separate database for a concurrent rehearsal.

### Run a synthetic guest journey against a protected Preview

Run the command below from a directory linked only to the rehearsal project. Set `STEED_REPO` to the absolute path of the verified checkout. Keep a separate, owner-only `STEED_TESTNET_DIR` for this client. Seed it with just the public `deployment.json` and independently checked `deployment.sha256`. The runner stores a private session checkpoint there for safe resumption. Do not copy the server signing packet.

Export `STEED_PREVIEW_SCOPE` as the exact project name and team slug separated by a colon. Set `STEED_PREVIEW_DEPLOYMENT` to the nine-character deployment identifier between them in the immutable hostname. For a pinned sponsor, also export the independently reviewed `STEED_FUNDING_GATEWAY` value. Confirm the project, team and Preview in Vercel before requesting any transactions.

```sh
vercel env run --environment development --scope "${STEED_PREVIEW_SCOPE#*:}" -- \
  bun --no-env-file --no-install --cwd "$STEED_REPO" scripts/testnet-journey.ts \
  clean delivery-one --protected-preview --confirm-testnet-writes
```

The development identity uses [Trusted Sources](https://vercel.com/docs/deployment-protection/methods-to-bypass-deployment-protection/trusted-sources) for same-project requests. It requires no shared access link. The runner accepts a guest-only Testnet service, rejects redirects and keeps its session bound to the original origin. A new run name authorizes another synthetic agreement. After an interruption, retry the original scenario, name and deployment. The other scenarios are `offroute`, `x402` and `mpp`.

The same command can wake a sleeping worker for that case, even when new sponsorship is paused. A service-wide pause stops the runner. If a wait times out, keep the original checkpoint. For payments, `--pause-after-claim` stops after the first claim, before requesting the fourth transfer. Resume without it before the work deadline. Timely payments can still be proved until filing closes.

After filing closes, rerun the same command to check for a refund. The runner reports confirmation only after checking the public close receipt against Stellar. An off-route delivery with 75 XLM paid and 25 returned passes. A refund on an incomplete payment or delivery is exported but the journey check exits nonzero.

## Eligibility and limits

[Vercel Services](https://vercel.com/docs/services) and [Container Runtime](https://vercel.com/docs/functions/runtimes/container) are in beta across plans. Check [Hobby eligibility](https://vercel.com/legal/terms), current allowances and the PostgreSQL provider's terms before choosing a free environment. Hobby is restricted to personal or noncommercial use. No hostname, account, database, paid quota or sponsor balance is included here.

[Hobby Fluid compute](https://vercel.com/docs/functions/limitations) allows up to 300 seconds and 2 GB per function. Keep the complete API request and its worker delivery within that duration. Check [service request usage](https://vercel.com/docs/services/pricing) and [container registry storage and image limits](https://vercel.com/docs/container-registry/limits-and-pricing), including the Hobby limit of 50 images per repository. Review these before enabling automated builds or a paid plan.
