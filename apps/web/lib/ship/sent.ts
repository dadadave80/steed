// What a receipt's link needs and only the browser that sent the trip's transactions has: their hashes, refused ones
// too, and the proof it filed. Kept from the moment each is made, so a reload or a lost answer loses nothing. It never
// holds a key, a salt or a reading.
import type { Trip } from "@steed/sdk/shipment-wire";
import type { Act, Answer, Chain, Landed, Signer, WaybillTerms } from "@steed/sdk/waybill-types";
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

/** The same chain, and this browser keeps what it sends through it for the receipts' links. */
export function noting<C extends Pick<Chain, "send"> & Partial<Pick<Chain, "half">>>(
  chain: C,
  waybillId: (terms: WaybillTerms) => string,
): C {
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
    send(act, by) {
      // Only a true proof is sent this way. A lie goes to recordRefusal, and its proof is not kept.
      if (act.kind === "prove") {
        const { proof, binding, signature } = act;
        keep(act.id, { proof: { proof, binding, signature } });
      }
      return sent(act, by, (given) => chain.send(act, given));
    },
    recordRefusal: (act, by) =>
      sent(act, by, (given) => (chain as unknown as Chain).recordRefusal(act, given)),
    ...(chain.half && {
      half(act: Act, signer: Signer) {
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
