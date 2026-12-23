// SPDX-License-Identifier: GPL-3.0-only
import { type ExecutionContext, ServiceError, type Store } from "@steed/db";
import { createClassicPayer, createObserver, type ReadRpc, verifyObservation } from "@steed/observer";
import { checkAsset } from "@steed/prover/artifacts";
import { type TestnetRelease, testnetHealth } from "@steed/provision";
import { type Action, agreementActions, type CheckOptions } from "@steed/sdk";
import { ledgerTimestamp, testnetRpc } from "@steed/sdk/rpc";
import { createTestnetLedger, type TestnetServer } from "@steed/testnet";
import manifest from "../../circuits/release/manifest.json";
import { proofAdapter } from "../verify-receipt/proof";
import { type Command, journal, type Step } from "./journal";
import { checkedArchive, issue, records, type State, summarize } from "./receipt";
import { writeArchive } from "./storage";

export type Options = {
  command: Command;
  run: string;
  release: TestnetRelease;
  store: Store;
  directory: string;
  server: TestnetServer;
  mixed?: boolean;
};

export async function runObserver({
  command,
  run,
  release,
  server,
  store,
  directory,
  mixed = false,
}: Options) {
  const { deployment: pin, keys, authorities, accounts } = release;
  const proofs = await proofAdapter(pin);
  const checks: CheckOptions = { pin, proof: proofs.check };
  const online = command !== "status";
  let checked = false;
  async function preflight() {
    if (checked) return;
    // Check both local payment proving files before any new transfer. The proof adapter
    // already authenticated the release manifest and will check the files again on use.
    const assets = manifest.policies.payments;
    try {
      for (const entry of [assets.wasm, assets.zkey]) {
        await checkAsset(
          entry,
          await Bun.file(`${import.meta.dir}/../../circuits/release/${entry.file}`).bytes(),
        );
      }
      checked = true;
    } catch {
      throw new ServiceError("ARTIFACT_MISMATCH");
    }
  }
  if (online) await testnetHealth(release, server);
  const client = testnetRpc(server, pin);
  const ledger = createTestnetLedger({
    deployment: pin,
    authorities,
    keys,
    server,
    sponsor: accounts.sponsor,
    worker: accounts.worker,
    relayer: accounts.relayPayer,
    clock: store.now,
  });
  if (online) {
    await ledger.verifyDeployment();
    checks.settlement = client.settlement;
  }
  const { plan, current, execute, program } = await journal(store, release, run, command, mixed);
  const sdk = agreementActions(pin, plan.funding.plan);
  if (plan.id !== sdk.id || sdk.principalReserve !== 0n) throw new ServiceError("SOURCE_MISMATCH");
  const time = async () => {
    const head = await server.getLatestLedger();
    if (head.sequence < release.checkpoint) throw new ServiceError("HISTORY_UNAVAILABLE");
    return ledgerTimestamp(head.closeTime);
  };
  // The attestor has no submission methods and cannot access the payment or relay keys.
  const reads: ReadRpc = {
    getLatestLedger: () => server.getLatestLedger(),
    getNetwork: () => server.getNetwork(),
    getTransaction: (hash) => server.getTransaction(hash),
    simulateTransaction: (...args) => server.simulateTransaction(...args),
  };
  const observer = createObserver({
    mixed: program,
    deployment: pin,
    signer: authorities.observer,
    server: reads,
    store,
  });
  const payer = createClassicPayer({
    mixed: program,
    deployment: pin,
    source: accounts.worker,
    store,
    server: {
      ...reads,
      getAccount: (address) => server.getAccount(address),
      getTransaction: (hash) =>
        server.pollTransaction
          ? server.pollTransaction(hash, { attempts: 8, sleepStrategy: () => 1000 })
          : server.getTransaction(hash),
      sendTransaction: (tx) => server.sendTransaction(tx),
    },
  });

  async function next(state: State | null): Promise<Step | null> {
    if (!state) {
      if (command !== "initial") throw new ServiceError("EVIDENCE_INCOMPLETE");
      return { kind: "fund" };
    }
    const prior = state.receipts.at(-1);
    if (prior?.fees.held === "0" || (prior && command === "initial")) return null;
    const job = await client.readJob(plan.id);
    const at = await time();
    const view = sdk.at(job, at);
    if (
      view.revision !== state.receipts.length ||
      job.closed ||
      view.agreement.termsHash !== state.agreement.termsHash
    )
      throw new ServiceError("STALE_REVISION");
    if (command === "close") {
      view.close();
      return { kind: "close" };
    }
    const repair = command === "repair";
    if (repair && (prior?.outcome !== 3 || state.references.length < 3))
      throw new ServiceError("EVIDENCE_INCOMPLETE");
    if (at >= state.agreement.claimEnd || store.now() >= state.agreement.claimEnd)
      throw new ServiceError("EXPIRED");
    const count = state.references.length;
    if (
      !job.revoked &&
      Math.max(at, store.now()) < state.agreement.workEnd - 1 &&
      count < (repair ? 4 : 3)
    ) {
      if (program && count === 2 && !state.unrelated) return { kind: "unrelated" };
      return { kind: "pay", index: count };
    }
    // Work has stopped. Only a timely, verified prefix may still earn a fee during filing.
    if (count <= (prior?.outcome ?? 0)) throw new ServiceError(job.revoked ? "REVOKED" : "EXPIRED");
    if (!state.observation) {
      const snapshot = await observer.observe({ plan, references: records(state) });
      if (!verifyObservation(snapshot, pin, program) || snapshot.revision !== view.revision + 1)
        throw new ServiceError("UNTRUSTED_EVIDENCE");
      view.observe(snapshot.action);
      return { kind: "observe", snapshot };
    }
    const snapshot = state.observation;
    if (
      !verifyObservation(snapshot, pin, program) ||
      snapshot.context !== view.context ||
      snapshot.evidence.attestation !== view.evidence?.attestation ||
      snapshot.evidence.count !== records(state).length
    )
      throw new ServiceError("UNTRUSTED_EVIDENCE");
    const claim = await view.proveClaim(proofs.policy(view.registration), snapshot.witness);
    if (Number(claim.bundle.publicSignals[0]) !== count) throw new ServiceError("INVALID_PROOF");
    return { kind: "claim", bundle: claim.bundle };
  }

  async function submit(context: ExecutionContext<State>, step: Step, sent: boolean): Promise<State> {
    if (!sent && (step.kind === "fund" || step.kind === "pay" || step.kind === "unrelated"))
      await preflight();
    const call = (action: Action) =>
      ledger.perform({ id: plan.id, calls: [{ action }], context, history: [] });
    if (step.kind === "fund") {
      if (context.current || command !== "initial") throw new ServiceError("NOT_AUTHORIZED");
      const { job } = await call(sdk.fund());
      return { agreement: sdk.at(job, await time()).agreement, references: [], receipts: [] };
    }
    const state = structuredClone(context.current);
    if (!state || state.agreement.id !== plan.id || state.agreement.source !== "observer")
      throw new ServiceError("SOURCE_MISMATCH");
    if (step.kind === "unrelated") {
      if (!program || state.unrelated || state.references.length !== 2 || state.receipts.length)
        throw new ServiceError("NOT_AUTHORIZED");
      state.unrelated = await payer.payUnrelated({
        effects: context.effects,
        plan,
        approved: command === "initial" || sent,
      });
    } else if (step.kind === "pay") {
      const repair = step.index === 3;
      if (step.index !== state.references.length || (repair && state.receipts.at(-1)?.outcome !== 3))
        throw new ServiceError("STALE_REVISION");
      if (repair) await payer.verifyPrior(plan, state.references, state.unrelated);
      const ref = await payer.pay({
        effects: context.effects,
        plan,
        index: step.index,
        judgeApproved: repair && (command === "repair" || sent),
      });
      state.references.push(ref);
    } else if (step.kind === "observe") {
      const { snapshot } = step;
      const all = records(state);
      if (
        !verifyObservation(snapshot, pin, program) ||
        snapshot.records.length !== all.length ||
        snapshot.records.some(
          (record, i) => record.hash !== all[i]?.hash || record.index !== all[i]?.index,
        )
      )
        throw new ServiceError("UNTRUSTED_EVIDENCE");
      const { job } = await call(snapshot.action);
      const view = sdk.at(job, await time());
      if (view.context !== snapshot.context) throw new ServiceError("UNTRUSTED_EVIDENCE");
      state.observation = snapshot;
    } else {
      const bundle = step.kind === "claim" ? step.bundle : null;
      const result = await call(
        bundle
          ? { method: "claim", id: plan.id, prior: state.receipts.length, bundle }
          : { method: "close", id: plan.id },
      );
      state.receipts.push(issue(release, state, result, bundle));
      await checkedArchive(state.receipts, checks);
      delete state.observation;
    }
    return state;
  }

  // Mixed initial has seven effects. Leave room for expired preparations and the terminal read.
  for (let i = 0; i < 10; i++) {
    const entry = await current();
    const { state, pending } = entry;
    if (online && pending && pending.command !== command) {
      if (command !== "close" || !state || (await time()) < state.agreement.claimEnd)
        throw new ServiceError("OPERATION_PENDING");
    }
    const step = online ? (pending?.step ?? (await next(state))) : null;
    if (step) {
      await execute(entry, step, submit);
      continue;
    }
    if (!state) throw new ServiceError(pending ? "PENDING_CHAIN" : "NOT_FOUND");
    const result = state.receipts.length ? await checkedArchive(state.receipts, checks) : null;
    return {
      run,
      network: pin.network,
      epoch: pin.epoch,
      pin: release.pin,
      source: "observer",
      ...summarize(state, mixed),
      pending: pending?.step.kind ?? null,
      checks: result?.checks ?? null,
      archive: result ? writeArchive(directory, result.archive) : null,
    };
  }
  throw new ServiceError("PROCESSING_FAILED");
}
