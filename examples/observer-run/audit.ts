// SPDX-License-Identifier: GPL-3.0-only
import { isDeepStrictEqual, parseArgs } from "node:util";
import { ServiceError } from "@steed/db";
import { derive } from "@steed/engine";
import { type Observation, verifyObservation } from "@steed/observer";
import { paymentEvidenceRoot } from "@steed/prover";
import { loadTestnet, testnetServer } from "@steed/provision";
import { parseReceipt, TERMS, xlm } from "@steed/sdk";
import { LedgerError, type LedgerReader, planFor, testnetRpc } from "@steed/sdk/rpc";
import { Keypair, type rpc } from "@stellar/stellar-sdk";
import { digest, vault } from "../../packages/db/src/private";
import { decodePayment } from "../../packages/observer/src/facts";
import { paymentTerms } from "../../packages/observer/src/mixed";
import { valid, validatePlan } from "../../packages/observer/src/plan";
import { proofAdapter } from "../verify-receipt/proof";
import type { Slot } from "./journal";
import { checkedArchive } from "./receipt";
import { readJournal } from "./storage";

type Reader = LedgerReader & Pick<rpc.Server, "getLatestLedger">;
type Options = { directory: string; run: string; mixed: boolean };
type Success = rpc.Api.GetSuccessfulTransactionResponse;

// Read only the selected operator's saved plan, cumulative signed statement and two
// published receipts. Never load effect attempts, signed intents or recoverable jobs.
function snapshot({ directory, run, mixed }: Options) {
  const release = loadTestnet({ directory });
  const { pin, deployment, authorities, checkpoint } = release;
  const { epoch } = deployment;
  const key = Buffer.from(derive(authorities.secret, "observer-cli", pin), "hex");
  const boxes = vault(key, epoch);
  return readJournal(directory, pin, (db) => {
    function saved<T>(namespace: string, name: string) {
      const id = digest(JSON.stringify([namespace, name]));
      const row = db
        .query<{ value_box: string }, [string, string]>(
          "SELECT value_box FROM steed_cas WHERE epoch=? AND identity=?",
        )
        .get(epoch, id);
      valid(row);
      return boxes.open<T>("cas", id, row.value_box);
    }

    const { plan, actor, mixed: program } = saved<Slot>("observer.cli.slots.v1", run);
    valid(
      Boolean(program) === mixed &&
        (!program || program.reportBuyer === release.accounts.reportBuyer.publicKey()) &&
        isDeepStrictEqual(plan.recipients, authorities.recipients),
    );
    const funded = validatePlan(deployment, plan);
    const signed = saved<Omit<Observation, "witness">>("observer.statement.v1", plan.id);
    const observation: Observation = {
      ...signed,
      witness: {
        policy: "payments",
        tickets: funded.tickets,
        policySalt: plan.policySalt,
        records: signed.records.map((r) => r.ticket),
      },
    };
    valid(
      observation.revision === 2 &&
        observation.records.length === (mixed ? 5 : 4) &&
        observation.agreement.id === plan.id &&
        verifyObservation(observation, deployment, program),
    );

    const rows = db
      .query<{ bundle: string }, [string, string]>(
        `SELECT p.bundle FROM steed_receipt p JOIN steed_run r
       ON p.epoch=r.epoch AND p.run_id=r.id
       WHERE p.epoch=? AND r.workspace_id=? AND r.kind='payments' AND r.terminal=1
       ORDER BY p.revision LIMIT 3`,
      )
      .all(epoch, actor.workspaceId);
    valid(rows.length === 2);
    const receipts = rows.map((row) => parseReceipt(JSON.parse(row.bundle)));
    for (const [i, r] of receipts.entries()) {
      const count = observation.records.length - 1 + i;
      const prefix = observation.records.slice(0, count);
      valid(
        r.revision === i + 1 &&
          r.action === "claim" &&
          r.outcome === 3 + i &&
          !r.principal &&
          isDeepStrictEqual(r.agreement, observation.agreement) &&
          r.confirmed &&
          r.evidence?.count === count &&
          r.evidence.root === paymentEvidenceRoot(prefix.map((f) => f.ticket)) &&
          r.evidence.observedAt === prefix.at(-1)!.closedAt,
      );
    }
    valid(isDeepStrictEqual(receipts[1]!.evidence, observation.evidence));
    return { deployment, checkpoint, plan, program, observation, receipts };
  });
}

// Classic native payments have two existing account updates. Their operation-level
// deltas exclude the network fee, which is charged once to the envelope source.
function paymentCost(tx: Success, source: string, recipient: string, amount: bigint) {
  const meta = tx.resultMetaXdr;
  const envelope = tx.envelopeXdr;
  valid(meta.type === "v4" && meta.value.operations.length === 1 && envelope.type === "envelopeTypeTx");
  const { changes } = meta.value.operations[0]!;
  const fee = tx.resultXdr.feeCharged;
  valid(fee > 0n && fee <= BigInt(envelope.value.tx.fee));
  for (const [account, delta] of [
    [source, -amount],
    [recipient, amount],
  ] as const) {
    const id = Keypair.fromPublicKey(account).xdrAccountId();
    let before: bigint | undefined;
    let after: bigint | undefined;
    for (const change of changes) {
      valid(change.type === "ledgerEntryState" || change.type === "ledgerEntryUpdated");
      const data = change.value.data;
      valid(data.type === "account" && data.account.balance >= 0n);
      if (!id.equals(data.account.accountId)) continue;
      if (change.type === "ledgerEntryState") {
        valid(before === undefined);
        before = data.account.balance;
      } else {
        valid(after === undefined);
        after = data.account.balance;
      }
    }
    valid(before !== undefined && after !== undefined && after - before === delta);
  }
  valid(changes.length === 4);
  return { fee, sequence: envelope.value.tx.seqNum };
}

