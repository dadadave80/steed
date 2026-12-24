import { type Deployment, type Kind, publicId, type Receipt, xlm } from "@steed/schema";
import {
  archiveReceipt,
  type CheckedReceipt,
  checkReceipt,
  parseArchive,
  parseReceipt,
  type ReceiptArchive,
  type SettlementCheck,
} from "@steed/sdk/check";
import { protectedPreview } from "./mode";

export function sameReceipt(value: unknown, id: string) {
  const r = parseReceipt(value);
  if (r.publicId !== id) throw new Error("Receipt identifier does not match its address");
  return r;
}

// A list entry needs the public summary only. Never pass a private run to the comparison page.
export type ReceiptChoice = {
  agreementId: string;
  kind: Kind;
  r: Pick<Receipt, "publicId" | "revision" | "action" | "outcome">;
};

export function compatible(a: ReceiptChoice, b: ReceiptChoice) {
  return (
    a.r.publicId !== b.r.publicId &&
    (a.agreementId !== b.agreementId || (a.kind === b.kind && a.r.revision !== b.r.revision))
  );
}

/** Input is newest first. A filter starts a fresh pair, with claims preferred over later refunds. */
export function initialPair(rows: ReceiptChoice[]) {
  const flight = rows.find((x) => x.kind === "mission");
  const payment = rows.find((x) => x.kind === "payments");
  if (flight && payment) return [flight.r.publicId, payment.r.publicId];
  if (flight) {
    const claims = rows.filter(({ r }) => r.action === "claim");
    const first = claims[0] ?? flight;
    const other =
      claims.find((x) => compatible(first, x) && first.r.outcome !== x.r.outcome) ??
      claims.find((x) => compatible(first, x)) ??
      rows.find((x) => x.agreementId !== first.agreementId && compatible(first, x)) ??
      rows.find((x) => compatible(first, x));
    return other ? [first.r.publicId, other.r.publicId] : [];
  }
  if (payment) {
    const prior = rows.find(
      (x) =>
        x.agreementId === payment.agreementId &&
        x.r.revision === payment.r.revision - 1 &&
        compatible(payment, x),
    );
    if (prior) return [prior.r.publicId, payment.r.publicId];
    const other = rows.find((x) => compatible(payment, x));
    if (other) return [payment.r.publicId, other.r.publicId];
  }
  return [];
}

export function receiptSelection(visible: ReceiptChoice[], choice: string[] | null) {
  const suggested = initialPair(visible);
  const picked = choice ?? suggested;
  const selected = visible.filter((row) => picked.includes(row.r.publicId));
  const ids = selected.map((x) => x.r.publicId);
  const ready = ids.length === 2;
  const canCompare = suggested.length === 2;
  const option = (entry: ReceiptChoice) => {
    const id = entry.r.publicId;
    const checked = ids.includes(id);
    const blocked = !checked && (ready || !selected.every((other) => compatible(entry, other)));
    return {
      checked,
      blocked,
      next: checked ? ids.filter((i) => i !== id) : blocked ? ids : [...ids, id],
    };
  };
  return { selected, ids, ready, canCompare, option };
}

export function validPairIds(ids: string[]): ids is [string, string] {
  return ids.length === 2 && ids[0] !== ids[1] && ids.every((id) => publicId.safeParse(id).success);
}

export type Revision = Pick<ReceiptArchive, "receipt" | "history"> & { historical: boolean };

type PublicReader = {
  receipt: (id: string) => Promise<unknown>;
  latestReceipt: (id: string) => Promise<unknown>;
};

