// SPDX-License-Identifier: GPL-3.0-only
import type { Execute, FundingRoute, Operation, Store } from "@steed/db";
import { createEngine, derive, digest, releaseDir, type SavedState } from "@steed/engine";
import { type TestnetRelease, testnetHealth, testnetServer } from "@steed/provision";
import type { Receipt } from "@steed/schema";
import { gatewayFundingEffects, testnetRpc } from "@steed/sdk/rpc";
import { createTestnetLedger, type TestnetServer } from "@steed/testnet";
import { createWorker } from "@steed/worker";
import manifest from "../../../circuits/release/manifest.json";
import { buildPlan, initial } from "../../../packages/engine/src/jobs";
import { measurePayments } from "./payments";

export type PaymentScenario = "partial" | "unfiled" | "external-close" | "external-after-claim";
export const separateClose = (scenario: Scenario) =>
  scenario === "external-close" || scenario === "external-after-claim";
export type FlightScenario = "late-dock" | "missing-dock";
export type Scenario = PaymentScenario | FlightScenario;
export const flightWindows = { work: 50, filing: 90 } as const;
export const windows = { work: 120, filing: 60 } as const;
export type Flags = {
  scenario: Scenario;
  stopAfterSubmit: boolean;
  apple: boolean;
  gateway?: FundingRoute;
};
export class CheckFailure extends Error {}
export function check(value: unknown, message: string): asserts value {
  if (!value) throw new CheckFailure(message);
}
// An RPC submission response is not a ledger confirmation. Never print raw
// provider text, authorization entries, diagnostic events or signed envelopes.
export function submissionCode(hash: string, reply?: { hash: string; status: string }) {
  if (!reply) return "NO_RESPONSE";
  if (reply.hash !== hash) return "HASH_MISMATCH";
  switch (reply.status) {
    case "PENDING":
    case "DUPLICATE":
    case "TRY_AGAIN_LATER":
    case "ERROR":
      return reply.status;
    default:
      return "UNKNOWN";
  }
}
export function windowServer() {
  const server = testnetServer();
  const submit = server.sendTransaction.bind(server);
  server.sendTransaction = async (tx) => {
    const hash = Buffer.from(tx.hash()).toString("hex");
    const reply = await submit(tx).catch((error) => {
      console.info(JSON.stringify({ hash, code: submissionCode(hash) }));
      throw error;
    });
    console.info(JSON.stringify({ hash, code: submissionCode(hash, reply) }));
    return reply;
  };
  return server;
}

// Block transaction construction upstream of the relay's signature. A worker
// can swallow a rejected attempt while retrying, so check the counter as well.
export function readOnlyAdoption(rpc: TestnetServer) {
  let blocked = 0;
  const deny = async (): Promise<never> => {
    blocked++;
    throw new CheckFailure("Unexpected service transaction during adoption");
  };
  rpc.getAccount = deny;
  rpc.simulateTransaction = deny;
  rpc.sendTransaction = deny;
  return () => check(blocked === 0, "Unexpected service transaction during adoption");
}

