<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/readme/banner-dark.webp">
    <img src=".github/readme/banner-light.webp" width="1280" alt="Steed. Prove every trip. Pay every carrier. A map of one order with three trips. The boat and the drone are proven sealed and cold. The truck, Kestrel Freight, is proven opened or out of range.">
  </picture>
</h1>

A box of medicine can pass through several carriers before it reaches a clinic. If it arrives opened or warm, the last signature says only that it arrived. Nobody can show on whose trip it happened. So the shipper is left to hold back everyone's pay, or to pay for the trip that failed.

**Steed gives every trip its own locked money, its own signed record and its own result.** A contract on Stellar pays each carrier at the handoff. If the box was opened or got warm, one trip answers for it, and the other carriers keep their pay.

**Open the box, lie about it, and watch Stellar refuse you.** It takes about two minutes, with no wallet and no account.

**[Open Steed](https://usesteed.vercel.app)** · **[Cheat it in two minutes](#try-to-cheat-it)** · **[How to run](#how-to-run)** · [Check it on Stellar](#check-it-yourself) · [What stays private](#what-stays-private) · [What it does not prove](#what-it-does-not-prove)

[![Verify Steed](https://github.com/dadadave80/steed/actions/workflows/checks.yml/badge.svg?branch=main)](https://github.com/dadadave80/steed/actions/workflows/checks.yml?query=branch%3Amain) Runs on Stellar Testnet, with test money. The trips, the seal and the logger are simulated.

## Try to cheat it

Open [Steed](https://usesteed.vercel.app). The demo needs no wallet, account or money. You play all eight companies, and their keys stay in your browser. The transactions are real, on Stellar Testnet.

**Browsers.** On 1 January 2027 a script played this cheat on the live site in Firefox and in WebKit, the engine of Safari. Each took about 103 seconds. The same day we made a company with a passkey in Safari on a Mac. Safari asks for one more press before each further passkey prompt. We have not tried an iPhone.

[![The cheat's screen: You opened the box on trip 2. Now say you didn't. The changed answer was refused with error 307.](.github/readme/refused.webp)](https://usesteed.vercel.app)

| Press                          | What happens                                                                                         |
| ------------------------------ | ---------------------------------------------------------------------------------------------------- |
| **Try the demo**               | Eight companies get Testnet accounts. The order is 400 vaccine doses, in three trips                 |
| **Lock 235 XLM**               | The shipper locks the money, one waybill for each trip. Then press **Go to the next step**           |
| **Sign the pickup**            | The factory and the carrier sign. The carrier gets 10                                                |
| **Open the box**               | You have about 15 seconds. The seal breaks and warm air gets in                                      |
| **Sign for 400 doses, opened** | The next stop's screen opens by itself. The port hub signs, and the carrier gets 50                  |
| **Change the answer**          | You send the real proof with "sealed and cold" written over the answer. **REFUSED Proof, error 307** |
| **Swap the readings**          | You send a real proof of 16 invented readings. **REFUSED** again                                     |
| **Settle with the real proof** | The carrier keeps 60. The shipper gets 20 back                                                       |

<details>
<summary>Missed the 15 seconds, or want to play trips 2 and 3?</summary>

**If you miss the 15 seconds,** the box stays shut and cannot be opened on that trip. The button then reads **Sign for 400 doses, intact**. The cheat is now the shipper's, who says that the box was opened. The contract refuses that too, and the real proof pays the carrier all 80. Either way, the real proof has to come within five minutes of the delivery.

**You can also say nothing.** After you open the box, the cheat's screen offers **Or say nothing.** Nothing is signed or sent. When the five minutes are over, anyone can send the 20 XLM back to the shipper, and the trip then reads **No proof filed**.

**Trips 2 and 3.** Press **Go to the next step**, then **Sign the pickup**. Leave the box shut. On the next stop's screen press **Sign for 400 doses, intact**, then **File the proof**. After both trips, if you opened the box on trip 1, the carriers have 215 XLM and the shipper has 20 back. If you never opened it, they have all 235.

Then press **Open the shipment page**. **Copy the full link** gives you a link that opens everything, and **Open the shared page** shows what anyone with that link can read and check. For a customer there is **Copy the result link for your customer**: it opens only the goods and the result. Its reader has to trust the shipper and Steed, because that page cannot check the trips by itself.

**If this browser has an order under way,** the first button reads **Carry on with Order 204**. Press **or start again** for a new shipment.

**How long it takes.** In a scripted walk on Testnet on 29 December 2026, the first **REFUSED** stamp came 56 seconds after the first press. A person needs longer.

</details>

**With your own company.** Press **Get started** instead. Your device makes a passkey, with no seed phrase. Then write an order and send each company its link. To try it alone, use another browser or device for each company.

## The problem

| What goes wrong                                     | What others have found                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | What Steed does                                                                                                     |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| **Nobody can say where it happened**                | In Ukraine, vaccines were in range about 100% of the time between national and regional stores, but 54.8% of the time on the way to health centres ([2026 study](https://pmc.ncbi.nlm.nih.gov/articles/PMC13088377/)). The heat indicator on a vial "does not pinpoint where in the cold chain" it got warm ([_Vaccine_, 2020](https://pubmed.ncbi.nlm.nih.gov/33082013/))                                                                                                                                                    | Each trip has its own seal, its own record and its own result                                                       |
| **Carriers are blamed, or wait for their money**    | In Mozambique, hired carriers "tend to get blamed, rather than taking a collaborative approach to determining the cause", and some waited "up to six or eight months" to be paid ([Transaid for Gavi, 2015](https://www.transaid.org/wp-content/uploads/2025/03/GAVI-Outsourcing-Report-v6.0-FINAL-321version.pdf)). In Spain, 34% of shippers and intermediaries paid road carriers late in September 2026 ([FENADISMER](https://trans.info/en/which-european-country-has-cut-freight-payment-times-to-just-47-days-515877)) | A trip's money is locked before the pickup. The contract pays at each handoff, and a later trip cannot take it back |
| **A warm box is accepted anyway**                   | UK medicine inspectors: "the most common reason for accepting a consignment with a temperature excursion is purely commercial" ([2020](https://mhrainspectorate.blog.gov.uk/2020/07/15/a-practical-example-of-applying-quality-risk-management-in-gdp-transportation-risks))                                                                                                                                                                                                                                                  | The result follows from the record that the logger signed. The contract refuses any other answer                    |
| **Showing a good trip means giving away your data** | Our own reasoning: a temperature file tells more than pass or fail, and a public ledger shows everybody what is written to it                                                                                                                                                                                                                                                                                                                                                                                                 | The readings stay with the carrier. Goods, names and places are locked in your browser before they are sent         |

Most of these sources are about vaccines, which stand in here for all cold medicine.

**Who it is for**

- **The shipper,** such as a medicine distributor that hires several carriers for one order. It sees which trip has no good proof, and gets that trip's bonus back.
- **The carrier.** Its money is there before it takes the box. Once the next stop has signed, 60 of its 80 XLM are paid, whatever happens on later trips.
- **The clinic.** It opens one link and sees how every trip ended, before anyone uses the goods.

We chose this user by reasoning. We have not interviewed a customer yet, and we found no count of how often a damaged box ends in a dispute.

## How it works

1. **The shipper writes an order** and splits it into trips. Each company gets a link and accepts with a passkey or a Varial wallet.
2. **The shipper locks each trip's money** in a **waybill**, a small agreement on a Stellar contract. The contract holds the money. Steed's server never does.
3. **Both sides sign each handoff.** The carrier is paid by the same transaction.
4. **The carrier files a zero-knowledge proof** of the seal and the temperature. The contract checks it and pays the bonus, or sends it back.
5. **The shipper shares one link.** Anyone who has it can check every trip against Stellar.

| Trip 1 of the sample order | Paid to the carrier when                                                                |
| -------------------------- | --------------------------------------------------------------------------------------- |
| 10 XLM                     | the stop and the carrier both sign the pickup                                           |
| 50 XLM                     | the next stop signs for the box                                                         |
| 20 XLM                     | a proof shows the seal was closed and the box was between 2 and 8 °C in all 16 readings |

A box that arrives ends in one of **three** ways: **Proven sealed and cold**, **Proven opened or out of range**, or **No proof filed**. If a proof shows that the box was opened or out of range, the last 20 XLM goes back to the shipper at once. If no proof comes in time, anyone can send it back.

[![The shared page of a finished order. Its headline says: Order 204 arrived. Trip 2 was proven opened or out of range. Under it are three trips, with what each carrier was paid.](.github/readme/result.webp)](https://usesteed.vercel.app)

## How to run

You need macOS or Linux, Git and [Bun 1.5.0](https://bun.sh/). You need no Rust, database, account, secret or environment variable.

```sh
git clone https://github.com/dadadave80/steed.git
cd steed
bun install --frozen-lockfile
bun run shipments
```

The last command builds the site, starts it with its own server and a new, empty database, and prints its address. Open that `localhost` address, because a passkey does not work at `127.0.0.1`. It uses Stellar Testnet, so it needs the internet. Stop it with Ctrl-C. Companies and orders made there are then gone. If port 4571 is taken, put `STEED_API_PORT=4572` before the command.

To run the two earlier demos on your own machine, see [EARLIER-DEMOS.md](EARLIER-DEMOS.md#run-both-applications-locally).

## Check it yourself

| On Stellar Testnet |                                                                                                                                                                         |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Waybill contract   | [`CCHE6UQZ24HFSLAEAYQRMA443DEI3HPB6757HGCXQLD4T7CWFLKDAFGJ`](https://stellar.expert/explorer/testnet/contract/CCHE6UQZ24HFSLAEAYQRMA443DEI3HPB6757HGCXQLD4T7CWFLKDAFGJ) |
| Its Wasm SHA-256   | `84c7652eea14959a8df48db8c56ac5cb8c63dc6340a422f9b7ae277afe491fde`                                                                                                      |
| Its source         | [contracts/waybill](contracts/waybill/src/lib.rs), 302 lines. No owner, no pause and no upgrade                                                                         |

**Four finished samples.** On 29 December 2026 our script completed four single trips on this contract. On each one it sent both lies before it ended the trip. The contract refused all eight with error 307. One script held every key and made up the boxes, readings and companies. No browser and no real seal took part.

| What our script put in the record          | What the contract holds                       | Carrier | Back to the shipper | Changed answer                                                                                                                         | Swapped readings                                                                                                                       |
| ------------------------------------------ | --------------------------------------------- | ------: | ------------------: | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Sealed, and in range                       | [Proven sealed and cold][sealed-and-cold]     |      80 |                   0 | [Refused, ledger 6501961](https://stellar.expert/explorer/testnet/tx/17bda3da8e27f4677f802414dbad342979aa4fcefa791191f4f064e04e6b3146) | [Refused, ledger 6501962](https://stellar.expert/explorer/testnet/tx/29826d78b1b8003661cf1f64b67487e1cf212fd2ab218675f6f5bab859218544) |
| Opened halfway, still in range             | [Proven opened or out of range][opened]       |      60 |                  20 | [Refused, ledger 6501962](https://stellar.expert/explorer/testnet/tx/a58dfe2d16cb4b901fe3400e77a2724e4459264c50ec365f9e30cdd422db3fdd) | [Refused, ledger 6501963](https://stellar.expert/explorer/testnet/tx/f41d87fa90b8262ef13e9a7cb19b792d84444fa6e23e03572bad413187e5b6b5) |
| Sealed, but 9.40 °C from halfway           | [Proven opened or out of range][out-of-range] |      60 |                  20 | [Refused, ledger 6501965](https://stellar.expert/explorer/testnet/tx/6df0ad606cf74c3dc5c54c39ae4871f268471197b385459bc1e05f1c43b2e63a) | [Refused, ledger 6501966](https://stellar.expert/explorer/testnet/tx/a982697457fedf0856c2cda19bbc9af0056b7ce71e51f9481957a98e85fc6aa5) |
| Sealed and in range, but no proof was sent | [No proof filed][unproven]                    |      60 |                  20 | [Refused, ledger 6501963](https://stellar.expert/explorer/testnet/tx/5d8d23234f182950df7895db17ea0507d1ced767ca6c423ffb5c1facecb7c642) | [Refused, ledger 6501964](https://stellar.expert/explorer/testnet/tx/50c3234fd2e5a1eca2f23c82594ec6bbbdb60e3c3b02aa335eb11ae7c1ab8d9f) |

Open a result to read its receipt. The page asks Stellar for the waybill and checks the proof, where one was filed, in your browser. No Steed API is asked. The contract answers only passed or failed. We know which box was opened because our script wrote the readings.

**One finished shipment.** [Our own sample shipment][sample-shipment] has three trips and was finished on Testnet on 29 December 2026. In the record the box was opened on trip 2. That carrier's two false claims were refused with error 307. The carriers have 205 XLM and the shipper has 30 back. It is not a customer's. One script of ours held every company's key, and the goods, seals and loggers are made up.

<details>
<summary>Check a sample with Steed switched off, and how long the samples last</summary>

Ask the contract with [Stellar CLI](https://developers.stellar.org/docs/tools/cli/install-cli). This command reads the sample with the opened box and sends nothing.

```sh
stellar contract invoke --network testnet --send no \
  --id CCHE6UQZ24HFSLAEAYQRMA443DEI3HPB6757HGCXQLD4T7CWFLKDAFGJ \
  --source-account GD4J7B7DY6Y2N5INIDTJBLX5C5GAA2VXVZOKHNWCNJKY6R6MSQUNHDRU \
  -- get --id dcfc0f8a4bde10587917ab67ab9cb85be943a333e4e75d71b0b69162064b4066
```

State 3 is proven sealed and cold, 4 is proven opened or out of range, and 5 is refunded. `root` is the fingerprint of the logger's record.

**A receipt's proof travels in its link.** In the browser that played the trip, a receipt's link carries the proof and the trip's transactions, refused ones too. Copy that link to share them. A full link has no room for proofs, so a receipt opened from someone else's full link can say **Cannot check now** on that row. Our own sample is the exception.

**The sample shipment.** Two rows on its page say **Cannot check now**: the order, and the stops' reports. Steed's server has no copy of this sample. From about 5 January 2027 the row **Is anything hidden?** can no longer be checked, because Stellar's public node keeps events for seven days.

**How long they last.** The contract holds the samples until about 28 January 2027, unless Testnet is reset sooner. Stellar's public RPC keeps transactions for about seven days. After that the receipt page can no longer show a sample's six transactions. Stellar Expert keeps them longer.

**Other waybills on the contract** come from our own test runs. None of them is a real shipment.

</details>

## What is new here

Paying by temperature is not new. People do it by hand, and there are escrow prototypes such as [proof-of-cold](https://github.com/Dalfino/proof-of-cold) and [PharmaTrust](https://github.com/D-Coder-42/PharmaTrust-DApp). Steed differs in four ways:

- **It judges the trip, not the order.** One bad trip costs one carrier its bonus. Everyone else keeps what they earned.
- **It refuses a lie on the ledger.** A changed answer and invented readings both fail in the contract, so no operator has to notice them.
- **It keeps the readings private.** The contract learns pass or fail. It never learns a temperature, or when the seal broke.
- **It tells silence from failure.** "No proof filed" is its own result, so nobody is called guilty because a file is missing.

**Why a zero-knowledge proof?** For a seal alone, a signed "yes" from the logger would do. The private temperatures, and the moment the seal broke, give the proof real work. The logger signs its record, and the proof ties the paid answer to that record under a public rule.

**Why Stellar?**

- Stellar has had built-in functions for BN254 proofs since Protocol 25, in January 2026. That is why a contract of about 100 lines can [verify a Groth16 proof](contracts/verifier/src/lib.rs).
- Two companies can sign one handoff, and the money moves in that same transaction.
- A company can be a smart account that opens with a passkey, so nobody needs a seed phrase to accept a trip.

## What stays private

| Who                         | What they can see                                                                                                                                         |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anyone, on Stellar          | Addresses, amounts, deadlines, times, each trip's result, and that the trips belong together                                                              |
| Steed's server              | The same, which companies are in an order, and when a stop files a report. The goods, names, places, counts and notes reach it locked, and it has no key  |
| Anyone with the full link   | The order, its stops and companies, and how every trip ended                                                                                              |
| Anyone with the result link | The shipper's name, the goods, where they went, and whether every trip was proven sealed and cold. No prices or carriers, but those are public on Stellar |
| The carrier                 | Its own 16 readings. They are not on the ledger, on Steed's server or behind the link                                                                     |

The browser locks an order with AES-256-GCM before it sends it. The key is in the link, after the `#`, which a browser does not send to a server. A fingerprint of the order goes into every waybill, so nobody can swap the order later.

**Next:** prices and carriers are still public. Hiding them needs more zero-knowledge work, and it comes after this release.

## How it is built

```mermaid
flowchart LR
  subgraph B["Your browser"]
    K["Passkey or wallet"]
    O["Locks the order"]
    P["Makes the proof"]
  end
  S["Steed's server<br/>keeps locked text"]
  W["Waybill contract<br/>holds the money"]
  V["Verifier contract<br/>Groth16 on BN254"]
  O -- "locked order" --> S
  K -- "signed handoffs" --> W
  P -- "proof and claimed result" --> W
  W -- "is this proof good?" --> V
  W -- "pays" --> C["Carrier or shipper"]
```

| Part                                                                                   | What it does                                                                                       |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| [contracts/waybill](contracts/waybill/src/lib.rs)                                      | Soroban contract in Rust. Holds one trip's money and pays it out                                   |
| [contracts/verifier](contracts/verifier/src/lib.rs) and [circuits](circuits/README.md) | Checks the proof on the ledger. The rule is written in Circom                                      |
| [packages/sdk](packages/sdk/README.md)                                                 | Reads, checks and locks shipments. The shared page uses it, and so can you                         |
| [packages/shipments](packages/shipments)                                               | The server's part: orders, invitations and reports                                                 |
| [packages/accounts](packages/accounts)                                                 | Passkey companies. They are **OpenZeppelin smart accounts**, made with Stellar's Smart Account Kit |
| [apps/web](apps/web)                                                                   | The site, in Next.js, with a live 3D map in Three.js                                               |

### Where things are

The repository holds two products. **Shipments** is the main one. The **earlier demos**, a drone delivery and a payment agent, came first, and some packages serve both. The folders keep the names they began with, so this table says which is which.

| Folder                 | Shipments                                   | Both                                                                                                          | Earlier demos only                                                                                  |
| ---------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| [contracts](contracts) | `waybill`                                   | `verifier`                                                                                                    | `settlement`, `gateway`, `admission`, `admission-v2`, `dispatch`                                    |
| [packages](packages)   | `shipments`                                 | `sdk`, `accounts`, `auth-service`, `mission`, `prover`, `prover-worker`, `db`, `schema`, `chain`, `provision` | `engine`, `testnet`, `relay`, `payment-agent`, `paid-service`, `telemetry`, `bay-scene`, `observer` |
| [apps](apps)           |                                             | `web`, `api`, `runtime`                                                                                       | `worker`                                                                                            |
| [apps/web](apps/web)   | `app/(ship)`, `components/ship`, `lib/ship` | `app/docs`, `app/verify`                                                                                      | The other folders of `app`, and most files right in `components` and `lib`                          |

Each package says in the `description` of its `package.json` what it does. **To read the main product,** start at [contracts/waybill](contracts/waybill/src/lib.rs), then [packages/mission/src/waybill.ts](packages/mission/src/waybill.ts) for what the logger signs, [packages/shipments](packages/shipments/src/index.ts) for the server and [apps/web/components/ship](apps/web/components/ship) for the screens.

| Folder               | What is in it                                                             |
| -------------------- | ------------------------------------------------------------------------- |
| [circuits](circuits) | The rules that the proofs check, in Circom, and the released proving keys |
| [examples](examples) | Small programs that use the SDK. `shipment` is the one for shipments      |
| [scripts](scripts)   | Running it locally, Testnet set-up, and the checks in `quality` and `ci`  |
| [infra](infra)       | The hosted build, and the PostgreSQL tests                                |
| [tools](tools)       | The local Soroban host for the tests, and a planner for Apple devices     |
| [art](art)           | The scripts behind the pictures                                           |

The waybill contract uses no OpenZeppelin code. It issues no token and has no roles and no pause, so there was nothing to take from it.

## What it does not prove

- **A proof covers the record, not the box.** Keep the logger cold while the box warms, fool the seal's sensor, or cut into the box without opening the seal, and the proof still passes.
- **Goods can be swapped before the box is sealed, or while it sits at a stop.** The box is opened at every stop, to count the goods, so one seal covers one trip. No seal and no record covers a box at a stop.
- **A broken seal does not say who opened the box, why, or what was taken.** A customs check costs the carrier the bonus. Nothing here stops a person opening a box.
- **Whoever holds a logger's key can sign "sealed" for an opened box.** In the demo the shipper and that trip's carrier both know that key. The carrier gets it after the lock.
- **A carrier with a bad record can stay silent.** It gains nothing by filing, so most bad trips will read "No proof filed".
- **Testnet only.** The money is worthless. The contract is unaudited, and the proving key came from a test setup with one contributor.
- **The proofs are not quantum resistant.** They use the BN254 curve. A large enough quantum computer could make a false proof that the contract accepts. We plan to move to a safer proof system: [#3](https://github.com/dadadave80/steed/issues/3).

<details>
<summary>More limits, for anyone who wants to run an order</summary>

- **The trips, the seal and the logger are simulated.** The seal sensor is part of the simulated logger.
- **Every trip has the 2 to 8 °C rule.** We claim no support for other goods.
- **The pages come from us.** They lock your text in your browser. Whoever could change those pages could read what you read. Orders written before private orders can still be read by the server.
- **The four samples and the finished shipment are our own.** Our scripts made them, not customers.
- **What a company calls itself is its own word.** The names of the stops come from the shipper's order. A stop's problem report is signed, and moves no money.
- **A shipment can be locked only from the browser that wrote its order.** If you clear that browser, you have to write the order again, or open its full link to read it.
- **Both companies sign a pickup.** The demo does that in one browser, with keys that browser made. Two companies on two devices sign one half each: one signs and sends the other a link.
- **A company signs in with a passkey or with a Varial wallet** that has a Testnet account. We ran whole trips on Testnet with passkeys, and with a test stand-in for the wallet. We have not run one with the real Varial extension.
- **A company with a passkey starts with that one passkey.** You can add a second one on another device. If you lose every passkey, nobody can open the company again, not even Steed.
- **A trip could be locked twice in one rare case.** If a browser loses its own notes of a lock, but not the order, and Steed's server also forgets the lock, a second lock for the same trip is possible.

</details>

## What comes next

1. **Talk to one distributor and two carriers,** and run one real route next to the way they do it today.
2. **Use a real logger** with a seal sensor and a key that nobody else holds.
3. **Hide prices and carriers** on the ledger too.
4. **Pay in a stable currency.** The contract already takes the token as a setting.
5. **Move from BN254 to a quantum-resistant proof system.** That needs a new verifier and a new contract. See [#3](https://github.com/dadadave80/steed/issues/3).
6. **Get an audit,** before any real money.

## Earlier demos

Steed began with a drone delivery and a payment agent. Both still run, on their own contract. [EARLIER-DEMOS.md](EARLIER-DEMOS.md) has their receipts, their transactions and how to run them.

## Built during Full Orbit

The first commit in this repository is [`b928a09`](https://github.com/dadadave80/steed/commit/b928a090bd20d01ab84d8498874b4a2d3ec8eb9b), created on 23 December 2026 at 05:02:17 UTC, during [Stellar Hacks Full Orbit](https://dorahacks.io/hackathon/stellar-hacks-full-orbit). The repository has no pre-event parent. Inspect the [initial tree](https://github.com/dadadave80/steed/tree/b928a090bd20d01ab84d8498874b4a2d3ec8eb9b), [changes since that tree](https://github.com/dadadave80/steed/compare/b928a090bd20d01ab84d8498874b4a2d3ec8eb9b...main) and [signed history](https://github.com/dadadave80/steed/commits/main). The comparison starts after the root commit, so inspect both links for the full body of work.

This build implements the Steed contracts, proof policies, execution services, SDK, browser application, original Blender exhibits and reproduction tools. The idea draws on earlier exploration of evidence-based payment. A solo developer used parallel AI coding tools during implementation and testing. The build also uses existing libraries, including Stellar SDK, Soroban SDK, Smart Account Kit, Circom, snarkjs, Next.js and Three.js. The [dependency, artwork and data notices](THIRD_PARTY_NOTICES.md) identify the third-party components, public terrain and map sources.

## Continuous integration

[Verify Steed](https://github.com/dadadave80/steed/actions/workflows/checks.yml) runs on pull requests, merge queue entries and pushes to `main`. It compares Git trees and follows workspace imports, shared assets and contracts loaded by other tests. Independent checks run in parallel. The final **CI** check fails if a selected job fails, gets cancelled or unexpectedly skips.

To see which checks a change selects, pass repository paths from the project root. The first example selects one web test. The second also checks the contracts that use the verifier.

```sh
bun --no-env-file --no-install scripts/ci/affected.ts apps/web/components/mission.test.ts
bun --no-env-file --no-install scripts/ci/affected.ts contracts/verifier/src/lib.rs
```

Omit the paths to see every check. Select **Run workflow** in GitHub Actions to run them all. The workflow uses disposable databases and a local Soroban host. It needs no signing credentials and makes no deployment.

## Reproduce the checks

| Command                                                               | Scope                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run typecheck` · `bun run lint` · `bun test`                     | TypeScript, Biome and workspace tests                                                                                                                                                                                                              |
| `bun run contracts:test`                                              | Rust unit tests, and the compiled Wasm against proof vectors. Needs Rust and Stellar CLI                                                                                                                                                           |
| `bun --no-env-file scripts/quality/ship/index.ts --fake`              | Plays every shipment page in Chromium with a fake ledger, on wide windows and phones, by mouse, touch and keyboard. Add `--webkit` or `--firefox` for those engines. Build first with `STEED_SHIP_FAKE=1 bun --no-env-file scripts/local.ts build` |
| `bun --no-env-file scripts/quality/ship/passkey-browser.ts --testnet` | Plays companies with passkeys in Chromium, on Stellar Testnet. Run `bun run shipments` once before it, for the build                                                                                                                               |
| `bun run judge`                                                       | Checks ten saved receipts of the earlier demos offline. No key, no network                                                                                                                                                                         |

The [checks of the earlier demos](EARLIER-DEMOS.md#reproduce-the-checks-of-these-demos) are on their own page. See the [hosting guide](infra/README.md) for the separate read-only web build, PostgreSQL service configuration and worker delivery.

## Contributing

See [how to contribute](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Report a security problem [in private](SECURITY.md), never in an issue.

## License

The independent core contracts and SDK use Apache-2.0. The app, proving code and other original work use GPL-3.0-only unless listed separately. See [component licenses](LICENSE), [third-party notices](THIRD_PARTY_NOTICES.md) and [dependency licenses](LICENSES/Dependencies.txt).

[sample-shipment]: https://usesteed.vercel.app/shipment/84e6a76a3b484de4162d3e24b368063979482d669926238fa559d4b9770d3a5b#s1.AY5PUhnXDlksBAYhFgOc2MiNneH3-_OYV4LHyfxWKtQwb1L7ZGuZ246xTlVXw87QTrnN1U8isfVq3CA3qn5Vo4wSRXz6I0i2FZyljXHy6Cbdfbw7bCQsh52Bt5FWJrvuOqSU9hzKxjTaZfmWpUCvHctOmopufm6_JqE4E1R4bZOGBzF2i5IdhNND1ZAz31S1oTCbvkSZxdIqA48kCCLoZeDAQhBihEuqQ8f8DVdIH9bOr42mVkjK4ZTHLPh5g5wo9wNICibtrESqRUiDgpGVNsdQszEY2CKuhfJ7pugsRBGOy9EmZkVQzAIzTK8lpvXXWe-6nXzyTMPRqCN3fuUc-yXBwMQtQTpUkmItvXiZ9B_xynmVgD9jaA8DqHwyfRlzQa8
[sealed-and-cold]: https://usesteed.vercel.app/waybill/cef7b313f1387ad9c723079e69cd35541f0bac8e6b63a4446277ba49ef86bcdb#w1.KXvEP5k9OQXi_x9iNWFCDmuR6K0SsveBVcchuiJiSu4ZaHrxcfaEIhI9UvEInAHW9nGvsVmOm7JvyW504AYMgQo3ivHrIbrlqlmv_ab-y0pp_zQ8MDET9RCgprFFej9kHuzaPs4V2VOzFoQxlRsKen_2vfaVsHmmlPWfeAedpJQAXF8EcsBR5FzpWDiIcF_Nxg32bTIjvOYIIgWm2JfoiRz60ZjF9IisBK0Ig-uCvg7nNztpDPFk4FhsU4z3zGlRKcC487pKuMLuo3MpjFYWtBTUzBoGEuXz6v1T6iTuZxgUOaHOQRAF7ECivroV_3BYIDlsaBr5TfcCN2kTgf1MXwdtbd-E7zMVTO9N141H3_bYF9SfpOCmb_p47554tc-GglIeipPtZGjNl2E8_50fvFDSOUvGSF4BX_-Hwe5GgzWKCe5sIkzgGXBZViyF2tixeQcAywozBddW_q3xaxygBw.sLj4zcxDs1UZTJcH3iVwxpA9xMTguSlhD1cgAfa0I6lbUFHqoHpryfjr2jKdt2xjeHlMsVbHCwDvAEv3tIw1r-Bn-Eu_2LjcneVMdeYK-sgB1fIJZmjVJDJ4-kDczN9RF72j2o4n9Gd_gCQU2600KXmqT876eRGR9PBk4E5rMUYpgm14sbgANmHPH2S2dIfhzyEv0qshhnX29bq4WSGFRF06wsk_93iCUKdZTGuOjEgLaKkeRTHzikkcwUUHPqKP
[opened]: https://usesteed.vercel.app/waybill/dcfc0f8a4bde10587917ab67ab9cb85be943a333e4e75d71b0b69162064b4066#w1.EWUa3dqDhBfnl4_QnAkmL_QPk5jw0rYvDcXxG8q0x9kCEyVxZGEfHp9W5pVYrCdxIIUkbnP0m2gc2qGw7tU0gBgWYqT97NIMoQbRt6G4N7OtZFs1SxjhWp8K9rxKt3IFGpr0kF-c7w7LIzlnbCB4XsIZAC0cahS1aI3JPiFsVPUMOo5OkVLnVZcdx4_eZFzQijmRgyqaaYvkBHE5yxNtyictv5SKUUtS73E8rDgHvVQoAieLOS-j1_yNsx_IYEitLiSJsXzYVylBKWVgP2l4Jugd9rZYRWjhLBqbDKjIJMgAkvGy7DxX_QKU4e2GMEl8CNAaMN4OGZgBbTAJvBOS_y73GZ3Vv6NcK7vKcwqEu1WYGyZ30vBsnYlVuufYpiZKYfZjMYbVoE3cJ5bqQNz13QtoRq6LcUMn3p3-_SQwrNAs2ZlZ_-A1deA377JcGF6jyGB1EvUYmmjiUzxUpeqDCQ.lO-MYhPcoPDBSs0DLyM24rXY4RmqL0TU6zyL2U0iI89P3Lo-Z0rz7LOgDDVcngjquTR1-s5SoCvWFPvrG9w12VWh4SD81rSOkgLczzJPSkLPoAMxF_iA2s0PH3qZ8kxLpY3-LRbLS5Af40AOd6JyTkRZJkxQ7DZfnjDN1CLbP930HYf6kLgmLvE-mnyxm3kthERPpuI-A1crrUExh-W2tdz-Jv7K0lvHQJkAp5GBQmGHovC_hx4xovIZosYobF_d
[out-of-range]: https://usesteed.vercel.app/waybill/84e6108642866f6d4df431531b95be43cceb10c24d5cc019f193d5c686a10cdb#w1.BVXMduBvxu49O2bQBaK1GEW_vnJzHQ4QHMeY86O7U3kRzi0LwQYfmD7_MIuUbraJOpckS5EMd0kAj_CMyM5NDAF077YBsNpbovWS-5AUfZHZ08-qIrAQqfZp4vWLte5wHrV4RQz0ZzwfEZ-ag8wEYpBZYfORiaVPVbVSZHVjgMwrc5HQX3cBkn7G1vIN1nUp3qmer03iSJALBVlWf_3lry84Q2YDAacYEBFjVgVFinqyDQIudfGEPJiO2C1NQNRcH2ITTEALhAxgUSkrvYMLqP_MUGrCTSmSrR5Us8sqTGkHa-gLZeHo35g90hzbzIfSbFFef_e574adc_aepguALxVd3-RLWdM91nPiiXjj7mM_Xb1aby9peuE6A9nkb6oZbR570tVWcoxf9tP3oLsu6PUw1b0krIjzejoXYkIFnj5zdLr3exjrYgj9rT7HE5FxlBn068_jjiFeZjkNuPE3BA.bS9GEaTFRjVbnkqa11QyltqFdBupTka1x2kvQFJ6Y8LaxNb_pnnVqTdcYNBMSTlf-4139tDo4M0e0gtUWYKQuJY0ByxXoXLYmeMbX90kRMhDNPzoum-quhDIwshqh7iSbfCtYGz3TD3FxUw5rkhx8mhHEZezhUWbweBfHEOy5jqpgml0V_7fCFbCzaGbvJrwBWt85x5R-UgZV6mOhfxqpXUrU_V7fGpugUYKRxq0FCvwccuznQi2V9eSpO502Oo-
[unproven]: https://usesteed.vercel.app/waybill/d6bbcff962a597f06eb1b59d24b75b5f57be841b16e48eaa7e94d8f1e5aaeaec#w1..EihWgqRTszPzwIHVLLTxmkBn24lsxUUYNZAWwp-MTjr6m4cHnwP51038AOmpA4G8ogf0ljP6iJH2bE_sGsJGeW4LcQWXk-ovv3wrCwAOMQPy-d-E1NreJSgnCFq_BUBDXY0jI08YKVDfeJXbF-oFB9HO12fKbEI_-1wfrOy3xkJQwyNP0uWh7KLyPIJZTsa7vbYOPDsCqjNesRrnwauNn5qAvF2gNd1CW7d6RVL_wO7AK-k6K9Ao6hfxfFhpcSRB
