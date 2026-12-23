// Regenerate only after validating the pinned local release with proofs:build.
// All identities are ephemeral. Only public statements, test openings and signatures leave this file.

import { type JobSpec, jobId, paymentTicket, termsHash, vectorBytes } from "@steed/chain";
import {
  missionEvidenceRoot,
  missionPolicyRoot,
  type ProofRequest,
  paymentEvidenceRoot,
  paymentPolicyRoot,
} from "@steed/prover";
import { prove } from "@steed/prover/engine";
import { exampleMission } from "@steed/prover/fixtures";
import { type Binding, claimContext, type Source, sourceTag, statement, unsigned } from "@steed/schema";
import { hash, Keypair, Networks, StrKey } from "@stellar/stellar-sdk";

const now = 1800000000;
const core = StrKey.encodeContract(Buffer.alloc(32, 71));
const sensor = Keypair.random(),
  dock = Keypair.random(),
  observer = Keypair.random();
const publicKey = () => Keypair.random().publicKey();
const sponsor = publicKey();
const roles = { sponsor, owner: sponsor, worker: publicKey(), operator: publicKey() };
const hex = (byte: number) => Buffer.alloc(32, byte).toString("hex");
const field = (s: string) => Buffer.from(unsigned(s)).toString("hex");
const beneficiaries = [1, 2, 3, 4].map((i) => ({ to: publicKey(), salt: hex(i + 50) }));
const path = "circuits/artifacts/local/site/";
function sign(k: Keypair, s: string) {
  return Buffer.from(k.sign(Buffer.from(s, "hex"))).toString("hex");
}
async function build(name: string, source: Source, index: number) {
  const nonce = hex(index);
  const flight = source === "simulator";
  const id = jobId(core, sponsor, nonce);
  const tickets = flight ? [] : beneficiaries.map(({ to, salt }, i) => paymentTicket(id, i, to, salt));
  const mission = exampleMission(name === "deviation" ? 75 : 0);
  const policySalt = hex(123);
  const policyRoot = flight
    ? missionPolicyRoot(mission.reference, mission.policySalt)
    : paymentPolicyRoot(tickets, policySalt);
  const spec: JobSpec = {
    ...roles,
    source,
    nonce,
    tickets,
    policyRoot,
    workSeconds: 600,
    filingSeconds: 300,
  };
  const terms = termsHash(id, spec);
  const agreement: Binding = {
    source,
    id,
    termsHash: terms,
    policyRoot,
    workEnd: now + 600,
    claimEnd: now + 900,
  };
  const proofs = [];
  for (const count of flight ? [1] : [3, 4]) {
    const records = tickets.slice(0, count);
    const witness: ProofRequest["witness"] = flight
      ? mission
      : { policy: "payments", tickets, records, policySalt };
    const root = flight
      ? missionEvidenceRoot(mission.samples, mission.evidenceSalt)
      : paymentEvidenceRoot(records);
    const input = { root, count, observedAt: now };
    const attestation = statement(
      flight ? "dock" : source === "observer" ? "observer" : "book",
      agreement,
      input,
    );
    const context = claimContext(agreement, proofs.length, { ...input, attestation });
    const base = path + witness.policy;
    const vk = await Bun.file(base + ".vk.json").json();
    const bundle = await prove(
      { context, witness },
      { vk, wasm: await Bun.file(base + ".wasm").bytes(), zkey: await Bun.file(base + ".zkey").bytes() },
    );
    const vector = vectorBytes(vk, bundle).toString("hex");
    const signatures = flight
      ? { sensor: sign(sensor, statement("flight", agreement, input)), dock: sign(dock, attestation) }
      : source === "observer"
        ? { observer: sign(observer, attestation) }
        : {};
    proofs.push({ vector, context, attestation, root: field(root), ...signatures });
    console.info(name, bundle.publicSignals[0], "verified and serialized");
  }
  return { source: sourceTag[source], nonce, tickets, policy: field(policyRoot), id, terms, proofs };
}
const data = {
  now,
  core,
  ...roles,
  network: Buffer.from(hash(Buffer.from(Networks.TESTNET))).toString("hex"),
  sensor: Buffer.from(sensor.rawPublicKey()).toString("hex"),
  dock: Buffer.from(dock.rawPublicKey()).toString("hex"),
  observer: Buffer.from(observer.rawPublicKey()).toString("hex"),
  beneficiaries,
  deviation: await build("deviation", "simulator", 1),
  clean: await build("clean", "simulator", 2),
  book: await build("book", "contract", 3),
  observed: await build("observed", "observer", 4),
};
await Bun.write("contracts/settlement/fixtures/cases.json", JSON.stringify(data, null, 2) + "\n");
process.exit(0);
