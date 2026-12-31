// What a receipt's link carries after its "#", and the checks a browser runs on it. It never carries a reading.
import { digestLimbs, type ProofBundle, validBundle } from "@steed/prover/signals";
import { grid, recordContext, recordMessage } from "@steed/sdk/waybill";
import { type Filing, WAYBILL_PIN, type Waybill } from "@steed/sdk/waybill-types";
import { Address, Keypair, StrKey, scValToNative, rpc as stellar } from "@stellar/stellar-sdk";

export const RPC_URL = "https://soroban-testnet.stellar.org";

export type LinkedProof = Pick<Filing, "proof" | "binding" | "signature">;
/** proof: null when the link carries none, "damaged" when what it carries cannot be read. */
export type ReceiptLink = { proof: LinkedProof | "damaged" | null; hashes: string[] };

const bytes = (hex: string) =>
  Uint8Array.from({ length: hex.length / 2 }, (_, n) =>
    Number.parseInt(hex.slice(2 * n, 2 * n + 2), 16),
  );
const hex = (raw: Uint8Array) => Array.from(raw, (b) => b.toString(16).padStart(2, "0")).join("");
const pack = (digits: string) =>
  btoa(String.fromCharCode(...bytes(digits)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
/** Null unless the text is the one way to write whole pieces of this many bytes. */
function unpack(text: string, size: number) {
  try {
    const raw = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
    const digits = hex(Uint8Array.from(raw, (c) => c.charCodeAt(0)));
    return raw.length % size === 0 && pack(digits) === text ? digits : null;
  } catch {
    return null;
  }
}

/** The text after the "#": "w1.", the proof with its binding and the logger's signature, ".", the transaction hashes. */
export function encodeReceiptLink(link: {
  proof: LinkedProof | null;
  hashes: readonly string[];
}): string {
  const { proof } = link;
  return `w1.${proof ? pack(proof.proof + proof.binding + proof.signature) : ""}.${pack(link.hashes.join(""))}`;
}
export function decodeReceiptLink(fragment: string): ReceiptLink {
  const text = fragment.replace(/^#/, "");
  if (!text) return { proof: null, hashes: [] };
  const [version, filed = "", listed = ""] = text.split(".");
  const all = unpack(listed, 32) ?? "";
  const hashes = [...new Set(all.match(/.{64}/g) ?? [])].slice(0, 12);
  if (version === "w1" && !filed && text.split(".").length === 3) return { proof: null, hashes };
  const digits = version === "w1" ? unpack(filed, 352) : null;
  if (digits?.length !== 704) return { proof: "damaged", hashes };
  return {
    proof: {
      proof: digits.slice(0, 512),
      binding: digits.slice(512, 576),
      signature: digits.slice(576),
    },
    hashes,
  };
}

/**
 * Whether the link's proof is about this waybill: its record, the two ledger times, the pinned limit and the answer
 * the contract stored. verify runs the proof system itself.
 */
export async function proofFits(
  waybill: Waybill,
  proof: LinkedProof,
  verify: (bundle: ProofBundle) => Promise<boolean>,
): Promise<boolean> {
  const { root, terms } = waybill;
  if (!root) return false;
  const { first, step } = grid(waybill.picked_at, waybill.delivered_at);
  const message = recordMessage(waybill.id, root, first, step);
  const logger = Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(bytes(terms.logger)));
  if (!logger.verify(message, bytes(proof.signature))) return false;
  const number = (digits: string) => BigInt(`0x${digits}`).toString();
  const at = (n: number) => number(proof.proof.slice(64 * n, 64 * n + 64));
  const bundle = {
    policy: "mission",
    // The contract keeps the second half of each pair before the first. The proof system wants them the other way round.
    proof: {
      protocol: "groth16",
      curve: "bn128",
      pi_a: [at(0), at(1), "1"],
      pi_b: [
        [at(3), at(2)],
        [at(5), at(4)],
        ["1", "0"],
      ],
      pi_c: [at(6), at(7), "1"],
    },
    publicSignals: [
      waybill.state === "Cold" ? "1" : "0",
      number(WAYBILL_PIN.policy),
      number(root),
      number(proof.binding),
      ...digestLimbs(recordContext(waybill.id, root, first, step)),
    ],
  };
  return validBundle(bundle) && verify(bundle);
}

/** One transaction that was found on Stellar and is about this waybill. */
export type Seen = {
  hash: string;
  ledger: number;
  at: number;
  landed: boolean;
  act: "open" | "pickup" | "deliver" | "prove" | "refund";
  /** For a proof: the answer it claimed and its binding. */
  claim?: { cold: boolean; binding: string };
};
const acts: readonly string[] = ["open", "pickup", "deliver", "prove", "refund"];

/** Looks up every hash a link lists. A hash is only a claim: one that is not a call about this waybill is left out. */
export async function lookUp(
  id: string,
  hashes: readonly string[],
  server: Pick<stellar.Server, "getTransaction"> = new stellar.Server(RPC_URL),
  contract: string = WAYBILL_PIN.contract,
): Promise<Seen[]> {
  const found = await Promise.all(
    hashes.map(async (hash): Promise<Seen | null> => {
      const tx = await server.getTransaction(hash);
      if (tx.status === "NOT_FOUND") return null;
      const outer = tx.envelopeXdr;
      const envelope = outer.type === "envelopeTypeTxFeeBump" ? outer.feeBump.tx.innerTx : outer;
      if (envelope.type !== "envelopeTypeTx") return null;
      const operations = envelope.v1.tx.operations;
      const body = operations[0]?.body;
      if (operations.length !== 1 || body?.type !== "invokeHostFunction") return null;
      const call = body.invokeHostFunctionOp.hostFunction;
      if (call.type !== "hostFunctionTypeInvokeContract") return null;
      const { contractAddress, functionName, args } = call.invokeContract;
      const act = String(functionName) as Seen["act"];
      if (Address.fromScAddress(contractAddress).toString() !== contract || !acts.includes(act))
        return null;
      const landed = tx.status === "SUCCESS";
      const about = act === "open" ? (landed ? tx.returnValue : undefined) : args[0];
      if (!about || hex(scValToNative(about)) !== id) return null;
      return {
        hash,
        ledger: tx.ledger,
        at: tx.createdAt,
        landed,
        act,
        ...(act === "prove"
          ? { claim: { cold: scValToNative(args[2]!), binding: hex(scValToNative(args[3]!)) } }
          : {}),
      };
    }),
  );
  return found.filter((row) => row !== null).sort((a, b) => a.ledger - b.ledger);
}