export async function publicPair(ids: string[], reader: PublicReader) {
  if (!validPairIds(ids)) throw Error("Choose two public receipts");
  const cache = new Map<string, Promise<Receipt>>();
  const read = (id: string) => {
    const known = cache.get(id);
    if (known) return known;
    const pending = reader.receipt(publicId.parse(id)).then((value) => sameReceipt(value, id));
    cache.set(id, pending);
    return pending;
  };
  return Promise.all(
    ids.map(async (id): Promise<Revision> => {
      const receipt = await read(id);
      const { history } = await archiveReceipt(receipt, read);
      let historical = false;
      if (receipt.fees.held !== "0") {
        // An unavailable head cannot establish freshness. Never label a receipt “latest” here.
        const raw = await reader.latestReceipt(id).catch(() => null);
        if (raw) {
          const head = parseReceipt(raw);
          if (
            JSON.stringify(head.agreement) !== JSON.stringify(receipt.agreement) ||
            head.revision < receipt.revision ||
            (head.revision === receipt.revision && JSON.stringify(head) !== JSON.stringify(receipt))
          )
            throw Error("Conflicting receipt history");
          if (head.revision > receipt.revision) {
            const latest = await archiveReceipt(head, read);
            if (!latest.history.some((r) => r.publicId === id))
              throw Error("Conflicting receipt history");
            historical = true;
          }
        }
      }
      return { receipt, history, historical };
    }),
  );
}

export function comparison(ids: string[], data: Revision[]) {
  if (!validPairIds(ids) || data.length !== 2) return null;
  function column(entry: Revision) {
    const { receipt: r, history } = parseArchive({
      format: "steed-receipt-v1",
      receipt: entry.receipt,
      history: entry.history,
    });
    const claim = r.action === "claim" ? r : history[0];
    if (r.fees.paid !== (claim?.fees.paid ?? "0")) throw Error("Missing claim");
    return {
      r,
      kind: r.agreement.kind,
      agreementId: r.agreement.id,
      claim,
      historical: entry.historical,
      history,
    };
  }
  try {
    let a = column(data[0]!);
    let b = column(data[1]!);
    if (a.r.publicId !== ids[0] || b.r.publicId !== ids[1] || !compatible(a, b)) return null;
    const mode = a.kind === b.kind ? a.kind : "mixed";
    const linked = a.agreementId === b.agreementId;
    if ((mode === "mixed" && b.kind === "mission") || (linked && a.r.revision > b.r.revision)) {
      [a, b] = [b, a];
    }
    if (linked) {
      if (!b.history.some((r) => JSON.stringify(r) === JSON.stringify(a.r))) return null;
      a.historical = true;
    }
    const left = a.r.agreement;
    const right = b.r.agreement;
    const sameCore =
      left.network === right.network && left.epoch === right.epoch && left.core === right.core;
    return { a, b, mode, linked, sameCore };
  } catch {
    return null;
  }
}

export type SavedLink = { id: string; path: string };

// Accept only the site's own canonical URLs and rebuild navigation from the
// public ID or the server-provided example path. Never forward pasted URL state.
export function receiptLink(value: string, origin: string, saved: readonly SavedLink[]) {
  const input = value.trim();
  const path = input.startsWith(origin + "/") ? input.slice(origin.length) : input;
  const anchor = ["#check", "#transactions"].find((hash) => path.endsWith(hash)) ?? "";
  const route = path.slice(0, path.length - anchor.length);
  const alias = saved.find((item) => item.path === route);
  const id = alias?.id ?? route.match(/^\/r\/([^/]+)\/?$/)?.[1] ?? input;
  // Never put a pasted Stellar secret in a public lookup URL.
  if (!publicId.safeParse(id).success || /^S[A-Z2-7]{55}$/i.test(id)) return null;
  const sample = alias ?? saved.find((item) => item.id === id);
  return { id, href: (sample?.path ?? "/r/" + id) + anchor, saved: !!sample };
}

export function receiptId(value: string, origin: string, saved: readonly SavedLink[] = []) {
  return receiptLink(value, origin, saved)?.id ?? null;
}
type Reserves = Pick<Receipt, "fees" | "principal">;

export function returnedAmount({ fees, principal }: Reserves) {
  return (BigInt(fees.refunded) + BigInt(principal?.refunded ?? "0")).toString();
}