type RunKey = { token: string; key: string };
export async function openCase(store: Store, release: TestnetRelease, flags: Flags, adoption = false) {
  const { scenario, gateway, apple, stopAfterSubmit } = flags;
  const { deployment: pin, authorities, accounts, keys } = release;
  const flight = scenario === "late-dock" || scenario === "missing-dock";
  const timing = flight ? flightWindows : windows;
  const rail = scenario === "unfiled" ? "mpp" : "x402";
  const input = flight
    ? ({ kind: "mission", deviation: true } as const)
    : ({ kind: "payments", rail } as const);
  const rpc = windowServer();
  const reader = testnetRpc(rpc, pin);
  const assets = manifest.policies[input.kind];
  const readAsset = async (entry: { file: string; sha256: string }) => {
    const bytes = await Bun.file(releaseDir + "/" + entry.file).bytes();
    check(digest(bytes) === entry.sha256, "Incorrect proof artifacts");
    return bytes;
  };
  const files = {
    vk: keys[input.kind],
    wasm: await readAsset(assets.wasm),
    zkey: await readAsset(assets.zkey),
  };
  await testnetHealth(release, rpc);
  const state = store.cas<RunKey>("window.session");
  const audit = store.cas<string>("window.broadcast");
  // This is a separate disposable process. Only this job's fund can trigger the stop.
  const send = rpc.sendTransaction.bind(rpc);
  rpc.sendTransaction = async (tx) => {
    const op = tx.operations[0];
    const fund =
      op?.type === "invokeHostFunction" &&
      op.func.type === "hostFunctionTypeInvokeContract" &&
      op.func.invokeContract.functionName.toString() === "fund";
    const hash = Buffer.from(tx.hash()).toString("hex");
    if (fund) {
      check(!(await audit.get("hash")), "Second funding attempt blocked");
      await audit.put("hash", hash);
    }
    const result = await send(tx);
    if (fund && (result.status === "PENDING" || result.status === "DUPLICATE")) {
      check(hash === result.hash, "Funding response mismatch");
      if (stopAfterSubmit) {
        await Bun.write(
          Bun.stdout,
          JSON.stringify({ event: "interrupted-after-submit", hash, scenario }) + "\n",
        );
        process.exit(75);
      }
    }
    return result;
  };
  const checkReadOnly = adoption ? readOnlyAdoption(rpc) : () => {};
  const ledger = createTestnetLedger({
    deployment: pin,
    authorities,
    keys,
    server: rpc,
    sponsor: accounts.sponsor,
    worker: accounts.worker,
    relayer: accounts.relayPayer,
    gateway,
  });
  await ledger.verifyDeployment();
  const engine = createEngine(ledger, {
    payments: flight || adoption ? undefined : measurePayments(store, release, rail, apple),
  });
  // Only the synthetic guest's initial window differs. No client can set a custom deadline.
  const execute: Execute<SavedState, Receipt> = async (context) => {
    if (separateClose(scenario)) {
      check(
        adoption === (context.kind === "close"),
        "Unexpected worker action in the external-close case",
      );
    }
    if (context.kind !== "start") return engine.execute(context);
    check(
      !context.principalId &&
        context.input.kind === input.kind &&
        !context.input.approval &&
        (flight ? context.input.deviation === true && !context.input.rail : context.input.rail === rail),
      "Unexpected owner or mandate",
    );
    const nonce = derive(authorities.secret, "sponsored", context.runId);
    const { plan, id } = buildPlan(ledger, nonce, pin.sponsor, context.input, timing);
    const result = await ledger.perform({
      id,
      history: [],
      calls: [{ action: { method: "fund", plan } }],
      context,
    });
    const state = initial(ledger, id, plan, context.input, result);
    return {
      state,
      finishAt: flight ? null : state.agreement.openedAt + 1,
      closeAt: state.agreement.claimEnd,
    };
  };
  const worker = createWorker({ store, execute });
  let key = await state.get("guest");
  if (!key) {
    check(!adoption, "Missing the original guest");
    key = { token: (await store.createSession()).token, key: crypto.randomUUID() };
    await state.put("guest", key);
  }
  const session = await store.getSession(key.token);
  check(session, "The original local session is unavailable. Do not start a replacement.");
  const actor = session.actor;
  const start = await store.enqueue(actor, { kind: "start", input, key: key.key }, gateway);
  const runId = start.runId;
  // Allow both independent close envelopes to reach their signed time limits.
  // This is only the polling budget. Contract and transaction deadlines are unchanged.
  const deadline = store.now() + timing.work + timing.filing + (separateClose(scenario) ? 300 : 105);
  async function waitFor(op: Operation) {
    while (op.status !== "succeeded") {
      check(op.status !== "failed", "Operation failed · " + (op.error?.code ?? "unknown"));
      check(store.now() < deadline, "Resume the same case");
      if (!(await worker.runOnce(op.operationId))) await Bun.sleep(1100);
      op = await store.getOperation(actor, op.operationId);
    }
  }
  if (adoption) check(start.status === "succeeded", "Missing the original funding operation");
  await waitFor(start);
  const read = async () => {
    const s = (await store.getRun<SavedState>(actor, runId)).state;
    check(s && (flight ? s.mission : s.payment), "Missing case state");
    return s;
  };
  const funded = await read();
  const first = funded.history.find((h) => h.method === "fund")?.confirmed;
  check(first && first.hash === (await audit.get("hash")), "Missing the submitted funding hash");
  if (gateway) {
    const fx = gatewayFundingEffects(
      await rpc.getTransaction(first.hash),
      pin,
      { method: "fund", plan: funded.internal.plan },
      gateway,
    );
    check(fx.hash === first.hash && fx.ledger === first.ledger, "Wrong historical gateway");
  }
  const fetchReceipt = (id: string) => store.getReceipt<Receipt>(id);
  return {
    worker,
    checkReadOnly,
    reader,
    ledger,
    files,
    runId,
    actor,
    key,
    deadline,
    waitFor,
    first,
    read,
    fetchReceipt,
    rpc,
  };
}
