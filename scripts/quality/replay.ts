import assert from "node:assert/strict";
import { join } from "node:path";
import {
  asField,
  asHex,
  type ChainRow,
  keyArg,
  nativeValue,
  setupArg,
  toInvocation,
} from "@steed/chain";
import { type Ledger, root, type SavedState } from "@steed/engine";
import type { Receipt } from "@steed/schema";

// Reconstruct from the durable, private invocation log. Read balances directly from the native
// Stellar asset contract and each immutable receipt from storage, independently of the desk view.
export async function reconcile(ledger: Ledger, saved: SavedState, revisions: Receipt[]) {
  const { deployment: d, authorities, keys } = ledger;
  assert.equal(d.network, "local");
  const { calls } = saved.internal;
  const { id } = saved.agreement;
  assert.deepEqual(
    calls.map((c) => c.method),
    saved.history.map((entry) => entry.method),
  );
  const input = {
    network: d.networkId,
    core: d.core,
    asset: d.asset,
    accounts: [d.sponsor, d.payee, ...authorities.recipients, d.worker],
    mission: { id: d.mission.verifier, key: keyArg(keys.mission).toXDR("hex") },
    payments: { id: d.payments.verifier, key: keyArg(keys.payments).toXDR("hex") },
    config: setupArg({
      asset: d.asset,
      flight: d.mission.verifier,
      payments: d.payments.verifier,
      sensor: d.sensor,
      dock: d.dock,
      observer: d.observer,
    }).toXDR("hex"),
    calls: [
      ...calls,
      ...revisions.map(({ revision }) => ({
        ...toInvocation({ method: "receipt", id, revision }),
        at: saved.agreement.claimEnd,
      })),
    ],
  };
  const child = Bun.spawn([join(root, "target/debug/steed-host")], {
    cwd: root,
    env: {},
    stdin: new Response(JSON.stringify(input)),
    stdout: "pipe",
    stderr: "ignore",
    timeout: 15_000,
  });
  const [code, raw] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  assert.equal(code, 0);
  const result: { results: { value: string }[]; balances: string[]; escrow: string } = JSON.parse(raw);
  assert.equal(result.results.length, input.calls.length);
  assert.equal(result.escrow, "0");
  // tools/host seeds 1000 XLM for the sponsor and 2 XLM for every other account.
  const operator = BigInt(saved.fees.paid);
  const principal = BigInt(saved.principal?.paid ?? 0);
  const initial = 20_000_000n;
  const count = saved.payment?.transfers.length ?? 0;
  assert.deepEqual(
    result.balances,
    [
      10_000_000_000n - operator - principal,
      initial + operator,
      ...authorities.recipients.map((_, i) => initial + (i < count ? 100_000_000n : 0n)),
      initial,
    ].map(String),
  );
  for (const [i, r] of revisions.entries()) {
    const row = nativeValue(result.results[calls.length + i]!.value) as ChainRow;
    assert.equal(row.revision, r.revision);
    assert.equal(row.at, BigInt(r.settledAt));
    assert.equal(asHex(row.context), r.context);
    assert.equal(row.paid, BigInt(r.fees.paid));
    assert.equal(row.delta, BigInt(r.delta));
    assert.equal(row.refunded, BigInt(r.fees.refunded));
    assert.equal(row.principal, BigInt(r.principal?.paid ?? 0));
    assert.equal(row.principal_back, BigInt(r.principal?.refunded ?? 0));
    assert.equal(row.outcome, r.outcome ?? 0);
    assert.equal(row.closed, i === revisions.length - 1);
    if (r.evidence) {
      assert.equal(row.count, r.evidence.count);
      assert.equal(asField(row.root), r.evidence.root);
    }
  }
}