export function returnBreakdown({ fees, principal }: Reserves) {
  const part = principal ? xlm(principal.refunded) + " XLM in principal and " : "";
  return part + xlm(fees.refunded) + " XLM in provider fees";
}

export function describe(r: Receipt) {
  const mission = r.agreement.kind === "mission";
  const local = r.agreement.network === "local";
  const closed = r.action === "close";
  const held = r.fees.held !== "0";
  const amount = closed ? returnedAmount(r) : held ? r.fees.held : r.fees.paid;
  const status = closed ? "returned" : held ? "held" : "paid";
  const source = r.agreement.source;
  const sourceName =
    source === "simulator"
      ? closed
        ? "Simulator and receiving dock"
        : "Signed simulation"
      : source === "observer"
        ? "Independent observer"
        : "Contract record";
  const detail = closed
    ? r.previous
      ? "The claim window expired. Closing the agreement required no new proof."
      : mission
        ? "No delivery proof is recorded. This refund does not establish whether a handoff took place."
        : "No provider proof is recorded. The refund alone does not establish which stipends were paid."
    : source === "simulator"
      ? "The simulator and receiving dock sign the same flight record. The proof checks its 16 samples against the agreed corridor. We rely on the signers for the record’s accuracy. It cannot establish that a real aircraft flew."
      : source === "contract"
        ? "The payment contract records a transfer as it moves the funds. The proof counts distinct matches against the four agreed tickets. It does not examine invoice rows."
        : "A designated observer signs its reading of standard Stellar payments. The proof relies on that observer to report the ledger accurately.";
  const explanation = closed
    ? r.principal
      ? "The sponsor recovered " + returnBreakdown(r) + " at close."
      : r.previous
        ? "The claim window closed. The sponsor recovered the unused reserve."
        : "The claim window closed without a recorded fee claim."
    : mission
      ? held
        ? "The simulated handoff earned 75 XLM. At least one flight sample fell outside the corridor."
        : "The simulated handoff earned 75 XLM. All 16 samples passed the corridor check for the 25 XLM bonus."
      : held
        ? r.outcome + " of 4 obligations matched distinct transfers."
        : "All four obligations matched distinct transfers.";
  return {
    mission,
    local,
    closed,
    held,
    source,
    sourceName,
    detail,
    amount,
    status,
    explanation,
    title: mission ? "Delivery" : "Disbursement",
    network: local ? "Local rehearsal" : "Stellar Testnet",
    heading: xlm(amount) + " XLM " + status,
  };
}

export type Review = { result: CheckedReceipt; checkedAt: number };
export async function review(
  r: Receipt,
  pin: Deployment,
  history: Receipt[],
  signal: AbortSignal,
  online = true,
): Promise<Review> {
  const { verifyInWorker } = await import("@steed/prover-worker");
  const { validBundle } = await import("@steed/prover/signals");
  const settlement: SettlementCheck = async (item, expected) => {
    if (signal.aborted || !online) return { result: "unavailable" };
    const { testnetRpc } = await import("@steed/sdk/rpc");
    const service = testnetRpc("https://soroban-testnet.stellar.org", expected);
    return service.settlement(item, expected);
  };
  const result = await checkReceipt(r, {
    pin,
    proof: async (kind, bundle, keyHash) =>
      pin[kind].keyHash === keyHash &&
      validBundle(bundle) &&
      verifyInWorker(bundle, {
        manifestSha256: process.env.NEXT_PUBLIC_PROOFS_HASH!,
        protectedPreview: protectedPreview(),
        signal,
      }),
    earlier: async (id) => history.find((previous) => previous.publicId === id),
    settlement,
  });
  return { result, checkedAt: Math.floor(Date.now() / 1000) };
}
export function saveFile(value: unknown, stem: string) {
  const file = new Blob([JSON.stringify(value, null, 2) + "\n"], { type: "application/json" });
  const target = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = target;
  link.download = "steed-" + stem + ".json";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(target), 30000);
}
