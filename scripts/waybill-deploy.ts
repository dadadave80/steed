import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { NATIVE } from "@steed/chain";
import { digest, root } from "@steed/engine";
import { policyRoot } from "@steed/mission/waybill";
import { NETWORK_ID, testnetServer } from "@steed/provision";
import { WAYBILL_PIN as PIN } from "@steed/sdk/waybill-types";
import {
  Account,
  Address,
  hash,
  Keypair,
  Operation,
  rpc,
  StrKey,
  scValToNative,
  type Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { requestFunding } from "../packages/provision/src/cli";
import { readPrivateFile, withDirectory, writePrivateFile } from "../packages/provision/src/files";
import {
  accountKey,
  checkedCode,
  codeKey,
  instanceKey,
  requireNetwork,
  rpcInteger,
} from "../packages/provision/src/health";

const usage = `Puts one copy of the pinned waybill contract on Stellar Testnet.

  bun --no-env-file scripts/waybill-deploy.ts --check
  bun --no-env-file scripts/waybill-deploy.ts --confirm-testnet-writes --dir <private folder outside Git>

--check compares the local Wasm, the policy and the pinned contract on Testnet, and sends nothing.
The deploy makes a new faucet key in the folder, for its owner only, and spends at most 30 XLM.
If it stops half way, run the same command with the same folder. It looks up what it sent first.`;

/** Everything a check needs. It has no way to send. */
export type Reader = Pick<
  rpc.Server,
  "getNetwork" | "getLatestLedger" | "getLedgerEntries" | "simulateTransaction"
>;
export type Sender = Reader & Pick<rpc.Server, "sendTransaction" | "getTransaction">;

type Step = "upload" | "create";
export type Sent = {
  step: Step;
  hash: string;
  sequence: string;
  deadline: number;
  maxFee: string;
  // sent: it may have landed. expired: it never landed, and no longer can.
  state: "sent" | "landed" | "failed" | "expired";
  answer?: string;
  ledger?: number;
  fee?: string;
};
export type Log = {
  network: string;
  deployer: string;
  contract: string;
  wasmSha256: string;
  sent: Sent[];
};

/** The code to put up and what it must match. */
export type Release = { wasm: Uint8Array; pin: Record<keyof typeof PIN, string> };

export const CAP = 30n * 10_000_000n;
const INCLUSION = "10000";
const WINDOW = 90;
const POLLS = 100;
// One key and one salt give one address, so a repeated create can never make a second contract.
const SALT = hash(Buffer.from("steed/waybill/product/1"));

export const xlm = (stroops: bigint) =>
  `${stroops / 10_000_000n}.${String(stroops % 10_000_000n).padStart(7, "0")} XLM`;

function must(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}

export function contractAddress(deployer: string) {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(PIN.passphrase)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: Address.fromString(deployer).toScAddress(),
          salt: SALT,
        }),
      ),
    }),
  );
  return StrKey.encodeContract(hash(preimage.toXdr()));
}

async function entry(server: Reader, key: xdr.LedgerKey) {
  const { entries, latestLedger } = await server.getLedgerEntries(key);
  const found = entries.find((e) => e.key.toXdr("hex") === key.toXdr("hex"));
  const archived = found?.liveUntilLedgerSeq !== undefined && found.liveUntilLedgerSeq < latestLedger;
  return { value: found?.val, archived, ledger: latestLedger, until: found?.liveUntilLedgerSeq };
}

async function hasCode(server: Reader, code: string) {
  const { value, archived } = await entry(server, codeKey(code));
  must(!archived, "The waybill code on Testnet is archived. Restore it before a deploy.");
  if (value) checkedCode(value, code);
  return value !== undefined;
}

async function wasmHash(server: Reader, address: string) {
  const { value, archived, ledger, until } = await entry(server, instanceKey(address));
  if (!value) return { ledger };
  must(!archived, `Contract ${address} is archived.`);
  must(
    value.type === "contractData" &&
      value.contractData.val.type === "scvContractInstance" &&
      value.contractData.val.instance.executable.type === "contractExecutableWasm",
    `Contract ${address} is not a Wasm contract.`,
  );
  const code = value.contractData.val.instance.executable.wasmHash.toBytes();
  return { ledger, until, code: Buffer.from(code).toString("hex") };
}

