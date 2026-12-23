// SPDX-License-Identifier: GPL-3.0-only
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type ClaimInput, ClientError, createServiceClient, type Operation } from "@steed/api/client";
import { asHex, nativeValue, paymentTicket } from "@steed/chain";
import { digest, releaseDir, releaseKeys } from "@steed/engine";
import type { DeskState, NetworkStatus } from "@steed/engine/desk";
import { validBundle } from "@steed/prover";
import { prove, verifyProof } from "@steed/prover/engine";
import { defaultDirectory, deploymentPin, testnetServer } from "@steed/provision";
import { type Deployment, deployment, proofBundle, type Receipt, TERMS } from "@steed/schema";
import { archiveReceipt, checkArchive } from "@steed/sdk/check";
import {
  confirmedInvocation,
  invocationEffects,
  type LedgerReader,
  testnetRpc,
  transferEffect,
} from "@steed/sdk/rpc";
import { localSettings } from "../../apps/runtime/src/loopback";
import { readPrivateFile, withDirectory, writePrivateFile } from "../../packages/provision/src/files";
import { beginJourney, verifyJourneyFunding } from "../testnet-journey";
import { money, stroops } from "./cases";
import { denied } from "./local";

const usage = `bun --no-env-file scripts/quality/compete.ts <run-name> --confirm-testnet-writes
T03 uses the running loopback Testnet service and one synthetic guest. Each new name authorizes
one 44 Testnet XLM agreement, a 0.01 Testnet XLM x402 report and network fees.
Use the same name, private Testnet directory and ports to resume. Keep the t03 checkpoint private.
The separate refund race runs in scripts/quality/journeys.ts.`;

type Round = {
  revision: number;
  keys: [string, string];
  claim?: ClaimInput;
  result?: { key: string; operation: Operation; conflict: string };
};
type Progress = Parameters<typeof beginJourney>[0]["state"] & { scope: string; rounds: Round[] };
type Client = ReturnType<typeof createServiceClient<DeskState, Receipt>>;
type Offline = {
  reader: LedgerReader;
  send: (url: string, init: RequestInit) => Promise<Response>;
  tick: () => Promise<unknown>;
};

async function race(
  round: Round,
  id: string,
  api: Client,
  ready: (op: Operation) => Promise<Operation>,
) {
  const submit = (key: string) =>
    round.claim ? api.claim(id, round.claim, key) : api.command(id, "repair", key);
  if (!round.result) {
    const [a, b] = round.keys;
    assert.notEqual(a, b);
    const keys = [a, b, a];
    // Drain every response before closing the checkpoint, including when one reply is lost.
    const replies = await Promise.allSettled(keys.map(submit));
    const winner = replies.findIndex((r) => r.status === "fulfilled");
    const outcome = replies[winner];
    for (const [i, reply] of replies.entries()) {
      if (
        reply.status === "rejected" &&
        !(
          reply.reason instanceof ClientError &&
          reply.reason.status === 409 &&
          ["STALE_REVISION", "OPERATION_PENDING", "ALREADY_APPLIED"].includes(reply.reason.detail.code)
        )
      )
        throw reply.reason;
      assert.equal(reply.status === "fulfilled", keys[i] === keys[winner]);
      if (reply.status === "fulfilled" && outcome?.status === "fulfilled")
        assert.equal(reply.value.operationId, outcome.value.operationId);
    }
    const conflict = replies.find((r) => r.status === "rejected");
    assert(outcome?.status === "fulfilled" && conflict);
    const operation = await ready(outcome.value);
    assert.equal(operation.runId, id);
    assert.equal(operation.revision, round.revision + 1);
    round.result = { key: keys[winner]!, operation, conflict: conflict.reason.detail.code };
  }
  // A replay after commitment must read the same transition even with the old If-Match.
  assert.deepEqual(await submit(round.result.key), round.result.operation);
}

