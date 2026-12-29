import { parseArgs } from "node:util";
import { testnetServer } from "@steed/provision";
import {
  Account,
  Address,
  Operation,
  rpc,
  SorobanDataBuilder,
  StrKey,
  scValToNative,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { samplePin, sampleReceipts } from "../apps/web/lib/samples";
import { codeKey, instanceKey, requireNetwork } from "../packages/provision/src/health";
import { PASSPHRASE } from "../packages/provision/src/release";
import { dataKey, jobKey, rowKey } from "../packages/sdk/src/storage";

const usage = `Lists the Stellar Testnet storage that v1 needs, when it runs out and what renewing it would cost.

  bun --no-env-file scripts/renew-storage.ts --check

It only reads and simulates. It has no key and cannot send anything.`;

/** The settlement contract of the hosted app, as the README names it. The saved receipts use the one in samplePin. */
export const HOSTED = "CBONZBXBQS543B2CJHUJP5BFPPN5AEA77DMYYJEEPI46TGWKK6LXZOR7";
/** v1's contracts renew themselves, at the caller's cost, once they have fewer ledgers left than this. */
const LINE = 180_000;
/** Ledgers of life to price: what v1 buys for itself, about 21 days, and about 60 days. */
const LIVES = [360_000, 1_036_800];
const SECONDS = 5;
// Nobody holds this address's key. A simulation needs a source and no signature.
const NOBODY = StrKey.encodeEd25519PublicKey(Buffer.alloc(32));

export type Reader = Pick<rpc.Server, "getNetwork" | "getLedgerEntries" | "simulateTransaction">;
type Row = { name: string; key: xdr.LedgerKey; until: number };

function must(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}
const xlm = (stroops: bigint) => `${(Number(stroops) / 1e7).toFixed(4)} XLM`;

/** Each entry once, with the last ledger Stellar keeps it. One that is missing or already archived stops the check. */
async function read(server: Reader, wanted: Omit<Row, "until">[]) {
  const keys = new Map(wanted.map((row) => [row.key.toXdr("hex"), row]));
  const { entries, latestLedger } = await server.getLedgerEntries(
    ...[...keys.values()].map((r) => r.key),
  );
  const found = new Map(entries.map((entry) => [entry.key.toXdr("hex"), entry]));
  const rows = [...keys].map(([id, { name, key }]) => {
    const entry = found.get(id);
    must(entry?.liveUntilLedgerSeq, `Stellar does not hold ${name}.`);
    must(
      entry.liveUntilLedgerSeq >= latestLedger,
      `${name} is archived. Renewing is not enough for it.`,
    );
    return { name, key, until: entry.liveUntilLedgerSeq, val: entry.val };
  });
  return { rows, ledger: latestLedger };
}
function instanceOf(val: xdr.LedgerEntryData, name: string) {
  must(
    val.type === "contractData" && val.contractData.val.type === "scvContractInstance",
    `${name} is not a contract.`,
  );
  const { executable, storage } = val.contractData.val.instance;
  must(executable.type === "contractExecutableWasm", `${name} is not a Wasm contract.`);
  return { code: executable.wasmHash.toXdr("hex"), storage: storage ?? [] };
}

/** The two settlement contracts, the verifiers each one names in its own settings, and the code they all run. */
async function contracts(server: Reader) {
  const cores = await read(server, [
    { name: "settlement of the saved receipts", key: instanceKey(samplePin.core) },
    { name: "settlement of the hosted app", key: instanceKey(HOSTED) },
  ]);
  const verifiers = cores.rows.flatMap(({ name, val }) => {
    const config = scValToNative(instanceOf(val, name).storage[0]!.val) as {
      flight: string;
      payments: string;
    };
    return (["flight", "payments"] as const).map((kind) => {
      const address = Address.fromString(config[kind]).toString();
      return { name: `${kind} verifier ${address.slice(0, 6)}`, key: instanceKey(address) };
    });
  });
  const checks = await read(server, verifiers);
  const codes = new Set(
    [...cores.rows, ...checks.rows].map(({ name, val }) => instanceOf(val, name).code),
  );
  const code = await read(
    server,
    [...codes].map((hash) => ({ name: `code ${hash.slice(0, 8)}`, key: codeKey(hash) })),
  );
  return { rows: [...cores.rows, ...checks.rows, ...code.rows], ledger: code.ledger };
}
/** What the saved receipts are checked against: each job, and each of its results. */
export function records(): Omit<Row, "until">[] {
  return sampleReceipts().flatMap(({ agreement: { id }, revision }) => [
    { name: `job ${id.slice(0, 6)}`, key: dataKey(samplePin.core, jobKey(id)) },
    {
      name: `receipt ${id.slice(0, 6)} ${revision}`,
      key: dataKey(samplePin.core, rowKey(id, revision)),
    },
  ]);
}

/** The fee Stellar works out for one renewal of these entries. It is a simulation. */
async function price(server: Reader, rows: readonly Row[], life: number) {
  const tx = new TransactionBuilder(new Account(NOBODY, "0"), {
    fee: "100",
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(Operation.extendFootprintTtl({ extendTo: life }))
    .setSorobanData(new SorobanDataBuilder().setReadOnly(rows.map((row) => row.key)).build())
    .setTimeout(300)
    .build();
  const sim = await server.simulateTransaction(tx);
  must(
    rpc.Api.isSimulationSuccess(sim),
    `Stellar would not price the renewal: ${"error" in sim ? sim.error : ""}`,
  );
  return BigInt(sim.minResourceFee) + 100n;
}

export async function checkStorage(server: Reader, now = Date.now()) {
  await requireNetwork(server);
  const [code, saved] = [await contracts(server), await read(server, records())];
  const ledger = Math.max(code.ledger, saved.ledger);
  const when = (at: number) =>
    `${new Date(now + (at - ledger) * SECONDS * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const lines = [`Ledger ${ledger}. Dates assume ${SECONDS} seconds a ledger. Nothing was sent.`];
  for (const [title, rows] of [
    ["Contracts and code", code.rows],
    ["Records of the saved receipts", saved.rows],
  ] as const) {
    const first = Math.min(...rows.map((row) => row.until));
    lines.push("", title);
    for (const row of rows)
      lines.push(`  ${row.name}: ${row.until - ledger} left, until ${when(row.until)}`);
    if (rows === code.rows)
      lines.push(`  From about ${when(first - LINE)} the next v1 call must pay for a renewal itself.`);
    lines.push(`  The first one runs out about ${when(first)}.`);
    for (const life of LIVES) {
      const due = rows.filter((row) => row.until - ledger < life);
      const cost = due.length ? await price(server, due, life) : 0n;
      lines.push(
        `  Renewing to ${life} ledgers: ${due.length} entries, ${xlm(cost)}, until ${when(ledger + life)}.`,
      );
    }
  }
  return lines.join("\n");
}

async function main(args: string[]) {
  const { values } = parseArgs({ args, strict: true, options: { check: { type: "boolean" } } });
  return values.check ? checkStorage(testnetServer()) : usage;
}

if (import.meta.main) {
  try {
    console.log(await main(process.argv.slice(2)));
    process.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "The check stopped.");
    process.exit(1);
  }
}