/** Reads a deployed waybill contract back and stops unless its code and config() are the pinned ones. */
export async function readBack(server: Reader, pin: Release["pin"], address: string) {
  const { code, until, ledger } = await wasmHash(server, address);
  if (!code) return { ledger, found: false as const };
  must(code === pin.wasmSha256, `Contract ${address} runs other code: ${code}.`);
  const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), "0"), {
    fee: INCLUSION,
    networkPassphrase: PIN.passphrase,
  })
    .addOperation(Operation.invokeContractFunction({ contract: address, function: "config", args: [] }))
    .setTimeout(WINDOW)
    .build();
  const sim = await server.simulateTransaction(tx);
  must(rpc.Api.isSimulationSuccess(sim) && sim.result, `Contract ${address} did not answer config().`);
  const live = scValToNative(sim.result.retval) as {
    asset: string;
    verifier: string;
    policy: Uint8Array;
  };
  const config = {
    asset: live.asset,
    verifier: live.verifier,
    policy: Buffer.from(live.policy).toString("hex"),
  };
  for (const name of ["asset", "verifier", "policy"] as const)
    must(
      config[name] === pin[name],
      `The ${name} of contract ${address} differs from the pin: ${config[name]}.`,
    );
  return { ledger, found: true as const, until, wasmSha256: code, ...config };
}

/** Everything that must hold before anything is sent. */
async function preflight(server: Reader, { wasm, pin }: Release) {
  await requireNetwork(server);
  must(
    digest(wasm) === pin.wasmSha256,
    `The local Wasm is not the pinned code. Expected ${pin.wasmSha256}, got ${digest(wasm)}.`,
  );
  must(policyRoot() === pin.policy, "The published rule does not give the pinned policy root.");
  must(NATIVE === pin.asset, "The pinned asset is not Testnet XLM.");
  must((await wasmHash(server, pin.verifier)).code, "The pinned verifier is not on Testnet.");
}

async function prepare(
  server: Reader,
  { wasm, pin }: Release,
  step: Step,
  source: { address: string; sequence: string },
  deadline: number,
) {
  // The contract's Config. Its fields are in the order of their names.
  const config = xdr.ScVal.scvMap(
    [
      { name: "asset", val: Address.fromString(pin.asset).toScVal() },
      { name: "policy", val: xdr.ScVal.scvBytes(Buffer.from(pin.policy, "hex")) },
      { name: "verifier", val: Address.fromString(pin.verifier).toScVal() },
    ].map(({ name, val }) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val })),
  );
  const operation =
    step === "upload"
      ? Operation.uploadContractWasm({ wasm })
      : Operation.createCustomContract({
          address: Address.fromString(source.address),
          wasmHash: Buffer.from(pin.wasmSha256, "hex"),
          salt: SALT,
          constructorArgs: [config],
        });
  const expected =
    step === "upload"
      ? xdr.ScVal.scvBytes(Buffer.from(pin.wasmSha256, "hex"))
      : Address.fromString(contractAddress(source.address)).toScVal();
  const raw = new TransactionBuilder(new Account(source.address, source.sequence), {
    fee: INCLUSION,
    networkPassphrase: pin.passphrase,
    timebounds: { minTime: 0, maxTime: deadline },
  })
    .addOperation(operation)
    .build();
  const sim = await server.simulateTransaction(raw);
  must(
    rpc.Api.isSimulationSuccess(sim) && !rpc.Api.isSimulationRestore(sim),
    `Testnet would not run the ${step}. Nothing was sent.`,
  );
  must(
    sim.result?.retval.toXdr("hex") === expected.toXdr("hex"),
    `Testnet gave another result for the ${step}. Nothing was sent.`,
  );
  const tx = rpc.assembleTransaction(raw, sim).build();
  const [before, after] = [raw.operations[0], tx.operations[0]];
  must(
    tx.operations.length === 1 &&
      before?.type === "invokeHostFunction" &&
      after?.type === "invokeHostFunction" &&
      after.func.toXdr("hex") === before.func.toXdr("hex") &&
      (after.auth ?? []).every(
        (a) =>
          a.credentials.type === "sorobanCredentialsSourceAccount" &&
          a.rootInvocation.subInvocations.length === 0,
      ),
    `Testnet changed the ${step}. Nothing was sent.`,
  );
  return tx;
}

