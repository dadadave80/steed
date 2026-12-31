# Steed

[![Verify Steed](https://github.com/dadadave80/steed/actions/workflows/checks.yml/badge.svg?branch=main)](https://github.com/dadadave80/steed/actions/workflows/checks.yml?query=branch%3Amain)

**The box was opened. Whose trip was it?**

Goods pass through several companies before they arrive. When a box was opened or got warm on the way, nobody can show on which trip.

**Steed is supply chain and delivery on Stellar. It pays each carrier for its own trip, and shows which trip has no proof that the box stayed sealed and cold.** It is meant for a medicine distributor that hires several carriers for one order. That is our guess. No customer has been interviewed.

**A Testnet demo. The seal and the logger are simulated.** We found no count of how often an opened or warm box leads to a dispute or a late payment. That is a hypothesis. Paying by temperature is not new: people do it by hand, and test-network prototypes exist.

[Open Steed](https://usesteed.vercel.app) · [Try to cheat it](#try-to-cheat-it) · [Check it yourself](#check-it-yourself) · [What it does not prove](#what-it-does-not-prove) · [Earlier demos](#earlier-demos) · [SDK](packages/sdk/README.md)

## How a trip is paid

An order is split into trips. Each trip is a **waybill**: a small agreement on a Stellar contract with its own locked money. The contract holds the money. Steed's server never does.

| Trip 1 of the sample order | Paid to the carrier when                                                                |
| -------------------------- | --------------------------------------------------------------------------------------- |
| 10 XLM                     | the stop and the carrier both sign the pickup                                           |
| 50 XLM                     | the next stop signs for the box                                                         |
| 20 XLM                     | a proof shows the seal was closed and the box was between 2 and 8 °C in all 16 readings |

If a proof shows that the box was opened or out of range, the last 20 XLM goes back to the shipper at once. If no proof comes in time, anyone can press **Return the 20 XLM** to send it back. So a box that arrives ends in one of three ways: **Proven sealed and cold**, **Proven opened or out of range**, or **No proof filed**.

**Why a proof?** A seal is worth little if somebody can lie about it.

- **The seal sensor** notices the box opening. In the record, a broken seal stays broken.
- **The logger signs** its record of seal and temperature. Without its key, nobody can change that record.
- **The zero-knowledge proof** makes the paid answer follow from that record, under a public rule. The readings stay with the carrier.

For a seal alone, a signed "yes" would do. The private temperatures, and the moment the seal broke, give the proof real work.

## Try to cheat it

Open [Steed](https://usesteed.vercel.app). You need no wallet, account or money for the demo. You play all eight companies, and their keys stay in your browser. The transactions are real, on Stellar Testnet.

| Press                          | What happens                                                                                                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Try the demo**               | Eight companies get Testnet accounts. The order is 400 vaccine doses, in three trips                                                                                                                    |
| **Lock 235 XLM**               | The shipper locks the money, one waybill for each trip. Then press **Go to the next step**                                                                                                              |
| **Sign the pickup**            | The factory and the carrier sign. The carrier gets 10                                                                                                                                                   |
| **Open the box**               | You have about 15 seconds after the pickup. The seal breaks and warm air gets in. The carrier's screen says **Seal opened**                                                                             |
| **Sign for 400 doses, opened** | The next stop's screen opens by itself, 15 seconds or a little more after the pickup. The answers are ready: the seal is broken. The port hub signs, the carrier gets 50, and the cheat opens by itself |
| **Change the answer**          | You send the real proof with "sealed and cold" written over the answer. **REFUSED Proof, error 307**                                                                                                    |
| **Swap the readings**          | You send a real proof of 16 invented readings. **REFUSED** again                                                                                                                                        |
| **Settle with the real proof** | The carrier keeps 60. The shipper gets 20 back                                                                                                                                                          |

If this browser has an order under way, the first button reads **Carry on with Order 204** and leads to its next step. Press **or start again** for a new shipment. If nothing was locked in the last one, that press goes on with it.

The button says the answer you sign. If the box stayed shut, it reads **Sign for 400 doses, intact**. The trip goes on the same way. A company of your own finds no answer there: it has to say how the box is, and count it.

**How long it takes.** In our last scripted walk of this table on Testnet, on 29 December 2026, each button was pressed as soon as it was offered. The first **REFUSED** stamp came 56 seconds after the first press. The refused transaction was on the ledger within a few seconds. A person needs longer.

**If you miss the 15 seconds,** the box stays shut and cannot be opened on that trip. The cheat is then the shipper's, who says that the box was opened. The contract refuses that too, and the real proof pays the carrier all 80. Either way, the real proof has to come within five minutes of the delivery.

**You can also say nothing.** After you open the box, the cheat's screen offers **Or say nothing.** Nothing is signed or sent, and you can go on with the next trip. Nothing goes back by itself. When the five minutes are over, anyone can send the 20 XLM back to the shipper, and the trip then reads **No proof filed**.

**Trips 2 and 3.** Press **Go to the next step**, then **Sign the pickup**. Leave the box shut. On the next stop's screen press **Sign for 400 doses, intact**, then **File the proof**. After both trips, if you opened the box on trip 1, the carriers have 215 XLM and the shipper has 20 back. If you never opened it, they have all 235.

Then press **Open the shipment page**. It is the shipper's own page. **Copy the full link** gives you a link that opens everything, and **Open the shared page** shows what anyone with that link can read and check.

## Check it yourself

**Four finished samples.** On 29 December 2026 our script completed four single trips on Stellar Testnet, on the contract this release uses. On each one it sent both lies before it ended the trip. The contract refused all eight with error 307. One script held every key and made up the boxes, readings and companies. No browser and no real seal took part.

| What our script put in the record          | What the contract holds                       | Carrier | Back to the shipper | Changed answer                                                                                                                         | Swapped readings                                                                                                                       |
| ------------------------------------------ | --------------------------------------------- | ------: | ------------------: | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Sealed, and in range                       | [Proven sealed and cold][sealed-and-cold]     |      80 |                   0 | [Refused, ledger 6501961](https://stellar.expert/explorer/testnet/tx/17bda3da8e27f4677f802414dbad342979aa4fcefa791191f4f064e04e6b3146) | [Refused, ledger 6501962](https://stellar.expert/explorer/testnet/tx/29826d78b1b8003661cf1f64b67487e1cf212fd2ab218675f6f5bab859218544) |
| Opened halfway, still in range             | [Proven opened or out of range][opened]       |      60 |                  20 | [Refused, ledger 6501962](https://stellar.expert/explorer/testnet/tx/a58dfe2d16cb4b901fe3400e77a2724e4459264c50ec365f9e30cdd422db3fdd) | [Refused, ledger 6501963](https://stellar.expert/explorer/testnet/tx/f41d87fa90b8262ef13e9a7cb19b792d84444fa6e23e03572bad413187e5b6b5) |
| Sealed, but 9.40 °C from halfway           | [Proven opened or out of range][out-of-range] |      60 |                  20 | [Refused, ledger 6501965](https://stellar.expert/explorer/testnet/tx/6df0ad606cf74c3dc5c54c39ae4871f268471197b385459bc1e05f1c43b2e63a) | [Refused, ledger 6501966](https://stellar.expert/explorer/testnet/tx/a982697457fedf0856c2cda19bbc9af0056b7ce71e51f9481957a98e85fc6aa5) |
| Sealed and in range, but no proof was sent | [No proof filed][unproven]                    |      60 |                  20 | [Refused, ledger 6501963](https://stellar.expert/explorer/testnet/tx/5d8d23234f182950df7895db17ea0507d1ced767ca6c423ffb5c1facecb7c642) | [Refused, ledger 6501964](https://stellar.expert/explorer/testnet/tx/50c3234fd2e5a1eca2f23c82594ec6bbbdb60e3c3b02aa335eb11ae7c1ab8d9f) |

Open a result to read its receipt. The page asks Stellar for the waybill and checks the proof, where one was filed, in your browser. No Steed API is asked. The page and its checking code do come from Steed's site. The command below needs neither. The contract answers only passed or failed. We know which box was opened because our script wrote the readings.

**One finished shipment.** [Our own sample shipment][sample-shipment] has three trips and was finished on Testnet on 29 December 2026. It is not a customer's: one script of ours held every company's key, and the goods, seals and loggers are made up. In the record the box was opened on trip 2. That carrier's two false claims were refused with error 307. The carriers have 205 XLM and the shipper has 30 back.

- Two rows on its page say **Cannot check now**: the order, and the stops' reports. Steed's server has no copy of this sample.
- From about 5 January 2027 the row **Is anything hidden?** can no longer be checked. Stellar's public node keeps events for seven days.
- The link works until about 28 January 2027, unless Testnet is reset sooner.

**A full link** opens a page that reads every trip from Stellar. It checks that the trips belong to one order, that the box changed hands with no gap and that the money adds up. The names of the stops come from the shipper's order. What a company calls itself is its own word.

**A result link** is for a customer. It shows the shipper's name, the goods, where they went and whether every trip was proven sealed and cold. It shows no prices or carriers, but those are public on Stellar. Its reader has to trust the shipper and Steed, because the page cannot check the trips by itself.

**A receipt's proof travels in its link.** In the browser that played the trip, a receipt's link carries the proof and the trip's transactions, refused ones too. Copy that link to share them. A full link has no room for proofs, so a receipt opened from someone else's full link can say **Cannot check now** on that row. Our own sample is the exception: the receipts on its page carry their proofs.

**Other waybills on the contract.** The contract also holds waybills from our own test runs. None of them is a real shipment. When we counted on 29 December 2026 at 17:18 UTC, 15 unfinished ones still held test money, 1,010 XLM together. Later test runs change these numbers.

<details>
<summary>Check a sample with Steed switched off, and see the contract's address and hash</summary>

Ask the contract with [Stellar CLI](https://developers.stellar.org/docs/tools/cli/install-cli). This command reads the sample with the opened box and sends nothing.

```sh
stellar contract invoke --network testnet --send no \
  --id CCHE6UQZ24HFSLAEAYQRMA443DEI3HPB6757HGCXQLD4T7CWFLKDAFGJ \
  --source-account GD4J7B7DY6Y2N5INIDTJBLX5C5GAA2VXVZOKHNWCNJKY6R6MSQUNHDRU \
  -- get --id dcfc0f8a4bde10587917ab67ab9cb85be943a333e4e75d71b0b69162064b4066
```

State 3 is proven sealed and cold, 4 is proven opened or out of range, and 5 is refunded. `root` is the fingerprint of the logger's record.

The [waybill contract](https://stellar.expert/explorer/testnet/contract/CCHE6UQZ24HFSLAEAYQRMA443DEI3HPB6757HGCXQLD4T7CWFLKDAFGJ) is `CCHE6UQZ24HFSLAEAYQRMA443DEI3HPB6757HGCXQLD4T7CWFLKDAFGJ`. Its Wasm SHA-256 is `84c7652eea14959a8df48db8c56ac5cb8c63dc6340a422f9b7ae277afe491fde`, and its source is in [contracts/waybill](contracts/waybill/src/lib.rs). Stellar's public RPC keeps transactions for about seven days. After that the receipt page can no longer show a sample's six transactions. Stellar Expert keeps them longer. The page still checks the proof, where one was filed, until about 28 January 2027. The contract holds these four waybills until then.

</details>

[sample-shipment]: https://usesteed.vercel.app/shipment/84e6a76a3b484de4162d3e24b368063979482d669926238fa559d4b9770d3a5b#s1.AY5PUhnXDlksBAYhFgOc2MiNneH3-_OYV4LHyfxWKtQwb1L7ZGuZ246xTlVXw87QTrnN1U8isfVq3CA3qn5Vo4wSRXz6I0i2FZyljXHy6Cbdfbw7bCQsh52Bt5FWJrvuOqSU9hzKxjTaZfmWpUCvHctOmopufm6_JqE4E1R4bZOGBzF2i5IdhNND1ZAz31S1oTCbvkSZxdIqA48kCCLoZeDAQhBihEuqQ8f8DVdIH9bOr42mVkjK4ZTHLPh5g5wo9wNICibtrESqRUiDgpGVNsdQszEY2CKuhfJ7pugsRBGOy9EmZkVQzAIzTK8lpvXXWe-6nXzyTMPRqCN3fuUc-yXBwMQtQTpUkmItvXiZ9B_xynmVgD9jaA8DqHwyfRlzQa8
[sealed-and-cold]: https://usesteed.vercel.app/waybill/cef7b313f1387ad9c723079e69cd35541f0bac8e6b63a4446277ba49ef86bcdb#w1.KXvEP5k9OQXi_x9iNWFCDmuR6K0SsveBVcchuiJiSu4ZaHrxcfaEIhI9UvEInAHW9nGvsVmOm7JvyW504AYMgQo3ivHrIbrlqlmv_ab-y0pp_zQ8MDET9RCgprFFej9kHuzaPs4V2VOzFoQxlRsKen_2vfaVsHmmlPWfeAedpJQAXF8EcsBR5FzpWDiIcF_Nxg32bTIjvOYIIgWm2JfoiRz60ZjF9IisBK0Ig-uCvg7nNztpDPFk4FhsU4z3zGlRKcC487pKuMLuo3MpjFYWtBTUzBoGEuXz6v1T6iTuZxgUOaHOQRAF7ECivroV_3BYIDlsaBr5TfcCN2kTgf1MXwdtbd-E7zMVTO9N141H3_bYF9SfpOCmb_p47554tc-GglIeipPtZGjNl2E8_50fvFDSOUvGSF4BX_-Hwe5GgzWKCe5sIkzgGXBZViyF2tixeQcAywozBddW_q3xaxygBw.sLj4zcxDs1UZTJcH3iVwxpA9xMTguSlhD1cgAfa0I6lbUFHqoHpryfjr2jKdt2xjeHlMsVbHCwDvAEv3tIw1r-Bn-Eu_2LjcneVMdeYK-sgB1fIJZmjVJDJ4-kDczN9RF72j2o4n9Gd_gCQU2600KXmqT876eRGR9PBk4E5rMUYpgm14sbgANmHPH2S2dIfhzyEv0qshhnX29bq4WSGFRF06wsk_93iCUKdZTGuOjEgLaKkeRTHzikkcwUUHPqKP
[opened]: https://usesteed.vercel.app/waybill/dcfc0f8a4bde10587917ab67ab9cb85be943a333e4e75d71b0b69162064b4066#w1.EWUa3dqDhBfnl4_QnAkmL_QPk5jw0rYvDcXxG8q0x9kCEyVxZGEfHp9W5pVYrCdxIIUkbnP0m2gc2qGw7tU0gBgWYqT97NIMoQbRt6G4N7OtZFs1SxjhWp8K9rxKt3IFGpr0kF-c7w7LIzlnbCB4XsIZAC0cahS1aI3JPiFsVPUMOo5OkVLnVZcdx4_eZFzQijmRgyqaaYvkBHE5yxNtyictv5SKUUtS73E8rDgHvVQoAieLOS-j1_yNsx_IYEitLiSJsXzYVylBKWVgP2l4Jugd9rZYRWjhLBqbDKjIJMgAkvGy7DxX_QKU4e2GMEl8CNAaMN4OGZgBbTAJvBOS_y73GZ3Vv6NcK7vKcwqEu1WYGyZ30vBsnYlVuufYpiZKYfZjMYbVoE3cJ5bqQNz13QtoRq6LcUMn3p3-_SQwrNAs2ZlZ_-A1deA377JcGF6jyGB1EvUYmmjiUzxUpeqDCQ.lO-MYhPcoPDBSs0DLyM24rXY4RmqL0TU6zyL2U0iI89P3Lo-Z0rz7LOgDDVcngjquTR1-s5SoCvWFPvrG9w12VWh4SD81rSOkgLczzJPSkLPoAMxF_iA2s0PH3qZ8kxLpY3-LRbLS5Af40AOd6JyTkRZJkxQ7DZfnjDN1CLbP930HYf6kLgmLvE-mnyxm3kthERPpuI-A1crrUExh-W2tdz-Jv7K0lvHQJkAp5GBQmGHovC_hx4xovIZosYobF_d
[out-of-range]: https://usesteed.vercel.app/waybill/84e6108642866f6d4df431531b95be43cceb10c24d5cc019f193d5c686a10cdb#w1.BVXMduBvxu49O2bQBaK1GEW_vnJzHQ4QHMeY86O7U3kRzi0LwQYfmD7_MIuUbraJOpckS5EMd0kAj_CMyM5NDAF077YBsNpbovWS-5AUfZHZ08-qIrAQqfZp4vWLte5wHrV4RQz0ZzwfEZ-ag8wEYpBZYfORiaVPVbVSZHVjgMwrc5HQX3cBkn7G1vIN1nUp3qmer03iSJALBVlWf_3lry84Q2YDAacYEBFjVgVFinqyDQIudfGEPJiO2C1NQNRcH2ITTEALhAxgUSkrvYMLqP_MUGrCTSmSrR5Us8sqTGkHa-gLZeHo35g90hzbzIfSbFFef_e574adc_aepguALxVd3-RLWdM91nPiiXjj7mM_Xb1aby9peuE6A9nkb6oZbR570tVWcoxf9tP3oLsu6PUw1b0krIjzejoXYkIFnj5zdLr3exjrYgj9rT7HE5FxlBn068_jjiFeZjkNuPE3BA.bS9GEaTFRjVbnkqa11QyltqFdBupTka1x2kvQFJ6Y8LaxNb_pnnVqTdcYNBMSTlf-4139tDo4M0e0gtUWYKQuJY0ByxXoXLYmeMbX90kRMhDNPzoum-quhDIwshqh7iSbfCtYGz3TD3FxUw5rkhx8mhHEZezhUWbweBfHEOy5jqpgml0V_7fCFbCzaGbvJrwBWt85x5R-UgZV6mOhfxqpXUrU_V7fGpugUYKRxq0FCvwccuznQi2V9eSpO502Oo-
[unproven]: https://usesteed.vercel.app/waybill/d6bbcff962a597f06eb1b59d24b75b5f57be841b16e48eaa7e94d8f1e5aaeaec#w1..EihWgqRTszPzwIHVLLTxmkBn24lsxUUYNZAWwp-MTjr6m4cHnwP51038AOmpA4G8ogf0ljP6iJH2bE_sGsJGeW4LcQWXk-ovv3wrCwAOMQPy-d-E1NreJSgnCFq_BUBDXY0jI08YKVDfeJXbF-oFB9HO12fKbEI_-1wfrOy3xkJQwyNP0uWh7KLyPIJZTsa7vbYOPDsCqjNesRrnwauNn5qAvF2gNd1CW7d6RVL_wO7AK-k6K9Ao6hfxfFhpcSRB

## What it does not prove

- **A proof covers the record, not the box.** Keep the logger cold while the box warms, fool the seal's sensor, or cut into the box without opening the seal, and the proof still passes.
- **Goods can be swapped before the box is sealed, or while it sits at a stop.** The box is opened at every stop, to count the goods, so one seal covers one trip. No seal and no record covers a box at a stop.
- **A broken seal does not say who opened the box, why, or what was taken.** A customs check costs the carrier the bonus. Nothing here stops a person opening a box.
- **Whoever holds a logger's key can sign "sealed" for an opened box.** In the demo the shipper and that trip's carrier both know that key. The carrier gets it after the lock.
- **The trips, the seal and the logger are simulated.** The seal sensor is part of the simulated logger.
- **A carrier with a bad record can stay silent.** It gains nothing by filing, so most bad trips will read "No proof filed".
- **Every trip has the 2 to 8 °C rule.** We claim no support for other goods.
- **Addresses, amounts and times are public,** so an outsider can see which trips belong together. Names, goods, places and counts are not on the ledger, and Steed's server gets them locked. It knows which companies are in an order, and when a stop files a report. Orders written before private orders can still be read by the server. A stop's problem report is signed, and moves no money.
- **The pages come from us.** They lock your text in your browser. Whoever could change those pages could read what you read.
- **The four samples and the finished shipment are our own.** Our scripts made them, not customers.
- **A shipment can be locked only from the browser that wrote its order.** If you clear that browser, you have to write the order again, or open its full link to read it.
- **Both companies sign a pickup.** The demo does that in one browser, with keys that browser made. Two companies on two devices sign one half each: one signs and sends the other a link.
- **A company signs in with a passkey or with a Varial wallet** that has a Testnet account. We ran whole trips on Testnet with passkeys, and with a test stand-in for the wallet. We have not run one with the real Varial extension.
- **A company with a passkey starts with that one passkey.** You can add a second one on another device. If you lose every passkey, nobody can open the company again, not even Steed.
- **A trip could be locked twice in one rare case.** If a browser loses its own notes of a lock, but not the order, and Steed's server also forgets the lock, a second lock for the same trip is possible.
- **Testnet only.** The money is worthless. The contract is unaudited, and the proving key came from a test setup with one contributor.

## Earlier demos

Steed began with a drone delivery and a payment agent. Both still run, on their own contract and with their own receipts. Everything from here down is about them, except the build history and the checks.

**Settle autonomous work on Stellar.** A dispatch company hires an independent operator for 100 XLM. The dock reports a handoff, but one of 16 scheduled samples is outside the corridor. Should the operator lose the entire fee?

Steed releases **75 XLM** for the reported handoff. The contract holds the **25 XLM** route bonus until the filing deadline, then returns it to the sponsor when someone closes the agreement. The same settlement contract can pay a software agent for three transfers and release just **1 more XLM** when it proves the fourth.

[Open the earlier demos](https://usesteed.vercel.app/app) · [Generate a proof](https://usesteed.vercel.app/lab) · [Ten receipts](https://usesteed.vercel.app/examples) · [Run a fresh delivery](#how-to-run-the-earlier-demos) · [Contract actions](#delegate-a-dispatch-budget) · [SDK](packages/sdk/README.md)

| [Bay delivery](https://usesteed.vercel.app/missions)                                                                                                             | [Stipend payments](https://usesteed.vercel.app/payments)                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [![Delivery drone crossing the bay between two loading docks](apps/web/public/exhibits/dispatch.webp)](https://usesteed.vercel.app/examples/delivery?revision=1) | [![Payment agent matching invoices to transfers](apps/web/public/exhibits/disbursement.webp)](https://usesteed.vercel.app/examples/payments?revision=1) |
| Sample 11 was 75 m from the agreed point. The limit was 50 m. [Follow the 25 XLM refund](https://usesteed.vercel.app/examples/delivery).                         | Two invoice lines reference the same transfer. [See the corrected settlement](https://usesteed.vercel.app/examples/payments).                           |

**Testnet only.** XLM here has no monetary value. Flights and beneficiaries are simulated. The proof checks a rule against committed data. The simulator and the receiving dock remain responsible for the flight record’s accuracy. The code and single-contributor test setup are unaudited.

## How to run the earlier demos

Open the [live Testnet desk](https://usesteed.vercel.app/app), choose **Account** and select **Continue as guest**. Steed sponsors these simulated jobs. You need no wallet, installation or funds. Funding creates public Stellar Testnet transactions.

1. **[Dispatch a drone](https://usesteed.vercel.app/missions).** Select **Stay inside**, review the 100 XLM reserve and fund the flight. After the handoff, prove the route and open your receipt. Compare it with this [100 XLM receipt](https://usesteed.vercel.app/r/1499d88a0b2dd591f777b48bffebf63de4dbcc). The default **Off route at 11** scenario earns 75 XLM and holds 25 XLM until closing.
2. **[Run the payment agent](https://usesteed.vercel.app/payments).** Keep x402 selected and review the 44 XLM mandate. The first invoice lists payment 03 twice. Prove the [three earned fees](https://usesteed.vercel.app/r/8621a5e1b6dfb83ebf826a1a62a791069d879a), complete payment 04, then prove the [last 1 XLM](https://usesteed.vercel.app/r/cae8c734c16264221244bf618950693205ccfe). The public app uses the deterministic fallback. The report costs 0.01 Testnet XLM separately.
3. **Verify a receipt.** Open the public receipt. It checks its own proof, amounts, ledger record and revision. Select **Verify again** to repeat the check. Save the public link or download JSON before the guest session ends.

A workspace can reserve **144 Testnet XLM per rolling hour**, enough for one flight and one stipend run. Shared [sponsorship limits](infra/README.md#sponsorship-limits) also apply. Reopen a pending job from the desk before starting another. The worker can sleep between requests. [Saved examples](https://usesteed.vercel.app/examples) remain available when new funding is paused.

The [live manifest](https://usesteed.vercel.app/api/v1/public/deployments/current) uses a separate [settlement contract](https://stellar.expert/explorer/testnet/contract/CBONZBXBQS543B2CJHUJP5BFPPN5AEA77DMYYJEEPI46TGWKK6LXZOR7) from the saved examples. For the three linked guest receipts, the [canonical manifest digest](packages/provision/src/release.ts) is `f343d9d9d66cacac08dda2789e40330359f81b225950b935a2a14c86ed986759`.

**To experiment without submitting a transaction**, change sample 11 from 50 to 51 metres in the [proof lab](https://usesteed.vercel.app/lab). Generate each proof. The bonus changes at the boundary. In the [fee check](https://usesteed.vercel.app/verify#fee-check), select **Bay delivery** and **Check the copy**. The altered 100/0 split adds up but fails the check. **Use original fee** restores the supported 75/25 result.

**With Git and [Bun 1.5.0](https://bun.sh/)** on macOS or Linux, install once and check the evidence offline.

```sh
git clone https://github.com/dadadave80/steed.git
cd steed
bun install --frozen-lockfile
bun run judge
```

Expect six agreements, ten receipt revisions, six valid claim proofs and rejected alterations. Four closes return unused reserves without a new claim proof. Add `bun run judge --network` for 29 transaction checks and twelve unsigned verifier simulations on Testnet. Neither command signs or submits a transaction. Testnet’s public RPC keeps transactions for about seven days. After that, the network check compares the receipts with the contract’s stored records. While those records last, it still passes and names the hashes, transfer ledgers and token movements it could not check. The records expire too, around 13 January 2027 for these six agreements unless someone extends them. Expired records or a Testnet reset leave the network check inconclusive. Offline verification cannot determine which revision is current.

**To create a separate Testnet settlement from your terminal**, run the following command from that checkout.

```sh
bun run judge:fresh --confirm-testnet-writes
```

This explicitly authorizes a Friendbot grant, disposable accounts, deployment of isolated verifier and settlement instances, and a synthetic flight. The CLI checks the published Wasm, funds the agreement, records the handoff, generates a proof locally and verifies the 100 XLM payout. No personal key, account, Rust build or hosted Steed service is required.

On 24 December 2026, an empty Bun cache took 51 seconds to install and the [fresh claim](https://stellar.expert/explorer/testnet/tx/a444c67920946729fae9b41bc26dbb2caafc13ae793e015aaa0cfcb68f7c76ae) took another 74 seconds. A recheck took four seconds and confirmed the original transaction. Network timing varies.

- Repeat the command to resume or verify the same job. Add `--name second` for a separate run. If Friendbot is unavailable, check the original run before requesting another grant.
- Keep the state under `~/.config/steed/full-orbit` private. Only share the three files inside the printed `public/` directory.
- Open the [fresh receipt verifier](https://usesteed.vercel.app/verify#fresh). Supply `receipt.json`, `deployment.json` and the digest from your terminal. For a third-party receipt, obtain the expected digest through a separate trusted channel. A receipt cannot pick its own trusted verifier.

### Verify a result in a minute

```sh
bun run verify check --pin apps/web/lib/samples/deployment.json --file apps/web/lib/samples/payments.json
```

Expect valid proof and economics, 40,000,000 stroops paid in fees and a final increase of 10,000,000 stroops. Offline, ledger status stays unavailable and freshness stays unknown. The [verification guide](https://usesteed.vercel.app/docs#verification) covers files, deployment digests, historical receipts and independent checks.

## Six agreements on one settlement contract

The linked receipt names identify the agreement and revision. Amounts are cumulative Testnet XLM. The last column links to the exact **fee or refund transfer in stroops** at that revision. A stipend moves in a separate transaction. 1 XLM equals 10,000,000 stroops.

| Receipt                                                                          | Outcome                    | Stipends sent | Fee paid | Fee held | Principal held | Returned |                                                                                                          Transfer in stroops |
| -------------------------------------------------------------------------------- | -------------------------- | ------------: | -------: | -------: | -------------: | -------: | ---------------------------------------------------------------------------------------------------------------------------: |
| [D644A1 · 1](https://usesteed.vercel.app/examples/delivery?revision=1)           | Off route at 11            |             — |       75 |       25 |              — |        0 |   [750,000,000](https://stellar.expert/explorer/testnet/tx/0de09a91929aa5c89fbcb14aad9c06bbe6ff317cb156ab8c59d0f1329732fab7) |
| [D644A1 · 2](https://usesteed.vercel.app/examples/delivery)                      | Bonus returned             |             — |       75 |        0 |              — |       25 |   [250,000,000](https://stellar.expert/explorer/testnet/tx/b35a921c4af4eaff774e205b967ba7c1320049d12560e5086caa1c5b62f1369c) |
| [CF19E3 · 1](https://usesteed.vercel.app/examples/clean)                         | All 16 samples inside      |             — |      100 |        0 |              — |        0 | [1,000,000,000](https://stellar.expert/explorer/testnet/tx/7b9bafea53c9048a19d6a481ba05817acf4880f321ca864ca4bbf7dd88669f5a) |
| [549415 · 1](https://usesteed.vercel.app/examples/missing-handoff)               | No handoff claim           |             — |        0 |        0 |              — |      100 | [1,000,000,000](https://stellar.expert/explorer/testnet/tx/b085071bc47e8faafe0ffd95d87ddf84b83c6f98818824c986ab5855431dc0df) |
| [E8AD2A · 1](https://usesteed.vercel.app/examples/payments?revision=1)           | Three stipends             |            30 |        3 |        1 |             10 |        0 |    [30,000,000](https://stellar.expert/explorer/testnet/tx/25d21c5c5e66be378b16859c6e82ed045200408e3b17fa70d69628a79d8a7830) |
| [E8AD2A · 2](https://usesteed.vercel.app/examples/payments)                      | Correction paid            |            40 |        4 |        0 |              0 |        0 |    [10,000,000](https://stellar.expert/explorer/testnet/tx/fb42a70370156f83f20c402a413442fbe71123fe8405a854933de8002df18681) |
| [2B0D6E · 1](https://usesteed.vercel.app/examples/partial-refund?revision=1)     | Three stipends             |            30 |        3 |        1 |             10 |        0 |    [30,000,000](https://stellar.expert/explorer/testnet/tx/a23925388908e04f0fcff777112ca8cf9261dbe620e2460cdbece6f350912799) |
| [2B0D6E · 2](https://usesteed.vercel.app/examples/partial-refund)                | Missing fourth stipend     |            30 |        3 |        0 |              0 |       11 |   [110,000,000](https://stellar.expert/explorer/testnet/tx/19cd135c04b8473287e01d4946a8010c99653afc848e9cefcb15d69381bd555d) |
| [2E7332 · 1](https://usesteed.vercel.app/examples/unfiled-correction?revision=1) | Three stipends             |            30 |        3 |        1 |             10 |        0 |    [30,000,000](https://stellar.expert/explorer/testnet/tx/bf3edf524a726cf022ecc2206cb09950af2bfd500a04f5642ed6eb852e3781d7) |
| [2E7332 · 2](https://usesteed.vercel.app/examples/unfiled-correction)            | Fourth sent, proof missing |            40 |        3 |        0 |              0 |        1 |    [10,000,000](https://stellar.expert/explorer/testnet/tx/1e3b0081ec7cc52114f9184b616ec7c8aaeb8f0d222dd6b4316302da4735053d) |

Why [11 XLM](https://usesteed.vercel.app/examples/partial-refund) or [1 XLM](https://usesteed.vercel.app/examples/unfiled-correction)? A missing stipend leaves 10 XLM in escrow plus its unearned 1 XLM fee. If the fourth stipend reached the recipient but its proof never arrived, only the last fee can return. [Check a refund directly on Stellar](https://usesteed.vercel.app/recover?example=partial-refund).

| Identifier                                               | Pinned value                                                                                                                                                                    |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Settlement contract                                      | [`CDEG76MOE44XJSM7TTW73JUEZG4MEPWFZBX3A4HPDPOWXUBS3J263CW2`](https://stellar.expert/explorer/testnet/contract/CDEG76MOE44XJSM7TTW73JUEZG4MEPWFZBX3A4HPDPOWXUBS3J263CW2)         |
| Settlement Wasm SHA-256                                  | [`9e700c8bbddbb124ce5aa2e46aa093732b7f7b906eeeee27c25b2f4cc042c0cd`](https://stellar.expert/explorer/testnet/contract/CDEG76MOE44XJSM7TTW73JUEZG4MEPWFZBX3A4HPDPOWXUBS3J263CW2) |
| Flight verifier                                          | [`CA425XQXYOU7X7XUUQZCVIIRWSOIFESPFPZDKMLS2OM7GTLBAWOALBT3`](https://stellar.expert/explorer/testnet/contract/CA425XQXYOU7X7XUUQZCVIIRWSOIFESPFPZDKMLS2OM7GTLBAWOALBT3)         |
| Payment verifier                                         | [`CCCDQZHKHS3EBJTUOIGMPTYMX6B3SKWLAV7RD7HJ42QJXO3FVNO2H63W`](https://stellar.expert/explorer/testnet/contract/CCCDQZHKHS3EBJTUOIGMPTYMX6B3SKWLAV7RD7HJ42QJXO3FVNO2H63W)         |
| Shared verifier Wasm SHA-256                             | [`de49a218ab5639787458f194b9aad4d7cfe33293a9dec042d83d5f75b665d2ac`](https://stellar.expert/explorer/testnet/contract/CA425XQXYOU7X7XUUQZCVIIRWSOIFESPFPZDKMLS2OM7GTLBAWOALBT3) |
| [Manifest](apps/web/lib/samples/deployment.json) SHA-256 | `ba985cffdca020c11162a51371a76f15a2885d479ba7744dcca8e2b200baca7a`                                                                                                              |

<details>
<summary>Inspect all 29 transactions, including funding, handoffs and individual transfers</summary>

The [public transaction map](apps/web/lib/samples/transfers.json) supplies the funding, simulator and stipend references. Receipt histories supply claim and closing transactions. A handoff records evidence without moving the fee. Amounts exclude network charges.

**[D644A1 · Off route at 11](apps/web/lib/samples/delivery.json)**

|  Ledger | Operation      | XLM | Stellar Expert transaction                                                                                                                                                        |
| ------: | -------------- | --: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 6397017 | Fund escrow    | 100 | [`eb1cf4c36aab5ded9c87bfc43fa8f50bbc258c6bcf8601457225bbe2e5086275`](https://stellar.expert/explorer/testnet/tx/eb1cf4c36aab5ded9c87bfc43fa8f50bbc258c6bcf8601457225bbe2e5086275) |
| 6397023 | Record handoff |   0 | [`264a32175657c9912228c4c3756c34188562e7012dafa12638fd76e6afe91c0b`](https://stellar.expert/explorer/testnet/tx/264a32175657c9912228c4c3756c34188562e7012dafa12638fd76e6afe91c0b) |
| 6397025 | Pay fee        |  75 | [`0de09a91929aa5c89fbcb14aad9c06bbe6ff317cb156ab8c59d0f1329732fab7`](https://stellar.expert/explorer/testnet/tx/0de09a91929aa5c89fbcb14aad9c06bbe6ff317cb156ab8c59d0f1329732fab7) |
| 6397199 | Return balance |  25 | [`b35a921c4af4eaff774e205b967ba7c1320049d12560e5086caa1c5b62f1369c`](https://stellar.expert/explorer/testnet/tx/b35a921c4af4eaff774e205b967ba7c1320049d12560e5086caa1c5b62f1369c) |

**[CF19E3 · All 16 samples inside](apps/web/lib/samples/clean.json)**

|  Ledger | Operation      | XLM | Stellar Expert transaction                                                                                                                                                        |
| ------: | -------------- | --: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 6397140 | Fund escrow    | 100 | [`a91df09e9847692b81d141642d85085b50851c0eaf3375efede7c2d8d155effa`](https://stellar.expert/explorer/testnet/tx/a91df09e9847692b81d141642d85085b50851c0eaf3375efede7c2d8d155effa) |
| 6397145 | Record handoff |   0 | [`5dae3a9426624089fa29b0f708c3069faad15a794354d80fff2e8a30520bdb33`](https://stellar.expert/explorer/testnet/tx/5dae3a9426624089fa29b0f708c3069faad15a794354d80fff2e8a30520bdb33) |
| 6397147 | Pay fee        | 100 | [`7b9bafea53c9048a19d6a481ba05817acf4880f321ca864ca4bbf7dd88669f5a`](https://stellar.expert/explorer/testnet/tx/7b9bafea53c9048a19d6a481ba05817acf4880f321ca864ca4bbf7dd88669f5a) |

**[549415 · No handoff claim](apps/web/lib/samples/missing-handoff.json)**

|  Ledger | Operation      | XLM | Stellar Expert transaction                                                                                                                                                        |
| ------: | -------------- | --: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 6399455 | Fund escrow    | 100 | [`6e1ca49ea197a93890be2a2f26fec419d0d05880072fa6cecebac3f75a1daaff`](https://stellar.expert/explorer/testnet/tx/6e1ca49ea197a93890be2a2f26fec419d0d05880072fa6cecebac3f75a1daaff) |
| 6399485 | Return balance | 100 | [`b085071bc47e8faafe0ffd95d87ddf84b83c6f98818824c986ab5855431dc0df`](https://stellar.expert/explorer/testnet/tx/b085071bc47e8faafe0ffd95d87ddf84b83c6f98818824c986ab5855431dc0df) |

**[E8AD2A · Three stipends](apps/web/lib/samples/payments.json)**

|  Ledger | Operation     | XLM | Stellar Expert transaction                                                                                                                                                        |
| ------: | ------------- | --: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 6397171 | Fund escrow   |  44 | [`9c28ac54cd623ab0ecd14008e22fa8e1b2b4c9ebafca0621daca0a0a6f3b65f6`](https://stellar.expert/explorer/testnet/tx/9c28ac54cd623ab0ecd14008e22fa8e1b2b4c9ebafca0621daca0a0a6f3b65f6) |
| 6397173 | Pay stipend 1 |  10 | [`8877cbad75d6c5d987fd34dbe68186757c680d79587a4c272c5ec7cbf649028d`](https://stellar.expert/explorer/testnet/tx/8877cbad75d6c5d987fd34dbe68186757c680d79587a4c272c5ec7cbf649028d) |
| 6397174 | Pay stipend 2 |  10 | [`310a8a09884c2eb3839cd40d5c1ab62c2a1276adaa42ab0d7b3ca596c1d06b6e`](https://stellar.expert/explorer/testnet/tx/310a8a09884c2eb3839cd40d5c1ab62c2a1276adaa42ab0d7b3ca596c1d06b6e) |
| 6397175 | Pay stipend 3 |  10 | [`c2a2d57fc6d52037385bed9bb7e7456aff7779563ebc36459d2890ab7c66f44e`](https://stellar.expert/explorer/testnet/tx/c2a2d57fc6d52037385bed9bb7e7456aff7779563ebc36459d2890ab7c66f44e) |
| 6397180 | Pay fee       |   3 | [`25d21c5c5e66be378b16859c6e82ed045200408e3b17fa70d69628a79d8a7830`](https://stellar.expert/explorer/testnet/tx/25d21c5c5e66be378b16859c6e82ed045200408e3b17fa70d69628a79d8a7830) |
| 6397182 | Pay stipend 4 |  10 | [`1169eca99b143465d80412694d9a97da6a97cbc3f2efbe0cc5e68ca75ed96b9c`](https://stellar.expert/explorer/testnet/tx/1169eca99b143465d80412694d9a97da6a97cbc3f2efbe0cc5e68ca75ed96b9c) |
| 6397184 | Pay fee       |   1 | [`fb42a70370156f83f20c402a413442fbe71123fe8405a854933de8002df18681`](https://stellar.expert/explorer/testnet/tx/fb42a70370156f83f20c402a413442fbe71123fe8405a854933de8002df18681) |

**[2B0D6E · Three stipends](apps/web/lib/samples/partial-refund.json)**

|  Ledger | Operation      | XLM | Stellar Expert transaction                                                                                                                                                        |
| ------: | -------------- | --: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 6399204 | Fund escrow    |  44 | [`165c00f2d135ad3c6f76acce6d4c63b2c7b2353a47048818f4498da91d300821`](https://stellar.expert/explorer/testnet/tx/165c00f2d135ad3c6f76acce6d4c63b2c7b2353a47048818f4498da91d300821) |
| 6399207 | Pay stipend 1  |  10 | [`e44b625843934126000ae432d95a18540f3473cd2178877e2d54cf7b89e70b90`](https://stellar.expert/explorer/testnet/tx/e44b625843934126000ae432d95a18540f3473cd2178877e2d54cf7b89e70b90) |
| 6399208 | Pay stipend 2  |  10 | [`eb334fe35ab41df22341dd731d290716567afb4414ecffc02796be25ce136482`](https://stellar.expert/explorer/testnet/tx/eb334fe35ab41df22341dd731d290716567afb4414ecffc02796be25ce136482) |
| 6399209 | Pay stipend 3  |  10 | [`9af635987e01d7d9947d638bac78f8598f02a31a514a6b282da4e4ea9e5c82fb`](https://stellar.expert/explorer/testnet/tx/9af635987e01d7d9947d638bac78f8598f02a31a514a6b282da4e4ea9e5c82fb) |
| 6399213 | Pay fee        |   3 | [`a23925388908e04f0fcff777112ca8cf9261dbe620e2460cdbece6f350912799`](https://stellar.expert/explorer/testnet/tx/a23925388908e04f0fcff777112ca8cf9261dbe620e2460cdbece6f350912799) |
| 6399241 | Return balance |  11 | [`19cd135c04b8473287e01d4946a8010c99653afc848e9cefcb15d69381bd555d`](https://stellar.expert/explorer/testnet/tx/19cd135c04b8473287e01d4946a8010c99653afc848e9cefcb15d69381bd555d) |

**[2E7332 · Three stipends](apps/web/lib/samples/unfiled-correction.json)**

|  Ledger | Operation      | XLM | Stellar Expert transaction                                                                                                                                                        |
| ------: | -------------- | --: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 6399246 | Fund escrow    |  44 | [`5306e4338063a0a7fbe10fb08d77d5ba4ab15d3ab669ba54bab505f9587d2eed`](https://stellar.expert/explorer/testnet/tx/5306e4338063a0a7fbe10fb08d77d5ba4ab15d3ab669ba54bab505f9587d2eed) |
| 6399248 | Pay stipend 1  |  10 | [`08170787dc3cd02472d365392ed818bdb956d76b6e0326702b0866704258cfef`](https://stellar.expert/explorer/testnet/tx/08170787dc3cd02472d365392ed818bdb956d76b6e0326702b0866704258cfef) |
| 6399249 | Pay stipend 2  |  10 | [`883812f556d93ec818f9ae515bfdfb9700957df62950dd6b890d6e29a6bd6e0a`](https://stellar.expert/explorer/testnet/tx/883812f556d93ec818f9ae515bfdfb9700957df62950dd6b890d6e29a6bd6e0a) |
| 6399250 | Pay stipend 3  |  10 | [`29b55e58da2ce4a12281c265dca1f7d175957fd04e2b66891b88c4f0c2ef92fd`](https://stellar.expert/explorer/testnet/tx/29b55e58da2ce4a12281c265dca1f7d175957fd04e2b66891b88c4f0c2ef92fd) |
| 6399254 | Pay fee        |   3 | [`bf3edf524a726cf022ecc2206cb09950af2bfd500a04f5642ed6eb852e3781d7`](https://stellar.expert/explorer/testnet/tx/bf3edf524a726cf022ecc2206cb09950af2bfd500a04f5642ed6eb852e3781d7) |
| 6399257 | Pay stipend 4  |  10 | [`1c021925c0e10723810d035d93d5af1d6be138c1648b5d47f535d3e52005cde8`](https://stellar.expert/explorer/testnet/tx/1c021925c0e10723810d035d93d5af1d6be138c1648b5d47f535d3e52005cde8) |
| 6399284 | Return balance |   1 | [`1e3b0081ec7cc52114f9184b616ec7c8aaeb8f0d222dd6b4316302da4735053d`](https://stellar.expert/explorer/testnet/tx/1e3b0081ec7cc52114f9184b616ec7c8aaeb8f0d222dd6b4316302da4735053d) |

</details>

## Delegate a dispatch budget

A sponsor can authorize an independent dispatcher to launch only a fixed list of jobs. The [dispatch contract](contracts/dispatch/src/lib.rs) locks in the owner and settlement address. One grant binds up to four exact plans, a dispatcher, a deadline, a generation and a gross cap. Launching consumes a slot and spending authority atomically.

[Walk through the budget](https://usesteed.vercel.app/budgets) · [Contract `CDLB2IRTE7RMCTGWGCM454ISPLY7Z75BHDQ4ZCF7LN5JHJ5VJ465HQUH`](https://stellar.expert/explorer/testnet/contract/CDLB2IRTE7RMCTGWGCM454ISPLY7Z75BHDQ4ZCF7LN5JHJ5VJ465HQUH) · [Wasm `bd356df9a8cff7eb746667b44b6201659ba0d13b3bbd636ea818087df5141435`](https://stellar.expert/explorer/testnet/contract/CDLB2IRTE7RMCTGWGCM454ISPLY7Z75BHDQ4ZCF7LN5JHJ5VJ465HQUH)

The recorded owner deposited 144 XLM and permitted 100 XLM of launches. One 44 XLM job paid a 10 XLM stipend and a 1 XLM fee. Its 33 XLM refund restored the budget to 133 XLM, but only 56 XLM of launch authority remained. A 100 XLM flight was refused in simulation. The owner cancelled the grant and withdrew 133 XLM.

| Caller     | Action                                            | Enforced limit                                                                                                                |
| ---------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Owner      | Deposit via a native asset transfer, then `grant` | Exact operator, worker, policy, funding source, durations and commitments per slot                                            |
| Dispatcher | `launch`                                          | Current generation, permitted slot, balance, time and unused gross cap                                                        |
| Owner      | `cancel` or `stop`                                | Cancel prevents future launches. Stop revokes spending on one funded job. Earlier eligible work can still earn fees.          |
| Owner      | `withdraw`                                        | After the grant ends, only unreserved funds can return to the fixed owner.                                                    |
| Reader     | `config`, `status`, `plan`                        | Inspect the fixed release, available balance and authorization before signing.                                                |
| Any caller | Settlement `close(id)`                            | At or after the on-chain filing deadline, unused funds return to the original sponsor. For delegated jobs that is the budget. |

[Manage your own Testnet budget](https://usesteed.vercel.app/budgets/manage) with a funded single-signature Varial wallet. Deposit 44 Testnet XLM, choose four synthetic beneficiaries and save the private plan before authorizing the job. The named worker opens that plan to send and prove the stipends. The browser compares the funded terms, ordered transfers and reviewed transaction before submission. Keep the plan private and available to the worker. It contains the ticket openings needed for this run.

The [dispatch SDK example](examples/dispatch-budget/README.md) includes the public report, exact transaction review and a separate opt-in deployment. To inspect the ten saved transactions without a wallet, use the read-only command below.

```sh
bun --no-env-file --no-install examples/dispatch-budget/index.ts --check
```

<details>
<summary>Inspect the ten budget transactions on Stellar Expert</summary>

|  Ledger | Action       | XLM | Transaction                                                                                                                                                                       |
| ------: | ------------ | --: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 6421071 | Deploy       |   0 | [`ef31c076d83291a2b6495b853f0532c1db27851c723c30a8f083e75d7d71ea54`](https://stellar.expert/explorer/testnet/tx/ef31c076d83291a2b6495b853f0532c1db27851c723c30a8f083e75d7d71ea54) |
| 6421072 | Deposit      | 144 | [`2f525545d1b61a3a0dfe892d6c18ceca579169f299e8642d88e14ae39cfb425a`](https://stellar.expert/explorer/testnet/tx/2f525545d1b61a3a0dfe892d6c18ceca579169f299e8642d88e14ae39cfb425a) |
| 6421073 | Authorize    |   0 | [`a6d94666b029f70b3f1413967b0a57c31a24fdeaf3d56a5def031cc45ac7de31`](https://stellar.expert/explorer/testnet/tx/a6d94666b029f70b3f1413967b0a57c31a24fdeaf3d56a5def031cc45ac7de31) |
| 6421074 | Launch       |  44 | [`b2bb98b50ae3a904b7e34c131989f2a6baa2902d8368a72e80e5c7507ca57ced`](https://stellar.expert/explorer/testnet/tx/b2bb98b50ae3a904b7e34c131989f2a6baa2902d8368a72e80e5c7507ca57ced) |
| 6421076 | Send stipend |  10 | [`fa8d35797a77bd94eab74aee363a62397588d661f337d002abdd0e8b4f9a48c1`](https://stellar.expert/explorer/testnet/tx/fa8d35797a77bd94eab74aee363a62397588d661f337d002abdd0e8b4f9a48c1) |
| 6421077 | Release fee  |   1 | [`7e7213e248e5635f61cb30b7548dc6bd78421b33e58704a711ce1ffaa224a651`](https://stellar.expert/explorer/testnet/tx/7e7213e248e5635f61cb30b7548dc6bd78421b33e58704a711ce1ffaa224a651) |
| 6421079 | Stop work    |   0 | [`1e7cfe86e85ca12e4b76d4439731d64f39c9f649527898755c241ff7d8c77181`](https://stellar.expert/explorer/testnet/tx/1e7cfe86e85ca12e4b76d4439731d64f39c9f649527898755c241ff7d8c77181) |
| 6421096 | Close        |  33 | [`ccd9448e69b899e8f741b8eebcd74fe8bb3d26859c8ac0fd69f3e930d03d3f7a`](https://stellar.expert/explorer/testnet/tx/ccd9448e69b899e8f741b8eebcd74fe8bb3d26859c8ac0fd69f3e930d03d3f7a) |
| 6421098 | Cancel       |   0 | [`5f5d40c0f46a5a07a2ecedb7d223d52923ac8bef101a72d78b435d673bef7ceb`](https://stellar.expert/explorer/testnet/tx/5f5d40c0f46a5a07a2ecedb7d223d52923ac8bef101a72d78b435d673bef7ceb) |
| 6421099 | Withdraw     | 133 | [`5823bf9a1ef82ba0dca977f58dee4968b25273815010e670903f8925a3a01023`](https://stellar.expert/explorer/testnet/tx/5823bf9a1ef82ba0dca977f58dee4968b25273815010e670903f8925a3a01023) |

</details>

## Run both applications locally

Use a macOS or Linux development environment with Git, Bun 1.5.0, [rustup](https://rustup.rs/), a native build toolchain and [Stellar CLI 30.1.0](https://developers.stellar.org/docs/tools/cli/install-cli). The [Rust toolchain](rust-toolchain.toml) selects Rust 1.100.0 and the `wasm32v1-none` target. The first build downloads dependencies. The frozen proof artifacts are checked in. You can run the demo without Circom, Docker, PostgreSQL, a separate Node.js installation or an AI subscription.

```sh
bun install --frozen-lockfile
rustup show
bun run doctor --full
bun run demo
```

Open [the desk on localhost:4310](http://localhost:4310/app). The launcher builds the Wasm contracts and browser worker, starts a production Next.js build, then runs Hono and a worker with local SQLite. This rehearsal computes proofs and executes contracts locally with simulated authorization. The demos on the desk make no Testnet payments. This rehearsal does not run the shipment server, so it cannot play the shipment on the home page.

1. **Dispatch a drone.** Choose **Off route at 11**, review the terms and fund the flight. To trigger the exception yourself, choose **Stay inside** instead and select **Introduce deviation** within 12 seconds of funding. The flight lasts 18 seconds. Inspect sample 11, prove the flight and open the receipt. The unearned 25 XLM returns to the sponsor 4 minutes after funding. Compare with a **Stay inside** flight without intervening.
2. **Run the payment agent.** Choose x402 or MPP under **Report via** before funding. Inspect the 40 XLM principal and 4 XLM fee reserve. Follow line 04 back to transfer 03 and prove the three earned fees. Pay recipient 04 before minute 10, then file the updated proof before minute 15 to earn the final 1 XLM. Both windows start at funding.
3. **Verify independently.** Download a receipt, open [the verifier](http://localhost:4310/verify) and check it against **Active deployment**. Use **Saved Testnet examples** for JSON from [the gallery](http://localhost:4310/examples). The [CLI guide](examples/verify-receipt/README.md#get-an-archive) explains how to save the matching local manifest for use on another machine.

**Run shipments with passkeys.** This build and server use Stellar Testnet and test money. Open the address that the second command prints. A passkey does not work at 127.0.0.1.

```sh
STEED_API_PORT=4571 bun --no-env-file scripts/local.ts build
bun --no-env-file scripts/quality/ship/serve.ts
```

Companies and orders made there are gone when you stop it with Ctrl-C. `bun --no-env-file scripts/quality/ship/passkey-browser.ts --testnet` plays the same pages in Chromium with a virtual passkey device.

**Resume a guest run.** Stop with Ctrl-C. Keep the private `.steed` directory, restart `bun run demo` in the same checkout and open the [execution desk](http://localhost:4310/app) in the original tab. Deadlines keep running. Guest sessions expire one hour after creation. Save public receipt links or JSON before signing out. A new guest gets a separate workspace.

**Check a refund.** Closing requires a transaction. The loopback worker attempts eligible refunds while it is running. Reopen the original case from **Desk** after a restart. On Testnet, anyone can also call `close(id)` once ledger time reaches `claimEnd`, even if the original worker is offline. The sponsor address is fixed at funding. Use [direct recovery](http://localhost:4320/recover) or the [SDK](packages/sdk/src/direct-close.ts) with an independent Testnet wallet. A historical receipt remains a record of its own revision.

Override both ports with `STEED_WEB_PORT` and `STEED_API_PORT` if needed. Use separate checkouts for simultaneous builds. Each Next.js build binds its own API origin. The optional local timing display requires `STEED_LOCAL_DIAGNOSTICS=1 bun run demo` and a visit to `http://localhost:4310/?measure=1`.

## Try fresh Testnet settlement

Run the backend locally against Stellar Testnet only if you intend to create **public Testnet transactions**. Use a dedicated development machine and disposable project identities. The provisioner requests a Friendbot grant, creates the synthetic actors and deploys the verifiers and settlement contract. It stores signing material outside the repository under `~/.config/steed/testnet` by default. The following steps assume the dependencies above.

```sh
bun run contracts:build
bun run testnet:provision inspect
bun run testnet:provision provision --confirm-testnet-writes
bun run testnet:provision check
STEED_SPONSORSHIP=public bun run testnet:demo --confirm-testnet-writes
```

Open [localhost:4320](http://localhost:4320) and use sponsored guest access. For an interrupted setup, reuse the same private directory and verify its state. Set `STEED_TESTNET_DIR` to select another private directory outside Git. Keep the journal, server environment and databases private. Only distribute approved public receipts, the public deployment manifest and digest, and the optional public funding manifest.

- **Local backend** — The Next.js server binds to loopback and proxies `/api/v1` to Hono on port 4321. The worker and account service use encrypted project data outside Git. `STEED_SPONSORSHIP=public` activates durable spending limits even on loopback. It does not publish or expose a service. [Limits and recovery](infra/README.md#sponsorship-limits) describe admission, worker restarts and the separate passkey quota.
- **Accounts** — Smart Account Kit supports passkeys and a separately enrolled backup. Either owner can control the account. Test recovery and revoke a lost key while you still have a working owner. A passkey belongs to its relying party. External-wallet actions need a compatible wallet on Testnet.
- **Planner** — The agent can choose allowed tools. A separate executor validates the mandate, destination, amount, budget and expiry before signing. The interface identifies deterministic fallback. For an optional local model use `STEED_OLLAMA_MODEL` with an installed model, or run `bun run planner:build` on supported Apple hardware and set `STEED_APPLE_PLANNER=1` for the Testnet launch. Choose one.
- **Machine payments** — x402 and MPP Charge share Stellar SDK 17.5.0. A paid reconciliation report costs up to 0.01 Testnet XLM, separate from principal, earned fees and network charges. The local rehearsal previews it for free. Bun can report a blocked upstream MPP prepare script. Keep it blocked. The [workspace build](packages/paid-service/scripts/build-mpp.ts) checks the pinned source and compiles the required exports.
- **Network costs** — The Testnet contract relay uses the recent [Soroban inclusion fee at the 95th percentile](https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getFeeStats). It offers 0.001 to 0.02 XLM for inclusion when the budget allows, using the lower bid if the quote is unavailable or stale. The [resource fee and inclusion bid](https://developers.stellar.org/docs/learn/fundamentals/fees-resource-limits-metering) together stay within the existing 0.1 XLM default limit per transaction. The relay refuses to sign if the simulated resource fee leaves less than the network minimum.
- **Unconfirmed claims and refunds** — Resume the original journal. A missing result, a timeout or the local clock cannot establish non-inclusion. For an expired claim or close, Steed checks the signed invocation, ledger time and history, unused payer sequence and the agreement before retiring the attempt. A fresh operation can then settle the refund. Funding, grants, beneficiary transfers and report purchases remain subject to their own reconciliation rules.
- **Alternate payment evidence** — The [observer example](examples/observer-run/README.md) uses ordinary Stellar payments with an independently signed observation. The agreement fixes its evidence source when funded. This example is available through the SDK and has a different trust assumption from contract-recorded transfers. Its optional mixed run adds an unrelated provider transfer so you can check that it earns no fee.

### Check a payment rail on Testnet

With the Testnet demo running, choose **one** command in a second terminal with the same checkout, private directory, ports and optional gateway pin. Each new rail and run-name pair funds a separate 44 Testnet XLM agreement, plus a 0.01 XLM report and network fees.

| Report     | Command                                                          |
| ---------- | ---------------------------------------------------------------- |
| x402       | `bun run test:testnet x402 review-x402 --confirm-testnet-writes` |
| MPP Charge | `bun run test:testnet mpp review-mpp --confirm-testnet-writes`   |

Both commands check the 3 XLM claim and 1 XLM correction. Add `--pause-after-claim` to inspect the first receipt. Resume without that flag before the ten-minute work deadline. After an interruption, reuse the same rail, name and directory so the CLI can look up the original command. The private checkpoint requires the original one-hour guest session. Save the exported `receipt-<id>.json` files and public deployment manifest for later verification.

To test competing claims and repairs, `bun --no-env-file scripts/quality/compete.ts race-01 --confirm-testnet-writes` funds a separate x402 agreement at the same cost. Reuse the original name to resume. The check verifies four transfers and two fee payments even when several requests compete for each revision.

### What happens if a worker stops mid-payment?

In a separate [restart exercise](scripts/quality/restart/README.md), the worker stopped as soon as Stellar Testnet accepted a claim, before it saved the result. Its replacement looked up the original hash with new submissions disabled. It confirmed [one 100 XLM payout in ledger 6410423](https://stellar.expert/explorer/testnet/tx/97481ba3ad83b2b46754a67d7fc7cac82b7eb7d2c6aadc02abf79f70d2facf7b) and a closed agreement at revision 1. The offline version also tests a delayed confirmation.

### What can change after funding?

A sponsor can use the [funding gateway](packages/provision/README.md) to change the admission rule for future agreements. The rule has no custody. Settlement and proof verification stay fixed for funded agreements. Direct sponsorship remains available.

In one Testnet run, the [first claim](https://stellar.expert/explorer/testnet/tx/8e5830d6cb59f23e901d6706029f1b486b8028a86aa415fb895b2a06f5ad4843) paid 3 XLM. Two separate Testnet keys [proposed](https://stellar.expert/explorer/testnet/tx/2ace0baa2f5cd7bc53b1cec59b3a1f0c98507132028e55eacc7e97eb777501af) and [activated](https://stellar.expert/explorer/testnet/tx/54704a7ea56d8be452a7ea4e681fdd0ee0008fcd6d266554079b6e5b76855a24) a stricter minimum filing period for new payments. The original agreement [paid its final 1 XLM](https://stellar.expert/explorer/testnet/tx/3ba22d14e0b20b2d13f21fdfc8640c2215f99802c0724e32e7cc92f7d0b12d79) after the fourth transfer, under its original terms.

The [policy change reader](examples/policy-change/README.md) checks all three proofs without a wallet. Add `--network` to independently verify the nine public transactions behind this example.

```sh
bun --no-env-file --no-install examples/policy-change/index.ts --network
```

## How the decision works

The [settlement contract](contracts/settlement) holds the reserve and pays only the increase in proven entitlement. It rejects a stale revision. After the claim window closes, the unearned balance can return to the sponsor. A correction can cover missing work. It cannot rewrite signed flight history.

The browser uses a [worker](packages/prover-worker) and [Groth16 circuits](circuits/README.md) to prove a policy result. The [Soroban verifier](contracts/verifier) checks the claim with its public inputs. The [receipt SDK](packages/sdk/README.md) lets a reviewer check the evidence without operating the app. The [receipt example](examples/verify-receipt/README.md) explains offline and network checks.

**Trust boundaries**

A proof checks the supplied evidence. A simulated dock signature only attests to the simulation. The observer introduces a trusted signer. Private views contain operational data such as the sampled route, roster and invoice mapping. The service processes that data. Receipt JSON omits those records. Public examples illustrate the route and invoice error with synthetic data. The proof checks 16 samples or counts matched tickets. It does not certify a continuous flight path or verify invoice rows. Stellar exposes addresses, amounts, timing, commitments and signatures. A `pay_once` call discloses the paid ticket index, recipient and salt. The observer example puts a ticket digest in a public memo. Paid tickets can be linked to recipients. The proof setup had a single local contributor and is for testing only. This code has no production security audit.

### Who can move the principal?

The sponsor funds a contract payment job with 40 XLM for beneficiaries and at most 4 XLM in provider fees. The contract checks the worker's authority on [`pay_once(id, index, to, salt)`](contracts/settlement/src/lib.rs). The ticket binds the agreement, slot, recipient and opening. It can move exactly 10 XLM once, before the work deadline and while the job is active. Payment and record creation are atomic. The contract rejects a reused slot or substituted recipient. Two separate approved tickets could still refer to the same person.

The worker can spend an authorized ticket **before** a proof exists. The proof determines the operator's fee. An invoice line, a tool purchase or the AI planner’s recommendation cannot create a transfer or increase that fee. The observer example instead escrows the fee alone. Its provider sends principal using ordinary Stellar payments and a separate signer attests to the ledger records.

### When is a proof worthwhile?

The target buyers are dispatch companies paying independent operators and program sponsors paying disbursement providers. A dispatch company may want to keep movement data off-chain. A sponsor may want to avoid publishing the full roster and assignment rules. Those are design hypotheses, with no pilot or customer claim.

| Approach                              | What the reviewer trusts                                       | Public data and cost                                                                                                                               |
| ------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Signed input with a direct rule check | Signer reports accurate data and the contract applies the rule | Publish the inputs and pay to check each record. A simpler option for public inputs.                                                               |
| Signed verdict                        | Signer reports accurate data and computes the right result     | Transmit a small signed result. No independent check of the hidden calculation.                                                                    |
| Steed’s Groth16 proof                 | Evidence source, committed rule, verifier and proof setup      | Compute a proof locally, verify it on-chain and keep raw samples and the full roster out of receipts. Proving time and setup are additional costs. |

## Built during Full Orbit

The first commit in this repository is [`b928a09`](https://github.com/dadadave80/steed/commit/b928a090bd20d01ab84d8498874b4a2d3ec8eb9b), created on 23 December 2026 at 05:02:17 UTC, during [Stellar Hacks Full Orbit](https://dorahacks.io/hackathon/stellar-hacks-full-orbit). The repository has no pre-event parent. Inspect the [initial tree](https://github.com/dadadave80/steed/tree/b928a090bd20d01ab84d8498874b4a2d3ec8eb9b), [changes since that tree](https://github.com/dadadave80/steed/compare/b928a090bd20d01ab84d8498874b4a2d3ec8eb9b...main) and [signed history](https://github.com/dadadave80/steed/commits/main). The comparison starts after the root commit, so inspect both links for the full body of work.

This build implements the Steed contracts, proof policies, execution services, SDK, browser application, original Blender exhibits and reproduction tools. The idea draws on earlier exploration of evidence-based payment. A solo developer used parallel AI coding tools during implementation and testing. The build also uses existing libraries, including Stellar SDK, Soroban SDK, Smart Account Kit, Circom, snarkjs, Next.js and Three.js. The [dependency, artwork and data notices](THIRD_PARTY_NOTICES.md) identify the third-party components, public terrain and map sources.

## Continuous integration

[Verify Steed](https://github.com/dadadave80/steed/actions/workflows/checks.yml) runs on pushes, pull requests and merge queue entries. It compares Git trees and follows workspace imports, shared assets and contracts loaded by other tests. Independent checks run in parallel. The final **CI** check fails if a selected job fails, gets cancelled or unexpectedly skips.

To see which checks a change selects, pass repository paths from the project root. The first example selects one web test. The second also checks the contracts that use the verifier.

```sh
bun --no-env-file --no-install scripts/ci/affected.ts apps/web/components/mission.test.ts
bun --no-env-file --no-install scripts/ci/affected.ts contracts/verifier/src/lib.rs
```

Omit the paths to see every check. Select **Run workflow** in GitHub Actions to run them all. The workflow uses disposable databases and a local Soroban host. It needs no signing credentials and makes no deployment.

## Reproduce the checks

The [synthetic account exercise](examples/account-check/README.md) tests a backup passkey, replacement of the first owner and recovery of the same funded case. The default fixtures run offline. The optional Testnet exercise uses separate software credentials and a private retry journal.

| Command                                                             | Scope                                                                                                                         |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `bun run typecheck` · `bun run lint` · `bun test`                   | TypeScript, Biome and workspace tests                                                                                         |
| `bun run contracts:test`                                            | Rust unit tests and compiled Wasm against proof vectors                                                                       |
| [`bun run test:browser --check`](scripts/quality/browser/README.md) | Check browser-test setup without launching a browser. The full journeys require the compiled local app and browser binaries.  |
| `bun run test:host` then `bun run test:journeys`                    | Build the local host before testing concurrent sessions, recovery, privacy and accounting                                     |
| `bun --no-env-file scripts/quality/demo.ts`                         | Production build and both guest paths in a fresh checkout after `test:host`                                                   |
| `bun run test:postgres`                                             | Disposable PostgreSQL integration checks with local PostgreSQL 18 tools                                                       |
| `bun packages/prover-worker/scripts/browser.ts --bench --vectors`   | Run `bun run proofs:build` first. Open the [browser benchmark](circuits/README.md#run-the-frozen-release) at the printed URL. |

The [flight deadline checks](scripts/quality/window/README.md#file-a-delayed-handoff-or-leave-it-missing) allow 50 seconds for work and another 90 for filing. When the dock record never arrived, the [entire 100 XLM returned](https://stellar.expert/explorer/testnet/tx/b085071bc47e8faafe0ffd95d87ddf84b83c6f98818824c986ab5855431dc0df). In a second flight, the handoff occurred at 18 seconds. The sponsor [revoked future authority](https://stellar.expert/explorer/testnet/tx/c58739a4d8eb752441473e863fe7791164a8f482938fa5f2e63968888ff66f37) at 25 seconds. The [original handoff was filed](https://stellar.expert/explorer/testnet/tx/42484f79b1e09fe63523d594bf644a9ac9d27eda84571c3404b757d7cd3f49fd) at 60 seconds, earning the operator [75 XLM](https://stellar.expert/explorer/testnet/tx/fde721fe0bc2cec93b5a04d3b9bf4e6d5e6d303c221151a7e1b3702547907c9e). The route bonus of [25 XLM returned](https://stellar.expert/explorer/testnet/tx/ba2eaebb0e3236ce4472b48f676645c0245bc03ab962335073479c28fdaca293) after the filing window closed. Both checks use synthetic evidence and valueless Testnet funds.

The [short Testnet payment checks](scripts/quality/window/README.md) exercise two deadline outcomes. The [missing fourth transfer](https://stellar.expert/explorer/testnet/tx/19cd135c04b8473287e01d4946a8010c99653afc848e9cefcb15d69381bd555d) returned 10 XLM principal plus 1 XLM fee to the sponsor. When the [fourth transfer landed but its proof was never filed](https://stellar.expert/explorer/testnet/tx/1e3b0081ec7cc52114f9184b616ec7c8aaeb8f0d222dd6b4316302da4735053d), only 1 XLM returned. The test CLI uses 120 seconds for work and 60 for filing.

See the [hosting guide](infra/README.md) for the separate read-only web build, PostgreSQL service configuration and worker delivery. The [Bay scene notes](packages/bay-scene/README.md) describe the terrain and simulated sites. Run `bun examples/telemetry-run/index.ts` for a [synthetic MAVLink log](examples/telemetry-run/README.md) that exercises both outcomes and rejects a missing reading. The simulation provides no flight clearance or navigation advice.

## License

The independent core contracts and SDK use Apache-2.0. The app, proving code and other original work use GPL-3.0-only unless listed separately. See [component licenses](LICENSE), [third-party notices](THIRD_PARTY_NOTICES.md) and [dependency licenses](LICENSES/Dependencies.txt).
