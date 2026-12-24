// SPDX-License-Identifier: Apache-2.0
import { asHex, jobId, planValue, termsHash } from "@steed/chain";
import { type Deployment, digest, rawDigest, TESTNET, xlm } from "@steed/schema";
import {
  Address,
  Contract,
  Keypair,
  nativeToScVal,
  StrKey,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import type { DispatchAction, PreparedDispatch } from "./dispatch";
import {
  checkPlans,
  type DispatchPin,
  type DispatchSnapshot,
  dispatchReserve,
  input,
  positive,
  u32,
} from "./dispatch-read";
import { dispatchABI } from "./dispatch-spec";
import { LedgerError, requireMatch } from "./pins";

export const limit = 120;
export function proposal(
  release: Deployment,
  pin: DispatchPin,
  s: DispatchSnapshot,
  signer: string,
  a: DispatchAction,
) {
  input(
    StrKey.isValidEd25519PublicKey(signer) &&
      signer === (a.method === "launch" ? s.dispatcher : s.owner),
  );
  const keys = (fields: string) => input(Object.keys(a).sort().join() === fields);
  const call = (method: string, args: Record<string, unknown>) =>
    new Contract(pin.address).call(method, ...dispatchABI.funcArgsToScVals(method, args));
  const empty = xdr.ScVal.scvVoid();
  const generation = s.generation;
  let expiresAt = s.ledgerTime + limit;
  switch (a.method) {
    case "topUp": {
      keys("amount,method");
      const value = positive(a.amount);
      const op = new Contract(release.asset).call(
        "transfer",
        new Address(signer).toScVal(),
        new Address(pin.address).toScVal(),
        nativeToScVal(value, { type: "i128" }),
      );
      return {
        op,
        expected: empty,
        expiresAt,
        summary: `Deposit ${xlm(value)} XLM into ${pin.address}.`,
      };
    }
    case "grant": {
      keys("cap,dispatcher,expected,expiresAt,method,plans");
      input(
        !s.active &&
          a.expected === generation &&
          generation < 0xffff_ffff &&
          Number.isSafeInteger(a.expiresAt) &&
          s.ledgerTime < a.expiresAt &&
          a.expiresAt <= s.ledgerTime + 86400,
      );
      const cap = positive(a.cap);
      checkPlans(release, pin, a.dispatcher, cap, a.plans);
      const op = call("grant", {
        expected: generation,
        dispatcher: a.dispatcher,
        expires_at: BigInt(a.expiresAt),
        cap,
        plans: a.plans.map(planValue),
      });
      expiresAt = Math.min(expiresAt, a.expiresAt);
      const plans = a.plans.map(
        (p, i) =>
          `Slot ${i} · ${xlm(dispatchReserve(p))} XLM · operator ${p.operator} · worker ${p.worker} · terms ${termsHash(jobId(release.core, p.sponsor, p.nonce), p)}`,
      );
      return {
        op,
        expected: xdr.ScVal.scvU32(generation + 1),
        expiresAt,
        summary: [
          `Authorize ${a.dispatcher} for up to ${xlm(cap)} XLM through ${new Date(a.expiresAt * 1000).toISOString()}.`,
          ...plans,
        ].join("\n"),
      };
    }
    case "launch": {
      keys("generation,method,slot");
      const p = s.plans[u32(a.slot)];
      input(a.generation === generation && s.active && p && !(s.used & (1 << a.slot)));
      const value = dispatchReserve(p);
      input(value <= BigInt(s.balance) && value + BigInt(s.committed) <= BigInt(s.cap));
      const id = jobId(release.core, p.sponsor, p.nonce);
      return {
        op: call("launch", { generation, slot: a.slot }),
        expected: xdr.ScVal.scvBytes(rawDigest(id)),
        expiresAt: Math.min(expiresAt, s.expiresAt),
        summary: `Fund slot ${a.slot} with ${xlm(value)} XLM for ${p.operator}. Agreement ${id}.`,
      };
    }
    case "cancel":
      keys("generation,method");
      input(a.generation === generation && s.active);
      return {
        op: call("cancel", { generation }),
        expected: empty,
        expiresAt,
        summary: `Cancel unused slots for generation ${generation}. Funded agreements stay in force.`,
      };
    case "stop":
      keys("id,method");
      input(digest.safeParse(a.id).success);
      return {
        op: call("stop", { id: rawDigest(a.id) }),
        expected: empty,
        expiresAt,
        summary: `Stop future work for ${a.id}. Earned fees remain claimable.`,
      };
    case "withdraw": {
      keys("amount,generation,method");
      const value = positive(a.amount);
      input(!s.active && a.generation === generation && value <= BigInt(s.balance));
      return {
        op: call("withdraw", { generation, amount: value }),
        expected: empty,
        expiresAt,
        summary: `Return ${xlm(value)} XLM to owner ${s.owner}.`,
      };
    }
    default:
      throw new LedgerError("INVALID_INPUT");
  }
}

export function verifyWalletBody(
  originalTx: Transaction,
  prepared: Pick<PreparedDispatch, "signer" | "hash">,
  signedXdr: string,
) {
  const tx = TransactionBuilder.fromXDR(signedXdr, TESTNET);
  input(tx instanceof Transaction && tx.signatures.length === 1 && tx.toXDR() === signedXdr);
  const original = originalTx.toEnvelope();
  const envelope = tx.toEnvelope();
  const signature = tx.signatures[0]!;
  const key = Keypair.fromPublicKey(prepared.signer);
  requireMatch(
    original.type === "envelopeTypeTx" &&
      envelope.type === "envelopeTypeTx" &&
      original.value.tx.equals(envelope.value.tx) &&
      asHex(tx.hash()) === prepared.hash &&
      asHex(signature.hint.value) === asHex(key.signatureHint()) &&
      key.verify(tx.hash(), signature.signature),
  );
  return tx;
}
