import { Account, BASE_FEE, Operation, rpc, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { signerToScVal } from "smart-account-kit";
import { ownerSigner } from "./owner";
import { hostInvocation, type PasskeyOwner, TESTNET } from "./protocol";

const node = () => new rpc.Server(TESTNET.rpcUrl, { timeout: 10_000 });
/** One question to an account, as a read that nobody signs or pays for. Null: the account itself said no. */
async function ask(server: rpc.Server, address: string, method: string, args: xdr.ScVal[] = []) {
  const tx = new TransactionBuilder(new Account(TESTNET.deployer, "0"), {
    fee: BASE_FEE,
    networkPassphrase: TESTNET.networkPassphrase,
  })
    .addOperation(
      Operation.invokeHostFunction({ func: hostInvocation(address, method, args), auth: [] }),
    )
    .setTimeout(20)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationSuccess(sim) && sim.result) return sim.result.retval;
  if (rpc.Api.isSimulationError(sim) && /Error\(Contract, #\d+\)/.test(sim.error)) return null;
  throw Error("Stellar did not answer.");
}
/** Whether an address runs exactly this code. */
async function runs(server: rpc.Server, address: string, wasm: string) {
  const { val } = await server.getContractData(address, xdr.ScVal.scvLedgerKeyContractInstance());
  if (val.type !== "contractData" || val.contractData.val.type !== "scvContractInstance") return false;
  const { executable } = val.contractData.val.instance;
  return (
    executable.type === "contractExecutableWasm" &&
    xdr.encodeBytes(executable.wasmHash.toBytes(), "hex") === wasm
  );
}

/**
 * Whether this passkey, and no more than it, opens this account by this rule now, as Stellar says. "silent" when
 * Stellar did not say, which is never a no.
 */
export async function ownsNow(owner: PasskeyOwner, server = node()): Promise<"yes" | "no" | "silent"> {
  let signer: xdr.ScVal;
  try {
    signer = signerToScVal(ownerSigner(owner));
  } catch {
    // This is no passkey at all.
    return "no";
  }
  try {
    const [known, verified, rule] = await Promise.all([
      runs(server, owner.address, TESTNET.accountWasmHash),
      runs(server, TESTNET.webauthnVerifierAddress, TESTNET.verifierWasmHash),
      ask(server, owner.address, "get_context_rule", [xdr.ScVal.scvU32(owner.ruleId)]),
    ]);
    if (!known || !verified || rule?.type !== "scvMap") return "no";
    const has = new Map(
      rule.map?.map(({ key, val }) => [key.type === "scvSymbol" ? key.sym.toString() : "", val]),
    );
    const wanted: Record<string, xdr.ScVal> = {
      id: xdr.ScVal.scvU32(owner.ruleId),
      context_type: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Default")]),
      valid_until: xdr.ScVal.scvVoid(),
      policies: xdr.ScVal.scvVec([]),
      signers: xdr.ScVal.scvVec([signer]),
    };
    return Object.entries(wanted).every(
      ([name, value]) => has.get(name)?.toXdr("base64") === value.toXdr("base64"),
    )
      ? "yes"
      : "no";
  } catch (error) {
    // Nothing is at this address. The node says that as an answer, and every other failure is no answer.
    return (error as { code?: unknown } | null)?.code === 404 ? "no" : "silent";
  }
}

/** How many rules open this account. Each is one owner. Null when Stellar did not say. */
export async function rulesOf(address: string, server = node()): Promise<number | null> {
  const count = await ask(server, address, "get_context_rules_count").catch(() => null);
  return count?.type === "scvU32" ? count.u32 : null;
}
