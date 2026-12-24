# Steed Testnet archive

This directory contains the build inputs for the read-only site. It includes six saved Testnet examples with ten receipts, the web interface, a browser proof lab, two verifier keys, the matching circuit source and public proving artifacts, public artwork and all build scripts. You can inspect receipts without a database, wallet, API key or service account.

## Run locally

Use **Bun 1.5.0** on Linux or macOS. From the extracted directory, install the exact dependency versions in `bun.lock`. The initial installation needs registry access unless those packages are cached. For a cached installation, add `--offline` to the install command.

```sh
bun --no-env-file install --frozen-lockfile --ignore-scripts --linker isolated
export STEED_ARCHIVE_ONLY=1 STEED_HOSTED=1 NEXT_TELEMETRY_DISABLED=1
bun --no-env-file --no-install infra/archive/stage.ts
(cd apps/web && bun --no-env-file --no-install run build)
(cd apps/web/.next/standalone && PORT=8080 /bin/sh web.sh --loopback)
```

Open [the saved examples](http://127.0.0.1:8080/examples). Check the **Testnet archive** label and review a saved receipt. Open [the proof lab](http://127.0.0.1:8080/lab) and move sample 11 from 50 m to 51 m to test the payout boundary. The prover and verifier run locally in a browser worker. Lab proofs are synthetic and cannot release funds. Checking current ledger data separately can require a connection to Stellar Testnet. Stop the local server with Ctrl+C.

For a container build, use `docker build --platform linux/amd64 --target web -t steed-archive .`, then `docker run --rm -e PORT=8080 -p 127.0.0.1:8080:8080 steed-archive`. Docker needs access to the pinned base image and package registry.

## Source and terms

The guide at `/docs` links to this source download. The stage script packages the paths in `infra/archive/source-index.json` before compiling the app. The generated file at `apps/web/steed-source.tar.gz` excludes itself, dependency directories and build outputs. If you add source files, update the index and Docker context before redistributing a modified version.

The app and build tooling use GPL-3.0-only. Component-specific exceptions and third-party credits are in [the license overview](apps/web/public/licenses/LICENSE) and [third-party notices](apps/web/public/licenses/THIRD_PARTY_NOTICES.md). The distribution includes [GPL version 3](apps/web/public/licenses/LICENSES/GPL-3.0-only.txt), [Apache 2.0](apps/web/public/licenses/LICENSES/Apache-2.0.txt), font terms and [dependency notices](apps/web/public/licenses/LICENSES/Dependencies.txt).
