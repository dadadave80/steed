import { ArrowRight, ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { DownloadPin, Snippet } from "../../components/guide-tools";
import { CopyValue, Transaction } from "../../components/parts";
import { archiveOnly } from "../../lib/mode";
import { example, sampleDigest, samplePin } from "../../lib/samples";
import "../../components/paper.css";
import "./guide.css";

export const metadata = { title: "Developer guide" };
const chapters = [
  ["examples", "Testnet examples"],
  ["local", "Run locally"],
  ["agreement", "How settlement works"],
  ["payments", "Payment evidence"],
  ["verification", "Verify a receipt"],
  ["sdk", "Use the SDK"],
  ["release", "Release and limits"],
] as const;
const examples = [
  ["delivery", "Off-route delivery", "75 XLM paid", "25 XLM returned after the deadline"],
  ["clean", "In-corridor delivery", "100 XLM paid", "All 16 samples passed"],
  ["payments", "Corrected disbursement", "3 + 1 XLM paid", "One new transfer earned the last fee"],
] as const;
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
        <span className="rev">Protocol v1 · Stellar Testnet</span>
      </div>
      <header>
        <h1>From agreement to receipt</h1>
        <p>
          One contract pays for two kinds of work. A completed delivery earns a fee even when a drone
          leaves its route. Two invoice rows for the same payment earn just one fee.
        </p>
      </header>
      <div className="guide-columns">
        <nav aria-label="Guide sections">
          <p>On this page</p>
          {chapters.map(([id, title], i) => (
            <a key={id} href={"#" + id}>
              <span>0{i + 1}</span>
              {title}
            </a>
          ))}
          <Link className="inline-link" href="/verify">
            Open verifier <ArrowUpRight size={16} />
          </Link>
        </nav>
        <div className="chapters">
          <section id="examples">
            <h2>Testnet examples</h2>
            <p>
              Open a saved run and choose <strong>Verify independently</strong>. Compare revisions to see
              where the money went. These public examples require no account and use valueless Testnet
              XLM.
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
              claim. Historic Testnet data can expire. You can still verify the proofs offline.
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
                  The provider can complete an unpaid stipend within the ten-minute work window. A sealed
                  flight cannot be rewritten. Replaying it only changes the view.
                </dd>
              </div>
              <div>
                <dt>Expiry</dt>
                <dd>
                  After work ends, five more minutes remain to file timely evidence. Once filing closes,
                  the remaining reserve returns to the sponsor through a close transaction. Completed
                  transfers stay paid.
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
              The optional gateway controls a sponsor’s funding decisions. The settlement contract holds
              the funds. Neither settlement nor the proof verifiers has an upgrade function. Other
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
              Check that the trusted release matches the one that issued the receipt. A local rehearsal
              and a saved Testnet example use different deployments. For a saved example, select{" "}
              <strong>Saved Testnet examples</strong> when the importer offers a choice. Switching
              releases clears previous checks. You can also verify an example on its own page.
            </p>
            <p>
              A saved proof does not establish finality. If the RPC is unavailable or its history has
              expired, ledger status stays unconfirmed. If the release or amounts conflict, stop and
              obtain an independent copy.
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
              in <code>examples/verify-receipt</code> includes that verifier.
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
            <h3>Saved Testnet deployment</h3>
            <p>
              This manifest belongs to the gallery examples. For a new receipt, match the deployment
              shown on that receipt.
            </p>
            <dl className="guide-defs releases">
              {[
                ["Manifest SHA-256", sampleDigest],
                ["Core", samplePin.core],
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