async function payments(input: ReturnType<typeof snapshot>, reader: Reader) {
  const { deployment: pin, checkpoint, plan, program, observation, receipts } = input;
  const sdk = testnetRpc(reader, pin);
  const job = await sdk.readJob(plan.id);
  valid(
    job.closed && job.revision === 2 && isDeepStrictEqual(planFor(pin, plan.id, job), plan.funding.plan),
  );
  const ledger = await reader.getLatestLedger().catch(() => {
    throw new LedgerError("RPC_UNAVAILABLE");
  });
  const first = receipts[0]!.confirmed!;
  const last = receipts[1]!.confirmed!;
  valid(
    Number.isSafeInteger(ledger.sequence) &&
      ledger.sequence >= last.ledger &&
      first.ledger >= checkpoint &&
      observation.ledger < last.ledger &&
      observation.ledger >= observation.records.at(-1)!.ledger,
  );
  const funded = { terms: observation.agreement, job, ledger };
  let networkFees = 0n;
  let stipends = 0n;
  let separate = 0n;
  let sequence = -1n;
  for (const [i, record] of observation.records.entries()) {
    const repair = i === observation.records.length - 1;
    valid(
      record.ledger >= checkpoint &&
        (repair
          ? record.ledger > first.ledger && record.ledger < last.ledger
          : record.ledger < first.ledger),
    );
    const result = await reader.getTransaction(record.hash).catch(() => {
      throw new LedgerError("RPC_UNAVAILABLE");
    });
    if (result.status === "NOT_FOUND") throw new LedgerError("HISTORY_UNAVAILABLE");
    valid(result.status === "SUCCESS" && result.latestLedger >= result.ledger);
    const fact = decodePayment(result, record, plan, funded, program);
    valid(isDeepStrictEqual(record, fact));
    const { destination, amount } = paymentTerms(plan, fact.index, program);
    const cost = paymentCost(result, pin.worker, destination, amount);
    valid(cost.sequence > sequence);
    sequence = cost.sequence;
    networkFees += cost.fee;
    if (fact.index === TERMS.count) separate += amount;
    else stipends += amount;
  }
  return {
    settlement: sdk.settlement,
    provider: {
      payments: observation.records.length,
      stipendsXlm: xlm(stipends),
      unrelatedXlm: xlm(separate),
      paymentFeesStroops: networkFees.toString(),
      paymentFeesXlm: xlm(networkFees),
      totalDebitXlm: xlm(stipends + separate + networkFees),
    },
  };
}

const usage =
  "bun --no-env-file --no-install examples/observer-run/audit.ts --directory <directory> --run <name> [--mixed] --network";

function options(args: string[]): Options {
  const { values, tokens } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    tokens: true,
    options: {
      directory: { type: "string" },
      run: { type: "string" },
      mixed: { type: "boolean" },
      network: { type: "boolean" },
    },
  });
  const flags = tokens.filter((t) => t.kind === "option").map((t) => t.name);
  valid(
    values.network &&
      values.directory?.trim() &&
      values.run &&
      /^[a-z0-9][a-z0-9_-]{0,39}$/.test(values.run) &&
      flags.length === new Set(flags).size,
  );
  return { directory: values.directory!, run: values.run, mixed: !!values.mixed };
}

export async function auditCli(args: string[], connect: () => Reader = testnetServer) {
  if (args.length === 1 && args[0] === "--help") return { code: 0, output: { usage } };
  let input: Options;
  try {
    input = options(args);
  } catch {
    return { code: 64, output: { usage } };
  }
  let stage = "journal";
  try {
    const saved = snapshot(input);
    const { deployment: pin, receipts } = saved;
    stage = "payments";
    const { provider, settlement } = await payments(saved, connect());
    stage = "claims";
    const proofs = await proofAdapter(pin);
    await checkedArchive(receipts, { pin, proof: proofs.check, settlement });
    return {
      code: 0,
      output: {
        network: "testnet",
        source: "observer",
        mode: input.mixed ? "mixed" : "standard",
        ledger: "confirmed",
        proofs: "valid",
        balanceChanges: "verified",
        provider,
        claims: receipts.map((r) => ({
          observed: r.evidence!.count,
          matched: r.outcome,
          stipendsXlm: xlm(BigInt(r.outcome!) * TERMS.beneficiary),
          deltaXlm: xlm(r.delta),
          earnedXlm: xlm(r.fees.paid),
        })),
      },
    };
  } catch (error) {
    // Never forward an exception, URL, record, identifier or path from this private check.
    const unavailable =
      (error instanceof LedgerError || error instanceof ServiceError) &&
      (error.code === "RPC_UNAVAILABLE" || error.code === "HISTORY_UNAVAILABLE");
    return {
      code: unavailable ? 2 : 1,
      output: { stage, ledger: unavailable ? "unavailable" : "unverified" },
    };
  }
}

if (import.meta.main) {
  const { code, output } = await auditCli(Bun.argv.slice(2));
  await Bun.write(code ? Bun.stderr : Bun.stdout, `${JSON.stringify(output, null, 2)}\n`);
  process.exit(code);
}