async function verifyTransfers(s: DeskState, pin: Deployment, reader: LedgerReader) {
  const { id } = s.agreement;
  const job = await testnetRpc(reader, pin).readJob(id, s.receipts.at(-1)!.confirmed!.ledger);
  assert(job.closed && job.revision === 2 && job.paid === 40_000_000n && job.returned === 0n);
  assert(job.count === 4 && job.mask === 15 && s.payment);
  for (const [index, t] of s.payment.transfers.entries()) {
    assert(t.confirmed && t.index === index && t.ticket === asHex(job.plan.tickets[index]!));
    const tx = await reader.getTransaction(t.confirmed.hash);
    assert(tx.status === "SUCCESS");
    const arg = confirmedInvocation(tx).call.args[3];
    assert(arg?.type === "scvBytes");
    const salt = asHex(nativeValue(arg.toXdr("hex")));
    assert.equal(paymentTicket(id, index, t.recipient, salt), t.ticket);
    const record = invocationEffects(tx, pin, { method: "pay_once", id, index, to: t.recipient, salt });
    assert(
      record.hash === t.confirmed.hash &&
        record.ledger === t.confirmed.ledger &&
        record.closedAt === t.confirmed.closedAt,
    );
    assert(
      transferEffect(record, pin, pin.core, t.recipient, TERMS.beneficiary) > t.confirmed.eventIndex,
    );
  }
}

