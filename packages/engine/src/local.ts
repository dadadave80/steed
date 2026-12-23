import { resolve } from "node:path";
import {
  asHex,
  type ChainJob,
  type ChainRow,
  keyArg,
  nativeValue,
  setupArg,
  toInvocation,
} from "@steed/chain";
import { type ErrorCode, ServiceError } from "@steed/db";
import type { Ledger } from "./ledger";
import { directorySecret, localRelease, root } from "./releases";

const errors: Record<number, ErrorCode> = {
  1: "NOT_FOUND",
  2: "BAD_REQUEST",
  3: "ALREADY_APPLIED",
  4: "EXPIRED",
  5: "REVOKED",
  6: "EVIDENCE_INCOMPLETE",
  7: "UNTRUSTED_EVIDENCE",
  8: "INVALID_PROOF",
  9: "STALE_REVISION",
  10: "ALREADY_APPLIED",
  11: "BAD_REQUEST",
  12: "SOURCE_MISMATCH",
  13: "NOT_AUTHORIZED",
  14: "ALREADY_APPLIED",
};
type Output =
  | { results: { value: string; cpu: number; memory: number }[]; balances: string[]; escrow: string }
  | { error: number };

async function replay(input: object) {
  const child = Bun.spawn([resolve(root, "target/debug/steed-host")], {
    cwd: root,
    env: {},
    stdin: new Response(JSON.stringify(input)),
    stdout: "pipe",
    stderr: "ignore",
    timeout: 15000,
  });
  const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (code !== 0) throw new ServiceError("PROCESSING_FAILED");
  const result = JSON.parse(output) as Output;
  if ("error" in result) throw new ServiceError(errors[result.error] ?? "UNTRUSTED_EVIDENCE");
  return result;
}
/** No key for Testnet and no network operations are used for a local rehearsal. */
export function localLedger(secret: Uint8Array = directorySecret()): Ledger {
  const release = localRelease(secret);
  const { deployment: d, authorities, keys } = release;
  const config = setupArg({
    asset: d.asset,
    flight: d.mission.verifier,
    payments: d.payments.verifier,
    sensor: d.sensor,
    dock: d.dock,
    observer: d.observer,
  }).toXDR("hex");
  const base = {
    network: d.networkId,
    core: d.core,
    asset: d.asset,
    config,
    mission: { id: d.mission.verifier, key: keyArg(keys.mission).toXDR("hex") },
    payments: { id: d.payments.verifier, key: keyArg(keys.payments).toXDR("hex") },
    accounts: [d.sponsor, d.payee, ...authorities.recipients, d.worker],
  };
  return {
    ...release,
    async simulateRepeat(r, history, now) {
      const index = history.findLastIndex((item) => item.method === "claim");
      if (
        index < 0 ||
        history.length > 23 ||
        !r.proof ||
        r.agreement.network !== "local" ||
        now < history.at(-1)!.at
      )
        throw new ServiceError("UNTRUSTED_EVIDENCE");
      const claim = toInvocation({
        method: "claim",
        id: r.agreement.id,
        prior: r.revision - 1,
        bundle: r.proof,
      });
      // First validate the entire prefix. Otherwise an earlier failing call might be
      // mistaken for the appended claim's Stale error in the fail-fast Rust host.
      const accepted = await replay({
        ...base,
        calls: [...history, { ...toInvocation({ method: "get", id: r.agreement.id }), at: now }],
      });
      const row = nativeValue(accepted.results[index]!.value) as ChainRow;
      const job = nativeValue(accepted.results.at(-1)!.value) as ChainJob;
      if (
        accepted.results.length !== history.length + 1 ||
        row.revision !== r.revision ||
        job.revision !== r.revision ||
        row.paid !== BigInt(r.fees.paid) ||
        row.paid !== job.paid ||
        row.delta !== BigInt(r.delta) ||
        asHex(row.context) !== r.context ||
        row.at !== BigInt(r.settledAt) ||
        row.outcome !== r.outcome
      )
        throw new ServiceError("UNTRUSTED_EVIDENCE");
      try {
        await replay({ ...base, calls: [...history, { ...claim, at: now }] });
      } catch (error) {
        if (error instanceof ServiceError && error.code === "STALE_REVISION")
          return { error: 9, ledger: null };
        throw error;
      }
      throw new ServiceError("UNTRUSTED_EVIDENCE");
    },
    async perform({ id, history, calls, context }) {
      const at = context.now;
      const incoming = calls.map(({ action }) => ({ ...toInvocation(action), at }));
      const updated = [...history, ...incoming];
      const result = await replay({
        ...base,
        calls: [...updated, { ...toInvocation({ method: "get", id }), at }],
      });
      if (result.results.length !== updated.length + 1) throw new ServiceError("PROCESSING_FAILED");
      const effects = incoming.map(({ method }, i) => {
        const out = result.results[history.length + i]!;
        if (method === "fund" && asHex(nativeValue(out.value)) !== id)
          throw new ServiceError("SOURCE_MISMATCH");
        return { method, cpu: out.cpu, memory: out.memory, confirmed: null };
      });
      const job = nativeValue(result.results.at(-1)!.value) as ChainJob;
      const last = updated.at(-1)?.method;
      const row =
        incoming.length > 0 && (last === "claim" || last === "close")
          ? (nativeValue(result.results.at(-2)!.value) as ChainRow)
          : undefined;
      const left = job.closed
        ? 0n
        : (job.plan.source === 1 ? 100n : 4n) * 10_000_000n -
          job.paid +
          (job.plan.source === 2 ? BigInt(4 - job.count) * 100_000_000n : 0n);
      if (result.escrow !== String(left) || result.balances[1] !== String(job.paid + 20_000_000n))
        throw new ServiceError("PROCESSING_FAILED");
      if (job.plan.source === 2) {
        for (let i = 0; i < 4; i++)
          if (result.balances[2 + i] !== (job.mask & (1 << i) ? "120000000" : "20000000"))
            throw new ServiceError("PROCESSING_FAILED");
      }
      return { job, row, history: updated, effects };
    },
  };
}
