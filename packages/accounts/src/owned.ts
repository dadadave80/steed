import { Account, BASE_FEE, Operation, rpc, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { passkeyMark } from "./owner";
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

/** What a rule says, by name. */
const saysOf = (rule: xdr.ScVal) =>
  new Map(
    rule.type === "scvMap"
      ? rule.map?.map(({ key, val }) => [key.type === "scvSymbol" ? key.sym.toString() : "", val])
      : [],
  );
/** Whether a rule with this number opens the whole account, for good and with nothing else asked. */
function opensAll(says: Map<string, xdr.ScVal>, id: number) {
  const wanted: Record<string, xdr.ScVal> = {
    id: xdr.ScVal.scvU32(id),
    context_type: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Default")]),
    valid_until: xdr.ScVal.scvVoid(),
    policies: xdr.ScVal.scvVec([]),
  };
  return Object.entries(wanted).every(
    ([name, value]) => says.get(name)?.toXdr("base64") === value.toXdr("base64"),
  );
}

/** A rule as one text. One that is not a whole passkey keeps all it says, so it is never taken for one. */
function markOf(rule: xdr.ScVal, id: number) {
  const says = saysOf(rule);
  const signers = says.get("signers");
  return `${id}:${(signers && opensAll(says, id) ? signers : rule).toXdr("base64")}`;
}

/**
 * Whether this passkey, and no more than it, opens this account by this rule now, as Stellar says. "silent" when
 * Stellar did not say, which is never a no.
 */
export async function ownsNow(owner: PasskeyOwner, server = node()): Promise<"yes" | "no" | "silent"> {
  let mark: string;
  try {
    mark = passkeyMark(owner);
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
    return known && verified && rule && markOf(rule, owner.ruleId) === mark ? "yes" : "no";
  } catch (error) {
    // Nothing is at this address. The node says that as an answer, and every other failure is no answer.
    return (error as { code?: unknown } | null)?.code === 404 ? "no" : "silent";
  }
}

/** Rules are looked for under this many numbers. Numbers only grow, so one of them can be past the last. */
const RULES = 64;
type Listed = { count: number; marks: string[] };
/**
 * How many rules open this account, and each one that could be read, as one text that no other rule has. A rule for
 * one whole passkey reads as passkeyMark writes it. Fewer marks than the count: somebody is there who cannot be
 * shown. That is asked twice, so that one lost answer is no alarm. Null only when Stellar did not say how many there are.
 */
export async function passkeysOf(
  address: string,
  server = node(),
  pause = 1000,
): Promise<Listed | null> {
  const first = await listOf(address, server);
  if (!first || first.marks.length >= first.count) return first;
  await new Promise((done) => setTimeout(done, pause));
  return (await listOf(address, server)) ?? first;
}
async function listOf(address: string, server: rpc.Server): Promise<Listed | null> {
  const said = await ask(server, address, "get_context_rules_count").catch(() => null);
  if (said?.type !== "scvU32") return null;
  const count = said.u32;
  const marks: string[] = [];
  let unread = 0;
  // A removed rule leaves a gap in the numbers, so the first ones may not be all.
  for (let id = 0, size = count; marks.length + unread < count && id < RULES; size = 16) {
    const ids = Array.from({ length: Math.min(size, RULES - id) }, () => id++);
    const rules = await Promise.allSettled(
      ids.map(async (n) => {
        const rule = await ask(server, address, "get_context_rule", [xdr.ScVal.scvU32(n)]);
        return rule && markOf(rule, n);
      }),
    );
    for (const rule of rules)
      if (rule.status === "rejected") unread++;
      else if (rule.value) marks.push(rule.value);
  }
  return { count, marks };
}