async function exercise(
  dir: string,
  name: string,
  env: NodeJS.ProcessEnv,
  { origin, apiPort }: ReturnType<typeof localSettings>,
  offline?: Offline,
) {
  const pin = deployment.parse(JSON.parse(readPrivateFile(join(dir, "deployment.json"))));
  const hash = deploymentPin(pin);
  assert(hash === readPrivateFile(join(dir, "deployment.sha256")));
  assert(!env.STEED_TESTNET_PIN || env.STEED_TESTNET_PIN === hash);
  const scope = digest(JSON.stringify([hash, origin, apiPort]));
  const path = join(dir, name);
  const state: Progress = existsSync(path)
    ? JSON.parse(readPrivateFile(path))
    : { keys: {}, scope, rounds: [] };
  assert.equal(scope, state.scope);
  const save = () => writePrivateFile(dir, name, JSON.stringify(state));
  const reader = offline?.reader ?? testnetServer();
  const network = testnetRpc(reader, pin);
  await network.verifyDeployment();
  const vk = releaseKeys().payments;
  const wasm = await Bun.file(join(releaseDir, "payments.wasm")).bytes();
  const zkey = await Bun.file(join(releaseDir, "payments.zkey")).bytes();
  assert(digest(wasm) === pin.payments.programHash && digest(zkey) === pin.payments.provingKeyHash);
  const api = createServiceClient<DeskState, Receipt>({
    fetch: async (path, init) => {
      const headers = new Headers(init?.headers);
      headers.set("origin", origin);
      if (state.cookie && init?.credentials !== "omit") headers.set("cookie", state.cookie);
      const key = headers.get("idempotency-key");
      const round = key && state.rounds.find((r) => r.keys.includes(key));
      if (round) headers.set("if-match", String(round.revision));
      const request = { ...init, headers };
      const url = `http://127.0.0.1:${apiPort}${path}`;
      const reply = await (offline ? offline.send(url, request) : fetch(url, request));
      const cookie = reply.headers.get("set-cookie")?.split(";")[0];
      if (cookie) {
        assert(cookie.startsWith("steed_testnet=") && init?.credentials !== "omit");
        state.cookie = cookie;
        save();
      }
      return reply;
    },
  });
  const tick = offline?.tick ?? (() => Bun.sleep(1500));
  const ready = async (op: Operation) => {
    for (let i = 0; op.status !== "succeeded"; i++) {
      assert(op.status !== "failed" && i < 110);
      await tick();
      if (op.status === "pending" || op.status === "queued") await api.resume(op.runId);
      op = await api.operation(op.operationId);
    }
    return op;
  };
  const status = await api.network<NetworkStatus>();
  assert(status.rails.includes("x402"));
  const { job, original } = await beginJourney({
    api,
    status,
    state,
    save,
    input: { kind: "payments", rail: "x402" },
    pin,
    configured: env.STEED_FUNDING_GATEWAY,
  });
  await ready(job);
  const id = job.runId;
  let view = await api.run(id);
  const started = view.state;
  const funding = started?.history.find((h) => h.method === "fund")?.confirmed;
  assert(funding && started.payment?.rail === "x402");
  const agreement = started.agreement.id;
  verifyJourneyFunding(
    pin,
    agreement,
    await network.readJob(agreement, funding.ledger),
    await reader.getTransaction(funding.hash),
    funding,
    original,
  );
  for (let i = 0; view.state?.stage === "executing"; i++) {
    assert(i < 130);
    await tick();
    view = await api.run(id);
  }
  for (let i = 0; i < 3; i++) {
    let round = state.rounds[i];
    if (!round) {
      const s = view.state;
      assert(s && s.stage === (i === 1 ? "held" : "provable") && s.revision === (i ? 1 : 0));
      money(s, i ? 3 : 0, i === 2 ? 4 : 3);
      round = { revision: view.revision, keys: [crypto.randomUUID(), crypto.randomUUID()] };
      if (i !== 1) {
        assert(s.request);
        const { proof, publicSignals } = proofBundle.parse(await prove(s.request, { vk, wasm, zkey }));
        round.claim = { proof, publicSignals, revision: s.revision };
      }
      state.rounds.push(round);
      save();
    }
    await race(round, id, api, ready);
    save();
    view = await api.run(id);
  }
  const end = view.state;
  assert(view.terminal && end?.stage === "paid" && end.revision === 2 && end.receipts.length === 2);
  money(end, 4, 4, true);
  const report = end.payment?.report;
  assert(report?.status === "confirmed" && report.hash && report.chargedStroops === "100000");
  state.keys.close ??= crypto.randomUUID();
  save();
  for (let i = 0; i < 2; i++)
    await denied(api.command(id, "close", state.keys.close), "ALREADY_APPLIED");
  assert.deepEqual(await api.run(id), view);
  await verifyTransfers(end, pin, reader);
  const archive = await archiveReceipt(await api.receipt(end.receipts[1]!.publicId), api.receipt);
  const checked = await checkArchive(archive, {
    pin,
    proof: async (kind, bundle) => kind === "payments" && validBundle(bundle) && verifyProof(bundle, vk),
    settlement: network.settlement,
  });
  assert(
    checked.proof === "valid" &&
      checked.ledger === "confirmed" &&
      checked.source === "pinned" &&
      checked.economics === "valid" &&
      checked.freshness === "latest",
  );
  const receipts = [...archive.history, archive.receipt];
  assert.equal(receipts.length, 2);
  for (const [i, receipt] of receipts.entries()) {
    const claim = state.rounds[i * 2]!.claim!;
    assert(
      receipt.agreement.id === agreement && receipt.revision === i + 1 && receipt.action === "claim",
    );
    assert.equal(receipt.delta, stroops(i ? 1 : 3));
    assert.deepEqual(receipt.confirmed, end.receipts[i]!.confirmed);
    assert.deepEqual(receipt.proof, {
      policy: "payments",
      proof: claim.proof,
      publicSignals: claim.publicSignals,
    });
  }
  return {
    funding: funding.hash,
    conflicts: state.rounds.map((r) => r.result!.conflict),
    transfers: end.payment!.transfers.map((t) => t.confirmed!.hash),
    claims: receipts.map((r) => ({ delta: r.delta, hash: r.confirmed!.hash, publicId: r.publicId })),
    checked,
  };
}

export async function compete(args: string[], env: NodeJS.ProcessEnv, offline?: Offline) {
  const [run, confirm] = args;
  assert(
    run &&
      /^[a-z][a-z0-9-]{0,35}$/.test(run) &&
      args.length === 2 &&
      confirm === "--confirm-testnet-writes",
    usage,
  );
  const settings = localSettings([confirm], env);
  const dir = env.STEED_TESTNET_DIR ?? defaultDirectory();
  // Reuse the provisioner's owner-only directory checks and crash-released lock.
  // Never open the signing journal. Only read public release files and this guest's checkpoint.
  const result = await withDirectory(dir, (_, path) =>
    exercise(path, `t03-${run}.json`, env, settings, offline).catch((error: unknown) => ({
      error,
    })),
  );
  if ("error" in result) throw result.error;
  return result;
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    console.info(JSON.stringify(await compete(Bun.argv.slice(2), process.env), null, 2));
  } catch (error) {
    console.error(
      error instanceof Error && error.message === usage
        ? usage
        : "T03 stopped. Check the loopback service, deployment, guest session and RPC history. Resume the same run name.",
    );
    process.exitCode = 1;
  } finally {
    process.exit(process.exitCode ?? 0);
  }
}
