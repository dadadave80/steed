import assert from "node:assert/strict";
import { ServiceError } from "@steed/db";
import type { SavedState } from "@steed/engine";
import type { DeskState } from "@steed/engine/desk";
import { validBundle } from "@steed/prover";
import { verifyProof } from "@steed/prover/engine";
import type { Receipt } from "@steed/schema";
import { archiveReceipt, checkArchive, parseReceipt, ReceiptError } from "@steed/sdk/check";
import type { Device, Host } from "./local";
import { reconcile } from "./replay";

const deny =
  /"(?:internal|sessionId|runId|workspaceId|userId|reference|witness|request|samples?|deviation|policySalt|evidenceSalt|x|y|recipients?|tickets?|records|ticketCommitments|signature|sensorSignature|dockSignature|sensorKey|dockKey|csrfToken|steps|mandate|transfers|report|assessment)"\s*:/i;

// Scan actual session-specific values as well as field names, including other guests' canaries.
// Neither the original payloads nor the values being sought belong in the diagnostic report.
export class ReceiptAudit {
  private sensitive = new Set<string>();
  private outputs: string[] = [];
  private snapshots = new Map<string, string>();
  archives = 0;
  responses = 0;
  verifiedProofs = 0;

  constructor(private host: Host) {}

  protect(...values: (string | undefined)[]) {
    for (const value of values) if (value) this.sensitive.add(value);
  }
  track(s: DeskState) {
    assert(!("internal" in s));
    const w = s.request?.witness;
    this.protect(s.reference, w?.policySalt, s.mission?.sensorSignature, s.mission?.dockSignature);
    if (w?.policy === "mission") this.protect(w.evidenceSalt, JSON.stringify(w.samples));
    if (w?.policy === "payments") this.protect(...w.tickets, ...w.records);
    if (s.payment) {
      this.protect(...s.payment.mandate.ticketCommitments);
      for (const t of s.payment.transfers) this.protect(t.recipient, t.ticket);
    }
  }
  async deniedRunId(runId: string) {
    const response = await this.host.request(`/api/v1/public/receipts/${runId}/bundle`);
    assert.equal(response.status, 404);
    assert(!response.headers.has("set-cookie"));
    const text = await response.text();
    this.outputs.push(text, JSON.stringify(Object.fromEntries(response.headers)));
    this.responses++;
    assert.deepEqual(JSON.parse(text), { error: new ServiceError("NOT_FOUND").asFailure() });
  }

  private async get(id: string, suffix: "" | "/bundle" | "/latest") {
    const response = await this.host.request(`/api/v1/public/receipts/${id}${suffix}`);
    assert.equal(response.status, 200);
    assert(!response.headers.has("set-cookie") && !response.headers.has("x-csrf-token"));
    const text = await response.text();
    this.outputs.push(text, JSON.stringify(Object.fromEntries(response.headers)));
    this.responses++;
    return JSON.parse(text) as unknown;
  }
  async snapshot(id: string): Promise<Receipt> {
    const raw = await this.get(id, "/bundle");
    const r = parseReceipt(raw);
    assert.deepEqual(raw, r);
    assert.equal(r.confirmed, null);
    assert.equal(r.publicId, id);
    const previous = this.snapshots.get(id);
    if (previous) assert(previous === JSON.stringify(raw), "Public revision changed");
    else this.snapshots.set(id, JSON.stringify(r));
    return r;
  }
  async inspect(state: DeskState, device: Device, runId: string) {
    this.track(state);
    const { receipts, agreement } = state;
    assert(receipts.length > 0 && receipts.length === state.revision);
    const last = await this.snapshot(receipts.at(-1)!.publicId);
    assert.deepEqual(last.agreement, agreement);
    assert.deepEqual(last.fees, state.fees);
    assert.deepEqual(last.principal, state.principal);
    assert.equal(last.revision, receipts.length);
    const archive = await archiveReceipt(last, (id) => this.snapshot(id));
    const serialized = JSON.stringify(archive);
    this.outputs.push(serialized);
    const chain = [...archive.history].reverse().concat(last);
    const { store, ledger } = this.host.live;
    const session = await device.auditSession(store);
    this.protect(session.token, session.actor.sessionId);
    const saved = await store.getRun<SavedState>(session.actor, runId);
    assert(saved.terminal && saved.state);
    const { internal, ...projected } = saved.state;
    this.protect(internal.plan.nonce);
    assert.deepEqual(projected, state);
    await reconcile(ledger, saved.state, chain);
    for (const [i, r] of chain.entries()) {
      const { proof: _, ...summary } = r;
      assert.deepEqual(await this.get(r.publicId, ""), summary);
      assert.deepEqual(await this.get(r.publicId, "/latest"), last);
      for (const [key, value] of Object.entries(receipts[i]!))
        assert.deepEqual(r[key as keyof Receipt], value);
      assert.equal(r.revision, i + 1);
      assert.equal(r.previous, chain[i - 1]?.publicId ?? null);
      if (r.action === "close") {
        assert(!r.proof && !r.evidence && r.delta === "0");
        assert.equal(r.settledAt, agreement.claimEnd);
      } else assert(r.proof && r.evidence && r.settledAt < agreement.claimEnd);
    }
    // Treat the exported file as the sole receipt source. Only trusted local release keys are used.
    const { deployment: pin, keys } = this.host.live.ledger;
    const result = await checkArchive(JSON.parse(serialized), {
      pin,
      proof: async (kind, bundle, hash) => {
        if (pin[kind].keyHash !== hash || !validBundle(bundle)) return false;
        const verified = await verifyProof(bundle, keys[kind]);
        if (verified) this.verifiedProofs++;
        return verified;
      },
    });
    assert.deepEqual(result, {
      source: "pinned",
      economics: "valid",
      ledger: "local",
      freshness: "unknown",
      proof: chain.some((r) => r.proof) ? "valid" : "not-required",
    });
    const changed = structuredClone(archive);
    changed.receipt.fees.paid = String(BigInt(last.fees.paid) + 1n);
    await assert.rejects(checkArchive(changed, { pin }), ReceiptError);
    if (last.previous) {
      const incomplete = await checkArchive(last, { pin });
      assert.equal(incomplete.economics, "incomplete");
    }
    this.archives++;
  }

  check(text: string) {
    assert(!deny.test(text), "Private field exposed in public data");
    for (const value of this.sensitive)
      assert(!text.includes(value), "Private value exposed in public data");
  }

  async afterPurge() {
    for (const id of this.snapshots.keys()) await this.snapshot(id);
    for (const text of this.outputs) this.check(text);
    return {
      publicRevisions: this.snapshots.size,
      publicResponses: this.responses,
      exportedArchives: this.archives,
      independentlyVerifiedProofs: this.verifiedProofs,
      distinctCanaries: this.sensitive.size,
    };
  }
}
