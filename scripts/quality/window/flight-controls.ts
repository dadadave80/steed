// SPDX-License-Identifier: GPL-3.0-only
import { type Action, scValue, toInvocation } from "@steed/chain";
import type { Ledger, SavedState } from "@steed/engine";
import { missionEvidenceRoot, validBundle } from "@steed/prover";
import { verifyProof } from "@steed/prover/engine";
import { proofBundle, statement, TESTNET } from "@steed/schema";
import { Account, BASE_FEE, Contract, rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import saved from "../../../apps/web/lib/samples/clean.json";
import { witness } from "../../../packages/engine/src/jobs";
import { check } from "./case";

type Reader = Pick<rpc.Server, "getAccount" | "simulateTransaction">;

/** The app never receives these test-only controls. The reader cannot broadcast calls. */
export function simulationCode(result: rpc.Api.SimulateTransactionResponse) {
  if (
    !Number.isSafeInteger(result.latestLedger) ||
    result.latestLedger < 1 ||
    "restorePreamble" in result
  )
    return null;
  if (rpc.Api.isSimulationSuccess(result) && result.result) return "allowed";
  if (!rpc.Api.isSimulationError(result) || "result" in result || typeof result.error !== "string")
    return null;
  const header = result.error.split(/\r?\n/, 1)[0]?.replace(/^HostError: /, "");
  const contract = header?.match(/^Error\(Contract, #(\d+)\)$/);
  if (contract) return Number(contract[1]);
  if (header === "Error(Crypto, InvalidInput)") return "signature";
  return null;
}

export async function checkFlightControl(
  server: Reader,
  ledger: Ledger,
  s: SavedState,
  kind: "handoff" | "wrong-dock" | "revoked" | "rewrite" | "incomplete" | "other-flight" | "close-again",
  revokedAt?: number,
) {
  const { deployment: pin, authorities } = ledger;
  const { agreement: a, mission: m } = s;
  check(
    m && m.deviation && a.network === "testnet" && a.core === pin.core && a.epoch === pin.epoch,
    "Expected the synthetic Testnet flight",
  );
  const source = await server.getAccount(pin.worker);
  check(source.accountId() === pin.worker, "Unexpected simulation account");
  let call: Action;
  let expected: ReturnType<typeof simulationCode>;
  if (kind === "close-again") {
    call = { method: "close", id: a.id };
    expected = 14;
  } else if (kind === "other-flight" || kind === "incomplete") {
    const proof: unknown = saved.receipt.proof;
    check(
      saved.receipt.agreement.id !== a.id &&
        validBundle(proof) &&
        proof.policy === "mission" &&
        (await verifyProof(proof, ledger.keys.mission)),
      "Check the separate clean flight proof",
    );
    call = { method: "claim", id: a.id, prior: 0, bundle: proofBundle.parse(proof) };
    expected = kind === "incomplete" ? 6 : 7;
  } else {
    const at = kind === "revoked" ? revokedAt : m.endsAt;
    check(
      at !== undefined && at < a.workEnd && at >= m.endsAt,
      "Synthetic control outside the work window",
    );
    const route = witness(ledger, a.id, kind !== "rewrite");
    const root = missionEvidenceRoot(route.samples, route.evidenceSalt);
    const note = { root, observedAt: at, count: 1 };
    const sensor = Buffer.from(
      authorities.sensor.sign(Buffer.from(statement("flight", a, note), "hex")),
    ).toString("hex");
    const signer = kind === "wrong-dock" ? authorities.sensor : authorities.dock;
    const dock = Buffer.from(signer.sign(Buffer.from(statement("dock", a, note), "hex"))).toString(
      "hex",
    );
    call = { method: "seal", id: a.id, at, root, dock, sensor };
    expected =
      kind === "handoff" ? "allowed" : kind === "wrong-dock" ? "signature" : kind === "revoked" ? 5 : 3;
  }
  const invocation = toInvocation(call);
  const tx = new TransactionBuilder(new Account(pin.worker, source.sequenceNumber()), {
    fee: BASE_FEE,
    networkPassphrase: TESTNET,
  })
    .addOperation(new Contract(pin.core).call(call.method, ...invocation.args.map(scValue)))
    .setTimeout(60)
    .build();
  const result = await server.simulateTransaction(tx, undefined, "enforce");
  const code = simulationCode(result);
  const base = s.history.at(-1)?.confirmed;
  check(
    base && result.latestLedger >= base.ledger && code === expected,
    `Unsigned ${kind} control was inconclusive (${code ?? "unknown"}). Check ledger state.`,
  );
  return { kind, code, ledger: result.latestLedger };
}
