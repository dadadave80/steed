import {
  type Agreement,
  deployment,
  type Kind,
  type ProofBundle,
  publicId,
  type Receipt,
} from "@steed/schema";
import { type CheckOptions, checkReceipt, parseReceipt, ReceiptError } from "./check";

export {
  type Action,
  coreABI,
  type JobSpec,
  jobId,
  paymentTicket,
  termsHash,
  toInvocation,
  verifierABI,
} from "@steed/chain";
export {
  type Agreement,
  agreement,
  claimContext,
  type Deployment,
  type EvidenceRef,
  type ProofBundle,
  type Receipt,
  receipt,
  statement,
  TERMS,
  xlm,
} from "@steed/schema";
export * from "./check";

export type Request = (url: string, options: RequestInit) => Promise<Response>;
export function reader(origin: string, send: Request = fetch) {
  const base = new URL(origin);
  if (
    base.origin !== origin ||
    !(
      base.protocol === "https:" ||
      (base.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname))
    )
  )
    throw new TypeError("Provide an HTTPS origin or a loopback development server");
  const read = async (path: string) => {
    const response = await send(base.origin + "/api/v1/public/" + path, {
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) throw new ReceiptError("NETWORK_UNAVAILABLE");
    return response.json();
  };
  const get = async (id: string) => {
    const r = parseReceipt(await read("receipts/" + publicId.parse(id) + "/bundle"));
    if (r.publicId !== id) throw new ReceiptError("INVALID_RECEIPT");
    return r;
  };
  return {
    receipt: get,
    deployment: async (epoch = "current") => {
      if (!/^[a-zA-Z0-9:_.-]{1,96}$/.test(epoch) || epoch === "." || epoch === "..")
        throw new TypeError("Invalid epoch");
      const d = deployment.parse(await read("deployments/" + encodeURIComponent(epoch)));
      if (epoch !== "current" && epoch !== d.epoch) throw new ReceiptError("DEPLOYMENT_MISMATCH");
      return d;
    },
    verify: async (id: string, options: Omit<CheckOptions, "earlier">) =>
      checkReceipt(await get(id), { ...options, earlier: get }),
  };
}
export interface Executor<T> {
  readonly kind: Kind;
  collect: (agreement: Agreement, signal?: AbortSignal) => Promise<T>;
  commit: (
    agreement: Agreement,
    input: T,
  ) => Promise<{ root: string; count: number; attestation: string }>;
}
export interface ProofAdapter<T> {
  prove(input: T, context: string, signal?: AbortSignal): Promise<ProofBundle>;
  verify(receipt: Receipt): Promise<boolean>;
}
