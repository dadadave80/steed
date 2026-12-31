// What a receipt's link needs and only the browser that sent the trip's transactions has: their hashes, refused ones
// too, and the proof it filed. Kept from the moment each is made, so a reload or a lost answer loses nothing. It never
// holds a key, a salt or a reading.
import type { Trip } from "@steed/sdk/shipment-wire";
import type {
  Act,
  Answer,
  Chain,
  Landed,
  Signer,
  Waybill,
  WaybillTerms,
} from "@steed/sdk/waybill-types";
import { WAYBILL_PIN } from "@steed/sdk/waybill-types";
import { TransactionBuilder } from "@stellar/stellar-sdk";
import { encodeReceiptLink, type LinkedProof } from "../../components/ship/receipt-link";
import { asking } from "./asking";
import { EXAMPLE_RECEIPTS } from "./release";
import { change, stored } from "./store";

function keep(id: string, more: { proof?: LinkedProof; hash?: string }) {
  if (!more.proof && !more.hash) return;
  try {
    change(({ receipts }) => {
      const { proof, hashes = [] } = receipts[id] ?? {};
      receipts[id] = {
        proof: more.proof ?? proof,
        hashes: more.hash && !hashes.includes(more.hash) ? [...hashes, more.hash] : hashes,
      };
    });
  } catch {
    // Without it the receipt's link is a shorter one. The trip itself goes on.
  }
}
/** The transaction's hash, before anybody has answered. Undefined for an envelope that is none, as in a fake build. */
function hashOf(envelope: string) {
  try {
    const hash = TransactionBuilder.fromXDR(envelope, WAYBILL_PIN.passphrase).hash();
    return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return undefined;
  }
}

/** Why a call goes no further: nobody was asked for a signature, and nothing was sent. */
type Ended = Exclude<Answer<never>, { kind: "ok" }>;
const barred = { kind: "failed", why: "other" } as const;

/**
 * The same chain, and this browser keeps what it sends through it for the receipts' links. Only the companies of a
 * waybill pay for a call about it or sign one, as the ledger names them: whoever signs a transaction stands in it for
 * everyone to read, and a company that is not on the waybill would tell the ledger that it has to do with it.
 */
export function noting<C extends Pick<Chain, "send" | "read"> & Partial<Pick<Chain, "half">>>(
  chain: C,
  waybillId: (terms: WaybillTerms) => string,
): C {
  /** The terms of every waybill that the ledger has shown here. They never change. */
  const known = new Map<string, WaybillTerms>();
  async function read(ids: readonly string[]): Promise<Answer<(Waybill | null)[]>> {
    const answer = await chain.read(ids);
    if (answer.kind === "ok") for (const w of answer.value) if (w) known.set(w.id, w.terms);
    return answer;
  }
  /** Null when every one of these may act in this call. */
  async function stops(act: Act, signers: readonly Signer[]): Promise<Ended | null> {
    if (act.kind === "open")
      return signers.every((signer) => signer.address === act.terms.sponsor) ? null : barred;
    if (!known.has(act.id)) {
      const found = await read([act.id]);
      if (found.kind !== "ok") return found;
    }
    const terms = known.get(act.id);
    if (!terms) return barred;
    const { sponsor, carrier, giver, receiver } = terms;
    const companies = [sponsor, carrier, giver, receiver];
    return signers.every((signer) => companies.includes(signer.address)) ? null : barred;
  }
  async function sent<By extends { payer: Signer }>(
    act: Act,
    by: By,
    send: (by: By) => Promise<Answer<Landed>>,
  ) {
    asking.about(act);
    const id = act.kind === "open" ? waybillId(act.terms) : act.id;
    const payer: Signer = {
      ...by.payer,
      async transaction(envelope) {
        const signed = await by.payer.transaction(envelope);
        keep(id, { hash: hashOf(signed) });
        return signed;
      },
    };
    const answer = await send({ ...by, payer });
    keep(id, {
      hash:
        answer.kind === "ok" ? answer.value.hash : answer.kind === "silent" ? answer.hash : undefined,
    });
    return answer;
  }
  // Every other question goes to the chain as it is at that moment.
  const own: Partial<Chain> = {
    read,
    async send(act, by) {
      const ended = await stops(act, [by.payer, ...by.signers]);
      if (ended) return ended;
      // Only a true proof is sent this way. A lie goes to recordRefusal, and its proof is not kept.
      if (act.kind === "prove") {
        const { proof, binding, signature } = act;
        keep(act.id, { proof: { proof, binding, signature } });
      }
      return sent(act, by, (given) => chain.send(act, given));
    },
    recordRefusal: async (act, by) =>
      (await stops(act, [by.payer])) ??
      sent(act, by, (given) => (chain as unknown as Chain).recordRefusal(act, given)),
    ...(chain.half && {
      async half(act: Act, signer: Signer) {
        const ended = await stops(act, [signer]);
        if (ended) return ended;
        asking.about(act);
        return (chain as unknown as Chain).half(act, signer);
      },
    }),
  };
  return new Proxy(chain, {
    get: (real, name) => own[name as keyof Chain] ?? Reflect.get(real, name),
  });
}

/**
 * The part of a receipt's link after the "#", or nothing when this browser holds nothing about the trip. accepted: the
 * contract accepted a proof. One it did not accept says more than the ledger does, so it is not handed on. listed: the
 * transactions the link has already.
 */
export function fragmentOf(id: string, accepted: boolean, listed: readonly string[] = []): string {
  const { receipts } = stored();
  // The id may come from a server, and every object has a "constructor".
  const held = Object.hasOwn(receipts, id) ? receipts[id] : undefined;
  if (!held) return "";
  const proof = (accepted && held.proof) || null;
  // A reader looks up twelve. After that many tries the newest count, the accepted proof among them.
  const hashes = [...new Set([...listed, ...held.hashes])].slice(-12);
  return proof || hashes.length ? encodeReceiptLink({ proof, hashes }) : "";
}
/** Whether the contract accepted a proof for a trip with this status. */
export const proven = (status: Trip["status"]) => status === "cold" || status === "warm";
/** The address of a trip's receipt, with all that this browser holds for it. Our own sample's are in release.ts. */
export function receiptHref(id: string, accepted: boolean): string {
  const fragment =
    fragmentOf(id, accepted) || (Object.hasOwn(EXAMPLE_RECEIPTS, id) && EXAMPLE_RECEIPTS[id]);
  return `/waybill/${id}${fragment ? `#${fragment}` : ""}`;
}
