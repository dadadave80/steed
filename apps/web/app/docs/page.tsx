import { FLIGHT_WINDOWS } from "@steed/engine/desk";
import { TERMS } from "@steed/schema";
import { ArrowRight, ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { DownloadPin, GuideContents, Snippet } from "../../components/guide-tools";
import { CopyValue, Transaction } from "../../components/parts";
import { archiveOnly } from "../../lib/mode";
import { ON } from "../../lib/private-orders";
import { example, sampleDigest, samplePin } from "../../lib/samples";
import "../../components/paper.css";
import "./guide.css";

export const metadata = { title: "Developer guide" };
const chapters = [
  ["shipments", "Ship an order"],
  ["private", "What is private"],
  ["samples", "Four finished samples"],
  ["proof-limits", "What a proof covers"],
  ["fresh-delivery", "Earlier demos"],
  ["lab", "Try a proof"],
  ["examples", "Testnet examples"],
  ["local", "Run locally"],
  ["agreement", "How settlement works"],
  ["payments", "Payment evidence"],
  ["budgets", "Dispatch budgets"],
  ["verification", "Verify a receipt"],
  ["sdk", "Use the SDK"],
  ["release", "Release and limits"],
] as const;
const examples = [
  ["delivery", "Off-route delivery", "75 XLM paid", "25 XLM returned after the deadline"],
  ["clean", "In-corridor delivery", "100 XLM paid", "All 16 samples passed"],
  ["payments", "Corrected disbursement", "3 + 1 XLM paid", "One new transfer earned the last fee"],
  ["missing-handoff", "No handoff claim", "100 XLM returned", "The claim window closed with no proof"],
  ["partial-refund", "Three stipends sent", "11 XLM returned", "10 XLM unspent and 1 XLM unearned"],
  ["unfiled-correction", "Fourth stipend sent", "1 XLM returned", "No new fee claim before close"],
] as const;
const samples = [
  [
    "Sealed, and in range",
    "Proven sealed and cold",
    "80 XLM to the carrier",
    "/waybill/cef7b313f1387ad9c723079e69cd35541f0bac8e6b63a4446277ba49ef86bcdb#w1.KXvEP5k9OQXi_x9iNWFCDmuR6K0SsveBVcchuiJiSu4ZaHrxcfaEIhI9UvEInAHW9nGvsVmOm7JvyW504AYMgQo3ivHrIbrlqlmv_ab-y0pp_zQ8MDET9RCgprFFej9kHuzaPs4V2VOzFoQxlRsKen_2vfaVsHmmlPWfeAedpJQAXF8EcsBR5FzpWDiIcF_Nxg32bTIjvOYIIgWm2JfoiRz60ZjF9IisBK0Ig-uCvg7nNztpDPFk4FhsU4z3zGlRKcC487pKuMLuo3MpjFYWtBTUzBoGEuXz6v1T6iTuZxgUOaHOQRAF7ECivroV_3BYIDlsaBr5TfcCN2kTgf1MXwdtbd-E7zMVTO9N141H3_bYF9SfpOCmb_p47554tc-GglIeipPtZGjNl2E8_50fvFDSOUvGSF4BX_-Hwe5GgzWKCe5sIkzgGXBZViyF2tixeQcAywozBddW_q3xaxygBw.sLj4zcxDs1UZTJcH3iVwxpA9xMTguSlhD1cgAfa0I6lbUFHqoHpryfjr2jKdt2xjeHlMsVbHCwDvAEv3tIw1r-Bn-Eu_2LjcneVMdeYK-sgB1fIJZmjVJDJ4-kDczN9RF72j2o4n9Gd_gCQU2600KXmqT876eRGR9PBk4E5rMUYpgm14sbgANmHPH2S2dIfhzyEv0qshhnX29bq4WSGFRF06wsk_93iCUKdZTGuOjEgLaKkeRTHzikkcwUUHPqKP",
    "17bda3da8e27f4677f802414dbad342979aa4fcefa791191f4f064e04e6b3146",
    "29826d78b1b8003661cf1f64b67487e1cf212fd2ab218675f6f5bab859218544",
  ],
  [
    "Opened halfway, still in range",
    "Proven opened or out of range",
    "60 to the carrier, 20 back to the shipper",
    "/waybill/dcfc0f8a4bde10587917ab67ab9cb85be943a333e4e75d71b0b69162064b4066#w1.EWUa3dqDhBfnl4_QnAkmL_QPk5jw0rYvDcXxG8q0x9kCEyVxZGEfHp9W5pVYrCdxIIUkbnP0m2gc2qGw7tU0gBgWYqT97NIMoQbRt6G4N7OtZFs1SxjhWp8K9rxKt3IFGpr0kF-c7w7LIzlnbCB4XsIZAC0cahS1aI3JPiFsVPUMOo5OkVLnVZcdx4_eZFzQijmRgyqaaYvkBHE5yxNtyictv5SKUUtS73E8rDgHvVQoAieLOS-j1_yNsx_IYEitLiSJsXzYVylBKWVgP2l4Jugd9rZYRWjhLBqbDKjIJMgAkvGy7DxX_QKU4e2GMEl8CNAaMN4OGZgBbTAJvBOS_y73GZ3Vv6NcK7vKcwqEu1WYGyZ30vBsnYlVuufYpiZKYfZjMYbVoE3cJ5bqQNz13QtoRq6LcUMn3p3-_SQwrNAs2ZlZ_-A1deA377JcGF6jyGB1EvUYmmjiUzxUpeqDCQ.lO-MYhPcoPDBSs0DLyM24rXY4RmqL0TU6zyL2U0iI89P3Lo-Z0rz7LOgDDVcngjquTR1-s5SoCvWFPvrG9w12VWh4SD81rSOkgLczzJPSkLPoAMxF_iA2s0PH3qZ8kxLpY3-LRbLS5Af40AOd6JyTkRZJkxQ7DZfnjDN1CLbP930HYf6kLgmLvE-mnyxm3kthERPpuI-A1crrUExh-W2tdz-Jv7K0lvHQJkAp5GBQmGHovC_hx4xovIZosYobF_d",
    "a58dfe2d16cb4b901fe3400e77a2724e4459264c50ec365f9e30cdd422db3fdd",
    "f41d87fa90b8262ef13e9a7cb19b792d84444fa6e23e03572bad413187e5b6b5",
  ],
  [
    "Sealed, but 9.40 °C from halfway",
    "Proven opened or out of range",
    "60 to the carrier, 20 back to the shipper",
    "/waybill/84e6108642866f6d4df431531b95be43cceb10c24d5cc019f193d5c686a10cdb#w1.BVXMduBvxu49O2bQBaK1GEW_vnJzHQ4QHMeY86O7U3kRzi0LwQYfmD7_MIuUbraJOpckS5EMd0kAj_CMyM5NDAF077YBsNpbovWS-5AUfZHZ08-qIrAQqfZp4vWLte5wHrV4RQz0ZzwfEZ-ag8wEYpBZYfORiaVPVbVSZHVjgMwrc5HQX3cBkn7G1vIN1nUp3qmer03iSJALBVlWf_3lry84Q2YDAacYEBFjVgVFinqyDQIudfGEPJiO2C1NQNRcH2ITTEALhAxgUSkrvYMLqP_MUGrCTSmSrR5Us8sqTGkHa-gLZeHo35g90hzbzIfSbFFef_e574adc_aepguALxVd3-RLWdM91nPiiXjj7mM_Xb1aby9peuE6A9nkb6oZbR570tVWcoxf9tP3oLsu6PUw1b0krIjzejoXYkIFnj5zdLr3exjrYgj9rT7HE5FxlBn068_jjiFeZjkNuPE3BA.bS9GEaTFRjVbnkqa11QyltqFdBupTka1x2kvQFJ6Y8LaxNb_pnnVqTdcYNBMSTlf-4139tDo4M0e0gtUWYKQuJY0ByxXoXLYmeMbX90kRMhDNPzoum-quhDIwshqh7iSbfCtYGz3TD3FxUw5rkhx8mhHEZezhUWbweBfHEOy5jqpgml0V_7fCFbCzaGbvJrwBWt85x5R-UgZV6mOhfxqpXUrU_V7fGpugUYKRxq0FCvwccuznQi2V9eSpO502Oo-",
    "6df0ad606cf74c3dc5c54c39ae4871f268471197b385459bc1e05f1c43b2e63a",
    "a982697457fedf0856c2cda19bbc9af0056b7ce71e51f9481957a98e85fc6aa5",
  ],
  [
    "Sealed and in range, but no proof was sent",
    "No proof filed",
    "60 to the carrier, 20 back to the shipper",
    "/waybill/d6bbcff962a597f06eb1b59d24b75b5f57be841b16e48eaa7e94d8f1e5aaeaec#w1..EihWgqRTszPzwIHVLLTxmkBn24lsxUUYNZAWwp-MTjr6m4cHnwP51038AOmpA4G8ogf0ljP6iJH2bE_sGsJGeW4LcQWXk-ovv3wrCwAOMQPy-d-E1NreJSgnCFq_BUBDXY0jI08YKVDfeJXbF-oFB9HO12fKbEI_-1wfrOy3xkJQwyNP0uWh7KLyPIJZTsa7vbYOPDsCqjNesRrnwauNn5qAvF2gNd1CW7d6RVL_wO7AK-k6K9Ao6hfxfFhpcSRB",
    "5d8d23234f182950df7895db17ea0507d1ced767ca6c423ffb5c1facecb7c642",
    "50c3234fd2e5a1eca2f23c82594ec6bbbdb60e3c3b02aa335eb11ae7c1ab8d9f",
  ],
] as const;
/** Our own finished sample shipment. Written out here because the archive build carries nothing of lib/ship. */
const sampleShipment =
  "/shipment/84e6a76a3b484de4162d3e24b368063979482d669926238fa559d4b9770d3a5b#s1.AY5PUhnXDlksBAYhFgOc2MiNneH3-_OYV4LHyfxWKtQwb1L7ZGuZ246xTlVXw87QTrnN1U8isfVq3CA3qn5Vo4wSRXz6I0i2FZyljXHy6Cbdfbw7bCQsh52Bt5FWJrvuOqSU9hzKxjTaZfmWpUCvHctOmopufm6_JqE4E1R4bZOGBzF2i5IdhNND1ZAz31S1oTCbvkSZxdIqA48kCCLoZeDAQhBihEuqQ8f8DVdIH9bOr42mVkjK4ZTHLPh5g5wo9wNICibtrESqRUiDgpGVNsdQszEY2CKuhfJ7pugsRBGOy9EmZkVQzAIzTK8lpvXXWe-6nXzyTMPRqCN3fuUc-yXBwMQtQTpUkmItvXiZ9B_xynmVgD9jaA8DqHwyfRlzQa8";
const verifyDownload = `PIN=/path/to/deployment.json
RECEIPT=/path/to/receipt.json
EXPECTED=replace_with_independently_obtained_digest
bun --no-env-file --no-install -e '
  import { deployment } from "./packages/schema/src/index.ts"
  const pin = deployment.parse(await Bun.file(Bun.argv[1]).json())
  const digest = Bun.SHA256.hash(JSON.stringify(pin), "hex")
  if (digest !== Bun.argv[2]) throw Error("Deployment digest mismatch")
  console.log("Deployment digest matches", digest)
' "$PIN" "$EXPECTED" &&
bun --no-env-file --no-install examples/verify-receipt/index.ts check \\
  --pin "$PIN" --file "$RECEIPT"`;
const readWaybill = `stellar contract invoke --network testnet --send no \\
  --id CCHE6UQZ24HFSLAEAYQRMA443DEI3HPB6757HGCXQLD4T7CWFLKDAFGJ \\
  --source-account GD4J7B7DY6Y2N5INIDTJBLX5C5GAA2VXVZOKHNWCNJKY6R6MSQUNHDRU \\
  -- get --id dcfc0f8a4bde10587917ab67ab9cb85be943a333e4e75d71b0b69162064b4066`;
const verify =
  'SAMPLES=apps/web/lib/samples\nbun run verify check --pin "$SAMPLES/deployment.json" --file "$SAMPLES/payments.json"';
const check = `import { reader } from "@steed/sdk";
import { checkArchive } from "@steed/sdk/check";
import { testnetRpc } from "@steed/sdk/rpc";

const archive = await reader(origin).archive(publicId);
const settlement = pin.network === "testnet"
  ? testnetRpc("https://soroban-testnet.stellar.org", pin).settlement
  : undefined;
const checks = await checkArchive(archive, { pin, settlement });
console.log(checks);`;
const observe = `bun examples/observer-run/index.ts initial --run case-01 --confirm-testnet-writes
bun examples/observer-run/index.ts status --run case-01
bun examples/observer-run/index.ts repair --run case-01 --confirm-testnet-writes`;

export default function Guide() {
  return (
    <article className="paper guide">
      <div className="crumb">
        <strong>Developer guide</strong>
        <span className="rev">Stellar Testnet</span>
      </div>
      <header>
        <h1>From sealed box to receipt</h1>
        <p>
          A box can pass through several carriers. If it arrives opened or warm, the last signature does
          not say on whose trip that happened. Steed pays each carrier for its own trip, and shows which
          trip has no proof that the box stayed sealed and cold. This page says how, and what nobody can
          check. The earlier demos, a drone delivery and a payment agent, follow after it.
        </p>
        <div className="guide-paths">
          <a className="inline-link" href="#shipments">
            Ship an order <ArrowRight aria-hidden size={16} />
          </a>
          <a className="inline-link" href="#fresh-delivery">
            Earlier demos <ArrowRight aria-hidden size={16} />
          </a>
          <Link className="inline-link" href="/lab">
            Try a proof in your browser <ArrowUpRight aria-hidden size={16} />
          </Link>
          <a className="inline-link" href="https://github.com/dadadave80/steed">
            Source on GitHub <ArrowUpRight aria-hidden size={16} />
          </a>
        </div>
      </header>
      <div className="guide-columns">
        <GuideContents chapters={chapters} />
        <div className="chapters">
          <section id="shipments">
            <h2>Ship an order</h2>
            <p>
              An order is split into trips. Each trip is a waybill: a small agreement on a Stellar
              contract with its own locked money. Steed’s server never holds it.
            </p>
            <p>
              {archiveOnly ? "On the live site" : <Link href="/">On the home page</Link>} you play all
              eight companies of Order 204: 400 vaccine doses, three trips, 235 XLM. Their keys stay in
              your browser, and the transactions are real, on Stellar Testnet.
            </p>
            <ol>
              <li>
                Press <strong>Try the demo</strong>, then <strong>Lock 235 XLM</strong>, then{" "}
                <strong>Go to the next step</strong>.
              </li>
              <li>
                <strong>Sign the pickup.</strong> The factory and the carrier sign, and the carrier gets
                10.
              </li>
              <li>
                <strong>Open the box</strong> within about 15 seconds of the pickup. The seal breaks and
                warm air gets in. If you miss that, the box stays shut, the cheat is the shipper’s, and
                the real proof pays the carrier all 80.
              </li>
              <li>
                <strong>Sign for 400 doses, opened.</strong> The next stop’s screen opens by itself, 15
                seconds or a little more after the pickup. The answers are ready: the seal is broken. The
                port hub signs, the carrier gets 50, and the cheat opens by itself. If the box stayed
                shut, the button reads <strong>Sign for 400 doses, intact</strong>. A company of your own
                has to say how the box is, and count it.
              </li>
              <li>
                <strong>Change the answer.</strong> You send the real proof with another answer. The
                contract refuses it with error 307.
              </li>
              <li>
                <strong>Swap the readings.</strong> You send a real proof of 16 invented readings. The
                contract refuses that too.
              </li>
              <li>
                <strong>Settle with the real proof</strong> within five minutes of the delivery. An
                opened box sends the last 20 back to the shipper. A box that stayed sealed and cold pays
                them to the carrier.
              </li>
              <li>
                For trips 2 and 3, press <strong>Go to the next step</strong>,{" "}
                <strong>Sign the pickup</strong>, <strong>Sign for 400 doses, intact</strong> and{" "}
                <strong>File the proof</strong>.
              </li>
              <li>
                Press <strong>Open the shipment page</strong>. It is the shipper’s own page.{" "}
                <strong>Copy the full link</strong> gives you a link that opens everything, and{" "}
                <strong>Open the shared page</strong> shows what anyone with that link can read and
                check.
              </li>
            </ol>
            <p>
              You can also say nothing. After you open the box, the cheat’s screen offers{" "}
              <strong>Or say nothing.</strong> Nothing is signed or sent, and you can go on with the next
              trip. Nothing goes back by itself. When the five minutes are over, anyone can send the 20
              XLM back to the shipper, and the trip then reads <strong>No proof filed</strong>.
            </p>
            <p>
              A real stop looks at the seal, signs for the delivery, and only then opens the box and
              counts. A box opened before the delivery is signed fails the trip. The stop’s count is a
              second signature. It moves no money.
            </p>
            <h3>The three endings</h3>
            <dl className="guide-defs">
              <div>
                <dt>Proven sealed and cold</dt>
                <dd>
                  In all 16 readings the seal was closed and the box was between 2 and 8 °C. The carrier
                  gets the bonus.
                </dd>
              </div>
              <div>
                <dt>Proven opened or out of range</dt>
                <dd>
                  At least one reading failed. The contract gives one answer, so it cannot say which. The
                  carrier’s own screen can, because it has the readings. The bonus goes back.
                </dd>
              </div>
              <div>
                <dt>No proof filed</dt>
                <dd>
                  No valid proof came in time. Anyone can then send the bonus back to the shipper. Only
                  the carrier knows more than that. A carrier with a bad record gains nothing by filing
                  it, so most bad trips will end here.
                </dd>
              </div>
            </dl>
            <p className="fine">
              Map services and data available from U.S. Geological Survey, National Geospatial Program.
            </p>
          </section>
          <section id="private">
            <h2>What is private</h2>
            <p>
              When you write an order, your browser locks the goods, the names, the places and your note
              before it sends them. Steed’s server keeps the locked text and cannot read it.
            </p>
            <p>
              <strong>Public on Stellar, for everybody:</strong> the address that each company signs
              with, every price, every deadline, the exact times, how each trip ended, and that the trips
              of one order belong together.
            </p>
            {ON.stops && (
              <p>
                A stop can sign with an address made for that one order. Its usual address then does not
                appear on Stellar for it. The shipper, the companies next to it, readers of the full link
                and Steed’s server can see whose it is.
              </p>
            )}
            <p>
              <strong>What Steed’s server knows:</strong> which companies are in an order and at which
              place, how many trips it has, when things happen, how long the locked texts are, and that a
              stop filed a report. From that it can guess that a box was refused.
            </p>
            <p>
              <strong>What the people in an order see:</strong> the shipper sees everything. A carrier
              sees the goods, its own trip and the two stops of it. A stop sees the goods, the companies
              next to it and its own trips with their prices. Each of them has an invitation link, and it
              opens that company’s part again on any device.
            </p>
            {ON.result ? (
              <p>
                <strong>Two links to share:</strong> the full link opens everything, and the reader’s own
                browser checks the trips on Stellar. The result link shows the shipper’s name, the goods,
                where they went, and whether every trip was proven sealed and cold. Its reader has to
                trust the shipper and Steed.
              </p>
            ) : (
              <p>
                <strong>The link to share:</strong> the full link opens everything, and the reader’s own
                browser checks the trips on Stellar.
              </p>
            )}
            <p>
              <strong>If you lose your keys:</strong> Steed cannot open an order for you. The full link
              can.
            </p>
            <p>
              Steed’s own pages lock your text. If somebody changed those pages, they could read what you
              read.
            </p>
          </section>
          <section id="samples">
            <h2>Four finished samples</h2>
            <p>
              On 29 December 2026 our script completed four single trips on Stellar Testnet. On each one
              it sent both lies before it ended the trip, and the contract refused all eight with error
              307. One script held every key and made up the boxes, readings and companies. No browser
              and no real seal took part.
            </p>
            <dl className="guide-defs">
              {samples.map(([put, state, money, receipt, changed, swapped]) => (
                <div key={receipt}>
                  <dt>{put}</dt>
                  <dd>
                    {archiveOnly ? (
                      state
                    ) : (
                      <Link className="inline-link" href={receipt}>
                        {state}
                      </Link>
                    )}
                    . {money}. Refused: <Transaction hash={changed} label="the changed answer" /> and{" "}
                    <Transaction hash={swapped} label="the swapped readings" />.
                  </dd>
                </div>
              ))}
            </dl>
            <p>
              The waybill contract answers without Steed. With Stellar CLI, this command reads the sample
              with the opened box and sends nothing. State 3 is proven sealed and cold, 4 is proven
              opened or out of range, and 5 is refunded.
            </p>
            <Snippet label="Stellar CLI · read one waybill">{readWaybill}</Snippet>
            <p>
              Stellar’s public node keeps transactions for about seven days. After that a receipt can no
              longer show the refused claims. It still checks the proof, where one was filed, until about
              28 January 2027.
            </p>
            <h3>One finished shipment</h3>
            <p>
              {archiveOnly ? (
                "Our own sample shipment"
              ) : (
                <Link className="inline-link" href={sampleShipment}>
                  Our own sample shipment
                </Link>
              )}{" "}
              has three trips and was finished on Testnet on 29 December 2026. It is not a customer’s:
              one script of ours held every company’s key, and the goods, seals and loggers are made up.
              In the record the box was opened on trip 2. That carrier’s two false claims were refused
              with error 307. The carriers have 205 XLM and the shipper has 30 back.
            </p>
            <ul>
              <li>
                Two rows on its page say <strong>Cannot check now</strong>: the order, and the stops’
                reports. Steed’s server has no copy of this sample.
              </li>
              <li>
                From about 5 January 2027 the row <strong>Is anything hidden?</strong> can no longer be
                checked. Stellar’s public node keeps events for seven days.
              </li>
              <li>The link works until about 28 January 2027, unless Testnet is reset sooner.</li>
            </ul>
            <p>
              A receipt’s proof travels in its link. In the browser that played the trip, the link
              carries the proof and the trip’s transactions, refused ones too. A full link has no room
              for proofs, so a receipt opened from someone else’s full link can say{" "}
              <strong>Cannot check now</strong> on that row. Our own sample is the exception: the
              receipts on its page carry their proofs.
            </p>
            <p>
              The contract also holds waybills from our own test runs. None of them is a real shipment.
              When we counted on 29 December 2026 at 17:18 UTC, 15 unfinished ones still held test money,
              1,010 XLM together. Later test runs change these numbers.
            </p>
          </section>
          <section id="proof-limits">
            <h2>What a proof covers</h2>
            <p>
              A seal is worth little if somebody can lie about it. The seal sensor notices the box
              opening. The logger signs its record of seal and temperature, so nobody without its key can
              change it. The zero-knowledge proof makes the paid answer follow from that record, under a
              public rule. The readings stay with the carrier.
            </p>
            <p>
              For a seal alone, a signed “yes” would do. The private temperatures, and the moment the
              seal broke, give the proof real work.
            </p>
            <h3>What nobody can check here</h3>
            <ul>
              <li>
                A proof covers the record, not the box. Keep the logger cold while the box warms, fool
                the seal’s sensor, or cut into the box without opening the seal, and the proof still
                passes.
              </li>
              <li>
                Goods can be swapped before the box is sealed, or while it sits at a stop. The box is
                opened at every stop, to count the goods. No seal and no record covers it there.
              </li>
              <li>
                A broken seal does not say who opened the box, why, or what was taken. A customs check
                costs the carrier the bonus. Nothing here stops a person opening a box.
              </li>
              <li>
                Whoever holds a logger’s key can sign “sealed” for an opened box. In the demo the shipper
                and that trip’s carrier both know that key. The carrier gets it after the lock.
              </li>
              <li>The trips, the seal and the logger are simulated.</li>
              <li>
                A shipment can be locked only from the browser that wrote its order. If you clear that
                browser, you have to write the order again, or open its full link to read it.
              </li>
              <li>
                Both companies sign a pickup. The demo does that in one browser, with keys that browser
                made. Two companies on two devices sign one half each: one signs and sends the other a
                link.
              </li>
              <li>
                A company signs in with a passkey or with a Varial wallet that has a Testnet account. We
                ran whole trips on Testnet with passkeys, and with a test stand-in for the wallet. We
                have not run one with the real Varial extension.
              </li>
              <li>
                A company with a passkey is an OpenZeppelin smart account. It starts with that one
                passkey. You can add a second one on another device. If you lose every passkey, nobody
                can open the company again, not even Steed.
              </li>
              <li>Your passkey works only at usesteed.vercel.app.</li>
              <li>
                If a browser loses its own notes of a lock, but not the order, and Steed’s server also
                forgets the lock, a second lock for the same trip is possible.
              </li>
            </ul>
            <p>
              Every trip has the 2 to 8 °C rule, and we claim no support for other goods. Addresses,
              amounts and times are public, so an outsider can see which trips belong together. The money
              is worthless Testnet XLM, the contract is unaudited, and the proving key came from a test
              setup with one contributor.
            </p>
          </section>
          <section id="fresh-delivery">
            <h2>Earlier demos: run a fresh delivery</h2>
            <p>
              The rest of this guide is about Steed’s earlier demos, a drone delivery and a payment
              agent. They run on their own contract. <Link href="/app">Open the earlier demos</Link>.
            </p>
            <p>
              Create a new agreement, record a simulated handoff and earn 100 Testnet XLM with a fresh
              proof. The command signs real Testnet transactions on your computer.
              {archiveOnly && " This site stays read-only."}
            </p>
            <p>
              Start with Git and Bun 1.5.0 on macOS or Linux. Use the{" "}
              <a href="https://github.com/dadadave80/steed">full repository</a> and an ordinary writable
              home directory. No wallet, API token or Rust build is needed.
            </p>
            <Snippet label="One-time setup">
              {
                "git clone https://github.com/dadadave80/steed.git\ncd steed\nbun install --frozen-lockfile"
              }
            </Snippet>
            <Snippet label="Create a new Testnet delivery">
              {"bun run judge:fresh --confirm-testnet-writes"}
            </Snippet>
            <p>
              The first run uses Friendbot for disposable accounts, checks the published Wasm and deploys
              separate contract instances. The output includes a new transaction link, the ledger number
              and a checked receipt. A clean checkout took 51 seconds to install dependencies and another
              74 seconds to settle on 24 December 2026. Timing depends on Friendbot, Stellar RPC and
              access to the published code.
            </p>
            <p>
              Run the same command to resume or recheck. Add <code>--name second</code> to create a
              separate delivery. Only share the files in the printed <code>public/</code> directory. Its
              parent contains private keys. Use the{" "}
              <Link href="/verify#fresh">fresh receipt verifier</Link> with <code>receipt.json</code>,{" "}
              <code>deployment.json</code> and the digest from your terminal. If someone else ran the
              command, get the digest through a separate trusted channel.
            </p>
            <h3>Check the examples without spending</h3>
            <Snippet label="Offline receipt and tamper checks">{"bun run judge"}</Snippet>
            <Snippet label="Read the public Testnet ledger">{"bun run judge --network"}</Snippet>
            <p>
              The first check verifies six claim proofs, ten fee calculations and altered copies. The
              second also inspects 29 transactions and runs unsigned simulations. Once Testnet’s public
              history drops a transaction, it checks the contract’s own record and lists the hashes it
              could not check. Neither submits a transaction. See the{" "}
              <a href="https://github.com/dadadave80/steed/actions/workflows/checks.yml">
                build and test results
              </a>
              .
            </p>
          </section>
          <section id="lab">
            <h2>Try a proof in the browser</h2>
            <p>
              No account or installation is needed. Each experiment uses a new synthetic witness. It runs
              locally and does not move funds.
            </p>
            <ol>
              <li>
                In the <Link href="/lab">flight lab</Link>, set the distance to 50 m, generate the proof
                and check it. At 51 m the handoff still qualifies for 75 XLM, but the 25 XLM bonus drops
                out. Only the 16 scheduled points count.
              </li>
              <li>
                In the <Link href="/lab?case=payments">payment lab</Link>, compare three recorded
                transfers with four. A repeated invoice row cannot raise the fee.
              </li>
              <li>
                Try changing the public result while keeping the proof. The verifier rejects the
                mismatch. To see how a real receipt is checked, try{" "}
                <Link href="/verify#fee-check">changing the saved payout</Link>.
              </li>
            </ol>
            <p>
              These are new calculations against synthetic data. A confirmed{" "}
              <Link href="/examples">Testnet receipt</Link> requires a separate signed transaction and
              ledger check.
            </p>
          </section>
          <section id="examples">
            <h2>Testnet examples</h2>
            <p>
              Open a saved run. The page checks its proof and settlement, and{" "}
              <strong>Verify again</strong> repeats the check. Compare revisions to see where the money
              went. These public examples require no account and use valueless Testnet XLM.
            </p>
            <div className="guide-samples">
              {examples.map(([name, title, amount, detail]) => {
                const sample = example(name)!;
                return (
                  <Link href={"/examples/" + name} key={name}>
                    <div>
                      <strong>{title}</strong>
                      <small>{detail}</small>
                    </div>
                    <div>
                      <strong>{amount}</strong>
                      <small>Ledger {sample.head.confirmed!.ledger.toLocaleString("en-US")}</small>
                    </div>
                    <ArrowUpRight aria-hidden="true" size={22} />
                  </Link>
                );
              })}
            </div>
            <p className="fine">
              Start with the <Link href="/examples/delivery?revision=1">held bonus</Link> or the{" "}
              <Link href="/examples/payments?revision=1">missing stipend</Link> to inspect the original
              claim. Compare the first claims for{" "}
              <Link href="/examples/partial-refund?revision=1">three stipends</Link> and the{" "}
              <Link href="/examples/unfiled-correction?revision=1">unfiled correction</Link>. Historic
              transactions leave Testnet’s public history after about seven days. A receipt is then
              checked against the contract’s own record, which also expires unless someone extends it.
              You can always verify the proofs offline.
            </p>
          </section>
          <section id="local">
            <h2>Run locally</h2>
            {archiveOnly && (
              <p>
                To run this read-only site,{" "}
                <a href="/licenses/steed-source.tar.gz" download>
                  download the archive source
                </a>{" "}
                and follow its README. It includes the saved examples and browser verifier. The full
                rehearsal, CLI, SDK and observer commands below require the complete Steed repository.
              </p>
            )}
            <h3>Full project checkout</h3>
            <p>
              Use Bun 1.5.0, Rust 1.100.0 with the <code>wasm32v1-none</code> target and Stellar CLI
              30.1.0. Run these commands from the checkout root. The workspace pins Stellar JS SDK 17.5.0
              for both payment rails.
            </p>
            <Snippet label="Local rehearsal">
              {"bun install --frozen-lockfile\nbun run doctor --full\nbun run demo"}
            </Snippet>
            <p>
              Open <code>http://localhost:4310</code>. The first build downloads dependencies and
              compiles the contracts. The rehearsal runs the same Wasm on a local Soroban host with
              simulated authorization, SQLite and a local worker. No account, faucet or model key is
              needed.
            </p>
            <h3>Try both policies</h3>
            <ol>
              <li>
                {archiveOnly ? <strong>Missions</strong> : <Link href="/missions">Missions</Link>} ·
                Choose <strong>Off route at 11</strong>, review the terms and dispatch the flight.
                Inspect sample 11 and prove the result. For an interactive run, choose{" "}
                <strong>Stay inside</strong> and introduce a deviation within the first 12 seconds of the
                18-second flight.
              </li>
              <li>
                {archiveOnly ? <strong>Payments</strong> : <Link href="/payments">Payments</Link>} ·
                Select x402 or MPP under <strong>Report via</strong> before funding. Both report previews
                are free locally. Run the agent, select row 04 and prove three distinct transfers.
                Approve the missing payment and file a second proof. Confirm the new fee is 1 XLM.
              </li>
            </ol>
            <p className="fine">
              Guest sessions last one hour. Keep the original tab and checkout when restarting the demo.
              Save receipt JSON before signing out. The project README covers fresh Testnet transactions
              on both payment rails.
            </p>
          </section>
          <section id="agreement">
            <h2>How settlement works</h2>
            <p>
              A sponsor funds an agreement that fixes the operator, reserve, evidence source, policy,
              verifier and deadlines. The operator cannot replace the policy after funding.
            </p>
            <dl className="guide-defs">
              <div>
                <dt>Mandate</dt>
                <dd>
                  Defines what the worker can do. The payment agent can send four specific 10 XLM
                  stipends and buy one report. A model can propose an action. The execution rules decide
                  whether it is allowed.
                </dd>
              </div>
              <div>
                <dt>Evidence</dt>
                <dd>
                  The simulator and dock sign one flight commitment. Delivery earns 75 XLM. The remaining
                  25 requires every one of 16 samples to fall within 50 m of its target. At sample 11 the
                  off-route flight is 75 m away. The proof reports whether every sample passed. It does
                  not identify a particular point or cover the path between samples.
                </dd>
              </div>
              <div>
                <dt>Proof</dt>
                <dd>
                  A browser worker produces a Groth16 proof from the private inputs. The Soroban verifier
                  checks the public statement against the funded agreement and its current revision.
                </dd>
              </div>
              <div>
                <dt>Receipt</dt>
                <dd>
                  The contract rejects a stale revision and pays only the increase in earned fees. Each
                  receipt links to the previous one so anyone can check the amounts.
                </dd>
              </div>
              <div>
                <dt>Correction</dt>
                <dd>
                  The provider can complete an unpaid stipend before the work deadline. A sealed flight
                  cannot be rewritten. Replaying it only changes the view.
                </dd>
              </div>
              <div>
                <dt>Expiry</dt>
                <dd>
                  A flight allows {FLIGHT_WINDOWS.work} seconds to work and {FLIGHT_WINDOWS.filing} more
                  to file. A payment run allows {TERMS.workSeconds / 60} minutes and{" "}
                  {TERMS.filingSeconds / 60} more. Saved examples can use other deadlines, shown on each
                  receipt. At or after the agreement’s claim deadline in ledger time, anyone can submit{" "}
                  <code>close(id)</code> directly to the contract. The sponsor gets the unspent principal
                  and unearned fee. Closing requires a transaction. Completed transfers stay paid.
                </dd>
              </div>
            </dl>
            <h3>What can change after funding?</h3>
            <p>
              A sponsor can adopt a new rule for future agreements. In a separate Testnet run, Steed
              raised the minimum filing window for payments from 10 to 60 seconds. Two separately
              configured keys proposed and activated the change, 80 seconds apart. The existing payment
              agreement kept its original deadlines, verifier and fee terms.
            </p>
            <ol>
              <li>
                <Transaction
                  hash="8e5830d6cb59f23e901d6706029f1b486b8028a86aa415fb895b2a06f5ad4843"
                  label="First claim"
                />{" "}
                paid 3 XLM for three transfers.
              </li>
              <li>
                <Transaction
                  hash="54704a7ea56d8be452a7ea4e681fdd0ee0008fcd6d266554079b6e5b76855a24"
                  label="Policy change"
                />{" "}
                updated the code that checks new sponsorship requests.
              </li>
              <li>
                <Transaction
                  hash="3ba22d14e0b20b2d13f21fdfc8640c2215f99802c0724e32e7cc92f7d0b12d79"
                  label="Second claim"
                />{" "}
                earned the remaining 1 XLM after the fourth transfer.
              </li>
            </ol>
            <p className="fine">
              The optional gateway controls admission for future sponsored jobs. The settlement contract
              holds the funds. Neither settlement nor the proof verifiers has an upgrade function. Other
              sponsors can still fund the contract directly.
            </p>
            <Snippet label="Check nine Testnet transactions from the full checkout">
              {"bun --no-env-file --no-install examples/policy-change/index.ts --network"}
            </Snippet>
          </section>
          <section id="payments">
            <h2>Payment evidence</h2>
            <p>
              The mandate separates 40 XLM of principal from a 4 XLM service fee. A supplier bills four
              rows against three payments. Rows 03 and 04 both reference transfer 03. A duplicate entry
              never sends money twice.
            </p>
            <h3>Contract record</h3>
            <p>
              In the app, <code>pay_once</code> moves each stipend and records a commitment in one
              transaction. The proof counts distinct matches between the confirmed records and the four
              tickets in the agreement. Invoice rows illustrate the billing error and never enter the
              proof. A separate reconciliation report costs up to 0.01 XLM on Testnet through x402 or
              MPP. A repair reuses the original purchase. A charge alone earns no fee.
            </p>
            <h3>Who can send the 40 XLM?</h3>
            <p>
              The sponsor funds four fixed 10 XLM tickets. The designated worker authorizes each{" "}
              <code>pay_once</code> call. The contract checks the ticket index, the committed recipient
              and salt, the work deadline and revocation. A spent ticket cannot be reused or redirected.
              This authorization moves principal before a fee claim. The planner cannot choose a new
              recipient or change the amount. A ticket prevents a second payment for that ticket. It
              cannot tell whether two different tickets belong to the same person.
            </p>
            <p>
              At close, three transfers with three fees earned leave{" "}
              <Link href="/examples/partial-refund">11 XLM to return</Link>. Four transfers with only
              three fees claimed leave <Link href="/examples/unfiled-correction">1 XLM to return</Link>.
            </p>
            <h3>Observer record</h3>
            <p>
              The SDK example uses ordinary Stellar payments. An observer checks and signs a cumulative
              record. Here the provider controls the principal and only the 4 XLM fee is escrowed. The
              source is fixed when the agreement is funded.
            </p>
            <details>
              <summary>Full checkout · run the observer example on Testnet</summary>
              <p>
                These commands make public transactions. Provision a separate disposable release first,
                as described in <code>examples/observer-run/README.md</code>. Set{" "}
                <code>STEED_TESTNET_DIR</code> to its private directory and verify{" "}
                <code>STEED_TESTNET_PIN</code> separately. Use the same case name when retrying.
              </p>
              <Snippet label="Observer example">{observe}</Snippet>
              <p>
                The signed record depends on the observer reporting the ledger faithfully. Inspect the{" "}
                <Transaction
                  hash="4767015e0d71c90ba8cf2a664551fda03d3457aa6f96aea54d75ab5af1f115c9"
                  label="initial claim"
                />{" "}
                and{" "}
                <Transaction
                  hash="7715bb06739edbba1f475b0ca7d6964381405cefdcd12fa360852785e3e7dc24"
                  label="correction"
                />{" "}
                from a completed run.
              </p>
            </details>
          </section>
          <section id="budgets">
            <h2>Delegate a fixed budget</h2>
            <p>
              One owner can authorize a dispatcher to launch up to four exact jobs. In the{" "}
              <Link href="/budgets">saved budget</Link>, a dispatcher used 44 XLM of a 100 XLM allowance.
              Closing that job returned 33 XLM to the budget. The dispatcher still had only 56 XLM of
              authority, so a 100 XLM flight was out of reach.
            </p>
            <dl className="guide-defs">
              <div>
                <dt>Owner</dt>
                <dd>
                  Deposit Testnet XLM by transferring the asset to the budget. Call <code>grant</code> to
                  bind the dispatcher, jobs, gross cap and deadline. Use <code>cancel</code> to prevent
                  new launches, <code>stop</code> to halt spending on a specific job and{" "}
                  <code>withdraw</code> to return available funds to the owner when the grant ends.
                </dd>
              </div>
              <div>
                <dt>Dispatcher</dt>
                <dd>
                  Read <code>config</code>, <code>status</code> and <code>plan</code>. Use{" "}
                  <code>launch</code> with the current grant generation and an unused slot. The budget
                  supplies the approved terms to settlement. A new generation invalidates older reviews.
                </dd>
              </div>
              <div>
                <dt>Worker</dt>
                <dd>
                  For a stipend job, open the private plan and compare it with the on-chain commitments.
                  Sign each <code>pay_once</code> payment separately. The proof covers the confirmed
                  sequence. Each accepted claim pays only the increase.
                </dd>
              </div>
              <div>
                <dt>Anyone</dt>
                <dd>
                  After filing closes, use <Link href="/recover">refund recovery</Link> or call{" "}
                  <code>close</code> on the settlement contract. A budget-funded job returns funds to its
                  budget. Only its owner can withdraw.
                </dd>
              </div>
            </dl>
            <Snippet label="Check the ten budget transactions">
              {"bun --no-env-file --no-install examples/dispatch-budget/index.ts --check"}
            </Snippet>
            <p>
              {archiveOnly ? (
                "The read-only site can inspect the saved budget. A writable Testnet build adds wallet controls at /budgets/manage."
              ) : (
                <>
                  On a Testnet build, <Link href="/budgets/manage">manage a budget</Link> with a funded
                  Varial wallet.
                </>
              )}{" "}
              These actions use the wallet’s own test funds. Review the contract, operation, signer,
              maximum fee and expiry before every signature.
            </p>
            <details>
              <summary>Prepare a transaction with the SDK</summary>
              <p>
                Start with a verified Testnet <code>deployment</code> and an owner’s public{" "}
                <code>G</code> address. This example prepares an unsigned deposit to an existing budget.
              </p>
              <Snippet label="TypeScript · review 44 XLM in stroops">{`import { dispatchAddress, dispatchBudget } from "@steed/sdk/dispatch";
const pin = dispatchAddress(deployment, owner);
const client = dispatchBudget(deployment, pin);
const before = await client.read();
const request = await client.prepare(owner, {
  method: "topUp", amount: "440000000"
});
console.log(before.balance, request.summary, request.hash);`}</Snippet>
              <p>
                Request a signature on the reviewed transaction only. Call <code>checkSigned</code> to
                match the signed envelope, then <code>submit</code>. If the result is unknown, check the
                original hash with <code>transactionState</code> before another attempt. See the{" "}
                <a href="https://github.com/dadadave80/steed/tree/main/examples/dispatch-budget">
                  complete dispatch example
                </a>
                .
              </p>
            </details>
          </section>
          <section id="verification">
            <h2>Verify a receipt</h2>
            <p>
              Download the JSON archive and release manifest from the public receipt. Get the expected
              SHA-256 digest for that deployment through a separate trusted channel. The digest on this
              site identifies the file it offers. It cannot independently establish trust.
            </p>
            <p>
              From the root of the full checkout, set the two file paths and the expected lowercase
              digest. The command checks the manifest first, then verifies the receipt offline only if it
              matches.
            </p>
            <Snippet label="Full checkout · verify your download">{verifyDownload}</Snippet>
            <p>
              Steed hashes UTF-8 JSON in schema order with no extra spaces or final newline. The browser
              exports the manifest in that form. The command also accepts a reformatted manifest. To
              check your receipt against Stellar Testnet, append{" "}
              <code>--rpc https://soroban-testnet.stellar.org</code> to the final command.
            </p>
            <h3>Try the saved payment</h3>
            <p>
              These commands use the <a href="#release">saved example deployment</a>. A fresh guest run
              may use a different deployment.
            </p>
            <Snippet label="Full checkout · verify the saved payment">{verify}</Snippet>
            <Snippet label="Read Stellar Testnet">
              {verify + " --rpc https://soroban-testnet.stellar.org"}
            </Snippet>
            <p>
              The SDK checks the deployed contracts, transaction, event, balance changes and current
              revision. Each revision is checked separately. A valid historical receipt may have been
              superseded.
            </p>
            <p>
              For a visual check, <Link href="/verify">open a JSON archive</Link> or paste its contents.
              For a separate deployment,{" "}
              <Link href="/verify#fresh">load your manifest and expected digest</Link> first. Check that
              the trusted release matches the one that issued the receipt. A local rehearsal and a saved
              Testnet example use different deployments. For a saved example, select{" "}
              <strong>Saved Testnet examples</strong> when the importer offers a choice. Switching
              releases clears previous checks. You can also verify an example on its own page.
            </p>
            <p>
              A saved proof does not establish finality. If the transaction has left Testnet’s public
              history, the SDK compares the receipt with the contract’s stored record and reports{" "}
              <code>recorded</code>. That record cannot show the transaction hash or which proof was
              submitted. If the RPC or the record is unavailable, ledger status stays unconfirmed. If the
              release or amounts conflict, stop and obtain an independent copy.
            </p>
          </section>
          <section id="sdk">
            <h2>Use the SDK</h2>
            <p>
              Set <code>origin</code> to a running service’s web origin without a trailing slash,{" "}
              <code>publicId</code> to the ID from a receipt that service issued at <code>/r/…</code> and{" "}
              <code>pin</code> to its parsed deployment manifest. For saved gallery examples, use the
              file check above. This public reader needs no session.
            </p>
            <Snippet label="TypeScript · public reader">{check}</Snippet>
            <p>
              A rehearsal reports a local ledger. A Testnet pin enables read-only RPC checks. Both paths
              report claim proofs as unavailable until you supply a <code>proof</code> callback. The CLI
              in <code>examples/verify-receipt</code> includes that verifier. A <code>recorded</code>{" "}
              ledger says nothing about the proof in the file, so supply the callback.
            </p>
            <h3>Integrate an executor</h3>
            <p>
              Use <code>agreementActions(pin, plan)</code> and read the job at the latest ledger time.
              Build unsigned invocations with <code>toInvocation</code>. Reconcile the original
              transaction hash after a timeout before attempting another payment.
            </p>
            <p>
              The inspection example in <code>packages/sdk/examples/inspection-policy.ts</code> exercises
              a third policy locally. A new on-chain policy requires a registered verifier and a new
              agreement.
            </p>
            <Snippet label="Run the integration tests">
              {"bun test packages/sdk examples/verify-receipt examples/observer-run"}
            </Snippet>
          </section>
          <section id="release">
            <h2>Release and limits</h2>
            <p>
              The saved examples use a test-only setup. The map simulates a flight over real terrain. A
              signature authenticates the simulator’s report. It cannot establish that a real aircraft
              flew.
            </p>
            <p>
              Downloaded receipt JSON omits raw coordinates, the roster and invoice rows. The public
              examples illustrate the route and billing error with synthetic data. Stellar exposes
              addresses, amounts, times and signatures. Contract calls reveal the paid ticket’s index,
              recipient and salt. The observer example puts a ticket digest in the payment memo. Payments
              can be linked to tickets on the public ledger. Use synthetic data only.
            </p>
            <h3>Why use a proof?</h3>
            <p>
              A dispatcher may need to keep the route samples off the public ledger. A sponsor may need
              to withhold the full roster and invoice mapping. If these inputs can be public, a signed
              report and a direct policy check may be simpler.
            </p>
            <dl className="guide-defs">
              <div>
                <dt>Signed report</dt>
                <dd>
                  A direct check needs the inputs and pays to check them on-chain. A signed verdict alone
                  is cheaper to transmit but asks the sponsor to trust the signer’s calculation. This is
                  a design alternative.
                </dd>
              </div>
              <div>
                <dt>Steed proof</dt>
                <dd>
                  The operator does the calculation privately. Proving adds time and a test-only setup.
                  The contract pays for proof verification. The proof binds the calculation to the
                  committed record, while the signer remains responsible for its accuracy.
                </dd>
              </div>
            </dl>
            <h3>Saved Testnet deployment</h3>
            <p>
              This manifest belongs to the gallery examples. For a new receipt, match the deployment
              shown on that receipt.
            </p>
            <dl className="guide-defs releases">
              {[
                ["Manifest SHA-256", sampleDigest],
                ["Core", samplePin.core],
                ["Core Wasm SHA-256", samplePin.coreHash],
                ["Verifier Wasm SHA-256", samplePin.verifierHash],
                ["Mission verifier", samplePin.mission.verifier],
                ["Payment verifier", samplePin.payments.verifier],
              ].map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>
                    <CopyValue label={label!} value={value!} full />
                  </dd>
                </div>
              ))}
            </dl>
            <div className="guide-links">
              <DownloadPin pin={samplePin} example />
              <a className="inline-link" href="/proofs/manifest.json">
                Proof manifest <ArrowUpRight size={16} />
              </a>
            </div>
            <p className="fine">
              A Testnet reset requires fresh contracts and a new pin. Never include the private
              provisioning journal or signing credentials in a browser build.
            </p>
          </section>
          <div className="guide-links fine">
            {archiveOnly && (
              <a className="inline-link" href="/licenses/steed-source.tar.gz" download>
                Download archive source <ArrowUpRight size={16} />
              </a>
            )}
            <a className="inline-link" href="/licenses/LICENSE">
              License terms <ArrowUpRight size={16} />
            </a>
            <a className="inline-link" href="/licenses/THIRD_PARTY_NOTICES.md">
              Third-party notices <ArrowUpRight size={16} />
            </a>
          </div>
          <div className="paper-foot">
            <Link href="/app" className="btn ink">
              Execution desk <ArrowRight />
            </Link>
            <Link href="/verify" className="inline-link">
              Open verifier <ArrowUpRight size={16} />
            </Link>
          </div>
        </div>
      </div>
    </article>
  );
}