/** What the fees of this deploy can come to: the charged fee once known, and the highest one until then. */
export function committed(sent: readonly Sent[]) {
  return sent
    .filter((s) => s.state !== "expired")
    .reduce((sum, s) => sum + BigInt(s.fee ?? s.maxFee), 0n);
}
export function withinCap(sent: readonly Sent[], fee: bigint) {
  const total = committed(sent) + fee;
  must(total <= CAP, `Over the 30 XLM cap: this deploy could cost ${xlm(total)}. Nothing was sent.`);
}

/** Compares the local build, the pin and Testnet. Sends nothing. */
export async function checkDeploy(server: Reader, release: Release) {
  await preflight(server, release);
  const live = await readBack(server, release.pin, release.pin.contract);
  must(live.found, `The pinned contract ${release.pin.contract} is not on Testnet.`);
  const uploaded = await hasCode(server, release.pin.wasmSha256);
  const source = { address: Keypair.random().publicKey(), sequence: "0" };
  const now = rpcInteger((await server.getLatestLedger()).closeTime);
  // A create can only be priced once its code is on the ledger.
  const step = uploaded ? "create" : "upload";
  const fee = BigInt((await prepare(server, release, step, source, now + WINDOW)).fee);
  withinCap([], fee);
  return { live, uploaded, step, fee };
}

export async function deploy(options: {
  server: Sender;
  release: Release;
  key: Keypair;
  log: Log | undefined;
  save: (log: Log) => void;
  friendbot: (address: string) => Promise<void>;
  sleep?: () => Promise<unknown>;
}) {
  const { server, release, key, save, friendbot, sleep = () => Bun.sleep(1200) } = options;
  const deployer = key.publicKey();
  const address = contractAddress(deployer);
  await preflight(server, release);
  const log = options.log ?? {
    network: NETWORK_ID,
    deployer,
    contract: address,
    wasmSha256: release.pin.wasmSha256,
    sent: [],
  };
  must(
    log.network === NETWORK_ID &&
      log.deployer === deployer &&
      log.contract === address &&
      log.wasmSha256 === release.pin.wasmSha256,
    "The log in this folder belongs to another deploy.",
  );
  save(log);

  const account = async () => {
    const { value, ledger } = await entry(server, accountKey(deployer));
    return { ledger, sequence: value?.type === "account" ? value.account.seqNum : undefined };
  };
  // A public RPC node can lag behind the one that confirmed our last transaction.
  const fresh = async <T extends { ledger: number }>(read: () => Promise<T>) => {
    const landed = Math.max(0, ...log.sent.map((s) => s.ledger ?? 0));
    for (let i = 0; i < POLLS; i++) {
      const result = await read();
      if (result.ledger >= landed) return result;
      await sleep();
    }
    throw Error("Testnet has not caught up yet. Run the same command again.");
  };

  /** Looks one sent transaction up until its end is certain. It never sends. */
  async function settle(sent: Sent) {
    for (let i = 0; i < POLLS; i++) {
      if (i) await sleep();
      const got = await server.getTransaction(sent.hash).catch(() => undefined);
      if (!got) continue;
      if (got.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) {
        sent.state = got.status === rpc.Api.GetTransactionStatus.SUCCESS ? "landed" : "failed";
        sent.ledger = got.ledger;
        sent.fee = String(got.resultXdr.feeCharged);
        save(log);
        return sent.state;
      }
      if (Number(got.latestLedgerCloseTime) <= sent.deadline) continue;
      // Its time is over. An account that has not used the sequence number proves that it never landed.
      const now = await account().catch(() => undefined);
      if (now?.sequence === undefined || now.ledger < got.latestLedger) continue;
      if (now.sequence < BigInt(sent.sequence)) {
        sent.state = "expired";
        save(log);
        return sent.state;
      }
      // It was used, and this node no longer knows the transaction. What it left behind can still tell.
      const there =
        sent.step === "upload"
          ? hasCode(server, release.pin.wasmSha256)
          : readBack(server, release.pin, address).then((c) => c.found);
      if (await there) {
        sent.state = "landed";
        save(log);
        return sent.state;
      }
    }
    throw Error(
      `No certain answer yet for the ${sent.step} ${sent.hash}. Run the same command again. It looks this up first.`,
    );
  }

  async function send(step: Step) {
    const { sequence } = await fresh(account);
    must(sequence !== undefined, "The deployer account is not on Testnet.");
    const deadline = rpcInteger((await server.getLatestLedger()).closeTime) + WINDOW;
    const source = { address: deployer, sequence: String(sequence) };
    const tx: Transaction = await prepare(server, release, step, source, deadline);
    withinCap(log.sent, BigInt(tx.fee));
    tx.sign(key);
    const sent: Sent = {
      step,
      hash: Buffer.from(tx.hash()).toString("hex"),
      sequence: tx.sequence,
      deadline,
      maxFee: tx.fee,
      state: "sent",
    };
    log.sent.push(sent);
    save(log);
    const answer = await server.sendTransaction(tx).catch(() => undefined);
    sent.answer = answer?.status ?? "no answer";
    save(log);
    const state = await settle(sent);
    must(
      state === "landed",
      state === "failed"
        ? `The ${step} ${sent.hash} failed on Testnet.`
        : `The ${step} ${sent.hash} never landed (${sent.answer}). Run the same command again.`,
    );
  }

  for (const sent of log.sent.filter((s) => s.state === "sent"))
    must((await settle(sent)) !== "failed", `The ${sent.step} ${sent.hash} failed on Testnet.`);
  let live = await fresh(() => readBack(server, release.pin, address));
  if (!live.found) {
    if ((await account()).sequence === undefined) {
      // A lost faucet answer is settled by looking for the account.
      await friendbot(deployer).catch(() => {});
      for (let i = 0; (await account()).sequence === undefined; i++) {
        must(i < POLLS, "The faucet has not paid yet. Run the same command again.");
        await sleep();
      }
    }
    // The code is shared by every copy, and the constructor extends its lifetime.
    if (!(await hasCode(server, release.pin.wasmSha256))) await send("upload");
    await send("create");
    live = await fresh(() => readBack(server, release.pin, address));
  }
  must(live.found, `The create landed, but contract ${address} is not there.`);
  return { contract: address, live, log };
}

