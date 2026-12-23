import {
  type Agreement,
  deployment,
  type Kind,
  type ProofBundle,
  publicId,
  type Receipt,
} from "@steed/schema";
import { archiveReceipt, type CheckOptions, checkReceipt, parseReceipt, ReceiptError } from "./check";

export {
  type Action,
  type ChainJob,
  type ChainRow,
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
export * from "./actions";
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
    try {
      const response = await send(`${base.origin}/api/v1/public/${path}`, {
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok || response.redirected || !response.body)
        throw new ReceiptError("NETWORK_UNAVAILABLE");
      const stream = response.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let body = "";
      let size = 0;
      for (;;) {
        const chunk = await stream.read();
        if (chunk.done) break;
        size += chunk.value.length;
        if (size > 64 * 1024) {
          await stream.cancel();
          throw new ReceiptError("INVALID_RECEIPT");
        }
        body += decoder.decode(chunk.value, { stream: true });
      }
      return JSON.parse(body + decoder.decode()) as unknown;
    } catch (e) {
      if (e instanceof ReceiptError) throw e;
      throw new ReceiptError(e instanceof SyntaxError ? "INVALID_RECEIPT" : "NETWORK_UNAVAILABLE");
    }
  };
  const get = async (id: string) => {
    const r = parseReceipt(await read(`receipts/${publicId.parse(id)}/bundle`));
    if (r.publicId !== id) throw new ReceiptError("INVALID_RECEIPT");
    return r;
  };
  return {
    receipt: get,
    archive: async (id: string) => archiveReceipt(await get(id), get),
    deployment: async (epoch = "current") => {
      if (!/^[a-zA-Z0-9:_.-]{1,96}$/.test(epoch) || epoch === "." || epoch === "..")
        throw new TypeError("Invalid epoch");
      const parsed = deployment.safeParse(await read(`deployments/${encodeURIComponent(epoch)}`));
      if (!parsed.success) throw new ReceiptError("DEPLOYMENT_MISMATCH");
      const d = parsed.data;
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
