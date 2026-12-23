import { deploymentFor, ownerSigner, verifyOwnerAuthorization } from "@steed/accounts/owner";
import {
  AccountError,
  assertAuthorizedCall,
  type Enrollment,
  hostInvocation,
  OWNER_RULE_NAME,
  type RelayPayload,
  requireAccount,
  TESTNET,
  type VerifiedOwner,
} from "@steed/accounts/protocol";
import {
  Account,
  BASE_FEE,
  FeeBumpTransaction,
  hash,
  Operation,
  rpc,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { createDefaultContext, LEDGERS_PER_HOUR, signerToScVal } from "smart-account-kit";
import { Client, type ContextRule } from "smart-account-kit-bindings";

export type Change =
  | { type: "create"; enrollment: Enrollment }
  | { type: "add"; owner: VerifiedOwner; enrollment: Enrollment }
  | { type: "remove"; owner: VerifiedOwner; ruleId: number };

export type Submitted = {
  contractId: string;
  type: Change["type"];
  payloadHash: string;
  hash: string;
};

export type Confirmation = { ledger: number; ruleId?: number };

export interface AccountLedger {
  currentLedger(): Promise<number>;
  verifyOwner(owner: VerifiedOwner): Promise<void>;
  confirm(request: Submitted): Promise<Confirmation>;
}

export function payloadHash({ func, auth }: RelayPayload) {
  const bytes = new TextEncoder().encode(JSON.stringify([func, ...auth]));
  return xdr.encodeBytes(hash(bytes), "hex");
}

function spec(contractId: string) {
  return new Client({
    contractId,
    networkPassphrase: TESTNET.networkPassphrase,
    rpcUrl: TESTNET.rpcUrl,
  }).spec;
}

export function expectedChange(change: Change) {
  if (change.type === "create") {
    const { address, func } = deploymentFor(change.enrollment);
    return { contractId: address, func };
  }
  const contractId = change.owner.address;
  if (change.type === "remove") {
    requireAccount(change.ruleId !== change.owner.ruleId, "LAST_OWNER");
    const method = "remove_context_rule";
    return {
      contractId,
      func: hostInvocation(
        contractId,
        method,
        spec(contractId).funcArgsToScVals(method, { context_rule_id: change.ruleId }),
      ),
    };
  }
  requireAccount(
    change.owner.credentialId !== change.enrollment.credentialId &&
      change.owner.publicKey !== change.enrollment.publicKey,
    "DUPLICATE",
  );
  const method = "add_context_rule";
  const args = spec(contractId).funcArgsToScVals(method, {
    context_type: createDefaultContext(),
    name: OWNER_RULE_NAME,
    valid_until: null,
    signers: [ownerSigner(change.enrollment)],
    policies: new Map(),
  });
  return { contractId, func: hostInvocation(contractId, method, args) };
}

/** Accept one exact authorization over a reconstructed operation. Never relay an envelope. */
export async function validateChange(
  change: Change,
  payload: RelayPayload,
  origin: string,
  ledger: AccountLedger,
) {
  const { contractId, func } = expectedChange(change);
  const sequence = await ledger.currentLedger();
  if (change.type === "create") {
    assertAuthorizedCall(func, TESTNET.deployer, payload, sequence, LEDGERS_PER_HOUR);
  } else {
    const entry = assertAuthorizedCall(func, contractId, payload, sequence);
    await verifyOwnerAuthorization(entry, change.owner, origin);
    await ledger.verifyOwner(change.owner);
  }
  return contractId;
}

export function requireOwnerRule(rule: ContextRule, owner: VerifiedOwner) {
  const signer = rule.signers[0];
  requireAccount(
    rule.id === owner.ruleId &&
      rule.context_type.tag === "Default" &&
      rule.valid_until == null &&
      rule.policies.length === 0 &&
      rule.signers.length === 1 &&
      signer?.tag === "External" &&
      signerToScVal(signer).toXdr("base64") === signerToScVal(ownerSigner(owner)).toXdr("base64"),
    "REVOKED",
  );
}

export function confirmTransaction(
  request: Submitted,
  response: rpc.Api.GetTransactionResponse,
): Confirmation {
  if (response.status === rpc.Api.GetTransactionStatus.NOT_FOUND) throw new AccountError("PENDING");
  requireAccount(response.status === rpc.Api.GetTransactionStatus.SUCCESS, "INVALID");
  const envelope = TransactionBuilder.fromXdr(response.envelopeXdr, TESTNET.networkPassphrase);
  requireAccount(xdr.encodeBytes(envelope.hash(), "hex") === request.hash, "SCOPE");
  const tx = envelope instanceof FeeBumpTransaction ? envelope.innerTransaction : envelope;
  const op = tx.operations[0];
  requireAccount(
    tx.operations.length === 1 &&
      op?.type === "invokeHostFunction" &&
      !op.source &&
      op.auth?.length === 1 &&
      op.auth[0],
    "SCOPE",
  );
  requireAccount(
    payloadHash({
      func: op.func.toXdr("base64"),
      auth: [op.auth[0].toXdr("base64")],
    }) === request.payloadHash,
    "SCOPE",
  );
  if (request.type !== "add") return { ledger: response.ledger };
  requireAccount(response.returnValue, "INVALID");
  const rule: ContextRule = spec(request.contractId).funcResToNative(
    "add_context_rule",
    response.returnValue.toXdr("base64"),
  );
  requireAccount(Number.isSafeInteger(rule.id) && rule.id > 0, "INVALID");
  return { ledger: response.ledger, ruleId: rule.id };
}

export function testnetLedger(
  server = new rpc.Server(TESTNET.rpcUrl, { timeout: 10_000 }),
): AccountLedger {
  async function checkCode(address: string, expectedHash: string) {
    const { val } = await server.getContractData(address, xdr.ScVal.scvLedgerKeyContractInstance());
    requireAccount(
      val.type === "contractData" && val.contractData.val.type === "scvContractInstance",
      "SCOPE",
    );
    const executable = val.contractData.val.instance.executable;
    requireAccount(
      executable.type === "contractExecutableWasm" &&
        xdr.encodeBytes(executable.wasmHash.toBytes(), "hex") === expectedHash,
      "SCOPE",
    );
  }

  async function currentLedger() {
    const [network, ledger] = await Promise.all([server.getNetwork(), server.getLatestLedger()]);
    requireAccount(network.passphrase === TESTNET.networkPassphrase, "WRONG_NETWORK");
    return ledger.sequence;
  }

  async function readRule(owner: VerifiedOwner) {
    const func = hostInvocation(owner.address, "get_context_rule", [xdr.ScVal.scvU32(owner.ruleId)]);
    // A read-only simulation needs no funded source, private key or wallet prompt.
    const tx = new TransactionBuilder(new Account(TESTNET.deployer, "0"), {
      fee: BASE_FEE,
      networkPassphrase: TESTNET.networkPassphrase,
    })
      .addOperation(Operation.invokeHostFunction({ func, auth: [] }))
      .setTimeout(20)
      .build();
    const sim = await server.simulateTransaction(tx);
    requireAccount(rpc.Api.isSimulationSuccess(sim) && sim.result?.retval, "REVOKED");
    const rule: ContextRule = spec(owner.address).funcResToNative(
      "get_context_rule",
      sim.result.retval.toXdr("base64"),
    );
    requireOwnerRule(rule, owner);
  }

  return {
    currentLedger,
    async verifyOwner(owner) {
      await Promise.all([
        currentLedger(),
        checkCode(owner.address, TESTNET.accountWasmHash),
        checkCode(TESTNET.webauthnVerifierAddress, TESTNET.verifierWasmHash),
        readRule(owner),
      ]);
    },
    async confirm(request) {
      requireAccount(/^[a-f0-9]{64}$/.test(request.hash), "INVALID");
      const response = await server.pollTransaction(request.hash, { attempts: 7 });
      return confirmTransaction(request, response);
    },
  };
}