function localRelease(): Release {
  const path = resolve(root, "target/wasm32v1-none/release/steed_waybill.wasm");
  must(existsSync(path), "Build the contract first: stellar contract build --locked");
  return { wasm: readFileSync(path), pin: PIN };
}

const LOG = "waybill-deploy.json";
const KEY = "deployer.secret";

async function main(args: string[]) {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      check: { type: "boolean" },
      "confirm-testnet-writes": { type: "boolean" },
      dir: { type: "string" },
    },
  });
  const { check, dir } = values;
  const write = values["confirm-testnet-writes"];
  if (check && !write && !dir) {
    const { live, uploaded, step, fee } = await checkDeploy(testnetServer(), localRelease());
    return [
      "Everything matches the pin. Nothing was sent.",
      `Contract ${PIN.contract}, until ledger ${live.until}`,
      `Code     ${live.wasmSha256}`,
      `Verifier ${live.verifier}`,
      `Policy   ${live.policy}`,
      `Asset    ${live.asset}`,
      `The code is ${uploaded ? "already" : "not yet"} on Testnet. The ${step} would cost at most ${xlm(fee)}. The cap is ${xlm(CAP)}.`,
    ].join("\n");
  }
  if (!write || !dir || check) return usage;
  const release = localRelease();
  const outcome = await withDirectory(dir, async (_, folder) => {
    try {
      const saved = existsSync(join(folder, LOG));
      if (!existsSync(join(folder, KEY))) {
        must(!saved, "This folder has a log but no key.");
        writePrivateFile(folder, KEY, Keypair.random().secret());
      }
      const result = await deploy({
        server: testnetServer(),
        release,
        key: Keypair.fromSecret(readPrivateFile(join(folder, KEY))),
        log: saved ? (JSON.parse(readPrivateFile(join(folder, LOG))) as Log) : undefined,
        save: (log) => writePrivateFile(folder, LOG, JSON.stringify(log, null, 2)),
        friendbot: requestFunding,
      });
      return { result };
    } catch (error) {
      return { error };
    }
  });
  if (!outcome.result) throw outcome.error;
  const { contract: address, live, log } = outcome.result;
  return [
    `Contract ${address}, until ledger ${live.until}`,
    "Its code, verifier, policy and asset equal the pin.",
    ...log.sent.map(
      (s) =>
        `${s.step} ${s.hash} ${s.state} ledger ${s.ledger ?? "unknown"} ${s.fee ? "fee" : "at most"} ${xlm(BigInt(s.fee ?? s.maxFee))}`,
    ),
    `Spent ${xlm(committed(log.sent))} from ${log.deployer}`,
  ].join("\n");
}

if (import.meta.main) {
  try {
    console.log(await main(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "The deploy stopped.");
    process.exitCode = 1;
  }
}
