# Steed third-party notices

Steed’s [component licenses](LICENSE) apply to its original contributions. External works retain their own copyright and terms. The distribution includes the [Apache 2.0 text](LICENSES/Apache-2.0.txt), [GNU GPL version 3 text](LICENSES/GPL-3.0-only.txt) and [dependency notices](LICENSES/Dependencies.txt). The two license texts come directly from the [Apache Software Foundation](https://www.apache.org/licenses/LICENSE-2.0.txt) and [Free Software Foundation](https://www.gnu.org/licenses/gpl-3.0.txt).

## Web fonts and artwork

The application serves WOFF2 subsets locally through Fontsource. Each linked file includes the package’s full copyright notice and SIL Open Font License 1.1.

| Typeface      | Package and version                     | Original credit and terms                                       |
| ------------- | --------------------------------------- | --------------------------------------------------------------- |
| DM Sans       | `@fontsource-variable/dm-sans` 5.3.1    | [The DM Sans Project Authors, 2014](LICENSES/DM-Sans.txt)       |
| Newsreader    | `@fontsource-variable/newsreader` 5.3.1 | [The Newsreader Project Authors, 2020](LICENSES/Newsreader.txt) |
| IBM Plex Mono | `@fontsource/ibm-plex-mono` 5.3.2       | [IBM Corp., 2017](LICENSES/IBM-Plex-Mono.txt)                   |
| Mona Sans     | `@fontsource-variable/mona-sans` 6.0.1  | [The Mona Sans Project Authors, 2022](LICENSES/Mona-Sans.txt)   |

Mona Sans is not installed as a package. Two of its files, `mona-sans-latin-standard-normal.woff2` and `mona-sans-latin-ext-standard-normal.woff2`, are in `apps/web/components/ship` as `mona-sans.woff2` and `mona-sans-ext.woff2`, unchanged.

The drone, port, parcel, printer and output assemblies in `apps/web/public/exhibits` were built with Steed’s Blender scripts in `art/exhibits`. The two GLB files contain their geometry and materials. The WebP images are rendered views of those assemblies. The mission aircraft is drawn separately by `packages/bay-scene/src/vehicle.ts`. No external 3D model pack or AI model weights are included.

The pictures `hero`, `hero-small`, `box`, `box-lamps`, `box-four-warm`, `box-sealed`, `box-seal-broken`, `drone-open` and `drone-closed` in `apps/web/public/ship` are Steed’s own renders, made with the scripts in `art/shipments` and the studio in `art/exhibits`, and are `GPL-3.0-only`. `bay-wide`, `trip-map` and the four pictures `bay-light`, `bay-dark`, `bay-light-phone` and `bay-dark-phone` in the same folder are Steed’s views of the San Francisco Bay scene described below, under the same license. `trip-map` is cut from that scene.

[Three.js](https://github.com/mrdoob/three.js) supplies rendering and glTF support. [Lucide](https://github.com/lucide-icons/lucide) supplies interface icons. Its package includes both an ISC notice and the MIT notice for icons derived from Feather. Both are preserved in the dependency notices. The GitHub, X, LinkedIn and Telegram marks in the page foot are from [Simple Icons](https://github.com/simple-icons/simple-icons) 13.21.0, under CC0 1.0. The marks belong to their owners.

## San Francisco Bay data

> Map services and data available from U.S. Geological Survey, National Geospatial Program.

The [National Map terms](https://www.usgs.gov/faqs/what-are-terms-uselicensing-map-services-and-data-national-map?qt-news_science_products=0) describe these data as public domain and request the acknowledgment above. Steed’s recorded snapshot date is December 23, 2026. The rasters cover 37.805° to 37.895° N and 122.51° to 122.41° W. `packages/bay-scene/README.md` records the exact export parameters and `packages/bay-scene/src/context.ts` records the historical observations.

- **Aerial imagery.** `ortho.jpg` is a 3,200 × 2,880 natural-color export from the [USDA National Agriculture Imagery Program mosaic served by USGS](https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer). The January 9, 2025 date refers to the service. Individual capture dates vary.
- **Relief.** `relief.png` encodes an extract of the [USGS 3D Elevation Program](https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer). Steed transformed the elevation grid into a height texture and coastal mask. The simulated scene exaggerates vertical relief by 2.25×.
- **Airspace.** Federal Aviation Administration, Air Traffic Organization, Mission Support Services, Aeronautical Information Services. The [FAA Class Airspace record](https://www.arcgis.com/home/item.html?id=c6a62360338e408cb1512366ad61559e) and its [publisher metadata](https://www.arcgis.com/sharing/rest/content/items/c6a62360338e408cb1512366ad61559e&f=json) identify this as public-use data. Steed projects three shared San Francisco Class B sector edges and floor labels from the October 29 to December 24, 2026 interval.
- **Weather.** The [NOAA National Weather Service Aviation Weather Center](https://aviationweather.gov/data/api/) provided the KSFO METAR for December 23, 2026 at 04:56 UTC. Steed displays selected values from this historical airport report. See the [NWS use and attribution notice](https://www.weather.gov/disclaimer).

The dispatch sites, flight, route and telemetry are simulated. The telemetry adapter follows the [MAVLink GLOBAL_POSITION_INT field definitions](https://mavlink.io/en/messages/common.html#GLOBAL_POSITION_INT). The scene omits current restrictions and cannot establish flight clearance. No agency endorsement is implied.

## Proofs and contracts

- The circuit sources and frozen test release are under `circuits/`. The witness Wasm files were compiled with [Circom 2.2.3](https://github.com/iden3/circom/tree/v2.2.3) and include templates from [circomlib 2.0.5](https://github.com/iden3/circomlib). The library credits the 0KIMS association, 2018. The browser worker bundles [snarkjs 0.8.1](https://github.com/iden3/snarkjs), [ffjavascript 0.4.0](https://github.com/iden3/ffjavascript) and [poseidon-lite 0.3.0](https://github.com/chancehudson/poseidon-lite). Poseidon-lite declares MIT for this version.
- The iden3 packages use their own declarations. Several manifests say `GPL-3.0`, and individual headers in snarkjs and circomlib grant version 3 or later. Upstream COPYING files are retained in the dependency notices. Steed’s `GPL-3.0-only` designation for its own prover and application does not narrow those upstream permissions.
- The public proving keys, verification keys and synthetic vectors are outputs of Steed’s test setup. `circuits/release/manifest.json` records the [power-13 phase-one transcript](https://circom.info/powersOfTau28_hez_final_13.ptau) digest, contribution digests, tool versions and artifact hashes. The audit downloads the phase-one file separately. The single-contributor keys are for Testnet only. See `circuits/README.md` for source, build and audit commands.
- The Soroban contracts are built from `contracts/settlement`, `contracts/verifier`, `contracts/gateway`, `contracts/admission` and `contracts/admission-v2`. The Wasm targets use Stellar’s [Soroban SDK](https://github.com/stellar/rs-soroban-sdk) and [Poseidon](https://github.com/stellar/rs-soroban-poseidon) crates, both 30.0.0. `Cargo.lock` fixes the Rust dependencies. The generated ABI in `packages/chain/src/spec.generated.ts` comes from the Steed contract. The verifier’s `probe.bin` and the settlement fixtures hold public test inputs. Smart account deployment refers to existing Testnet code by hash.

## Application libraries

The [dependency inventory](LICENSES/Dependencies.txt) contains the package versions, license declarations, bundled notices and copyright texts collected from the installed distributions. It includes transitive dependencies and Next.js compiled modules even when a given build uses only part of a package.

- **Browser and rendering.** [Next.js](https://github.com/vercel/next.js), [React and React DOM](https://github.com/facebook/react), Three.js, Tailwind CSS, Motion, Base UI, Zustand and TanStack Query declare MIT. Included Next.js components retain their individual terms.
- **Stellar integration.** [Stellar JS SDK](https://github.com/stellar/js-stellar-sdk), [Varial SDK](https://github.com/stellar/freighter) and [Smart Account Kit](https://github.com/stellar/smart-account-kit) declare Apache-2.0. `smart-account-kit-bindings` 0.6.0 declares MIT and credits OpenZeppelin. [SimpleWebAuthn](https://github.com/MasterKale/SimpleWebAuthn) declares MIT.
- **Machine payments.** [x402](https://github.com/x402-foundation/x402) 2.35.0 declares Apache-2.0 and includes the x402 Foundation NOTICE. [Stellar MPP](https://github.com/stellar/stellar-mpp-sdk/tree/59a6c8d9d0e46db58bc2e3cdbbd2332fbf3756b1) declares MIT at the pinned revision. Steed compiles the Charge exports with `packages/paid-service/scripts/build-mpp.ts`. The `mppx` and `viem` packages declare MIT.
- **Service and validation.** [Hono](https://github.com/honojs/hono) and [Zod](https://github.com/colinhacks/zod) declare MIT. [Drizzle ORM](https://github.com/drizzle-team/drizzle-orm) declares Apache-2.0.

## Reproducing the notices

The inventory comes from the installed dependencies fixed by `bun.lock` and the contract target graph fixed by `Cargo.lock`. With a frozen isolated Bun install and the Rust crates already cached, run `bun scripts/notices.ts --check` to compare it or `bun scripts/notices.ts` to regenerate it. Identical texts share one entry. Line endings and trailing spaces are normalized in the combined file. The standalone font files are unchanged.

Some distributions supply a license identifier without a standalone license file. The inventory names these explicitly and preserves attribution where supplied. The portable inventory excludes platform-specific native packages, the Bun distribution and the container base system. A redistributed runtime image also needs the notices for its actual native components, including [sharp’s libvips distribution](https://github.com/lovell/sharp-libvips) when present.

The matching Steed source includes the application and prover packages, circuit inputs, release manifest, lockfiles and build scripts. [Section 6 of GPL version 3](https://www.gnu.org/licenses/gpl-3.0.html#section6) describes the corresponding source requirements for distributing object code. The notices and the source are separate materials.
