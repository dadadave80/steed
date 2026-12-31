// A stop's signed count and its problem reports: one format, the protocol's stop report. It moves no money.
import { orderHash, parseReport, type ReportFields, reportText } from "@steed/sdk/shipment";
import type { Report, Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { Answer, Chain, Signer, Waybill } from "@steed/sdk/waybill-types";
import { agreed, NOT_THE_LEDGER } from "./agreed";
import { forPress, StopFault } from "./private/stop";
import { pressFault } from "./private/words";
import type { Session } from "./session";
import { type ShipApi, ShipFault } from "./types";
import { answerWords } from "./words";

export type Entry = { how: ReportFields["condition"]; counted: number; note: string };
/** The form as it stands. how: null until somebody has said how the box is. */
export type Asked = Omit<Entry, "how"> & { how: Entry["how"] | null };

export const validCount = (n: number) => Number.isInteger(n) && n >= 0 && n <= 4294967295;
/** The answer once it is whole. Before that there is nothing to sign. */
export const answered = (asked: Asked): Entry | null =>
  asked.how && validCount(asked.counted) ? { ...asked, how: asked.how } : null;

export type ReportInput = {
  trip: Pick<Trip, "waybillId" | "receiver">;
  /** The signer's address. */
  stop: string;
  expected: number;
  entry: Entry;
  time: number;
};

/** The note goes with the report only when the count is short or the box is not intact. */
export const needsNote = (expected: number, entry: Asked) =>
  !!entry.how && (entry.how !== "intact" || entry.counted < expected);

const noteOf = (expected: number, entry: Entry) => (needsNote(expected, entry) ? entry.note.trim() : "");

/** The ten lines the wallet shows and the stop signs. */
export function draftReport({ trip, stop, expected, entry, time }: ReportInput): string {
  const note = noteOf(expected, entry);
  return reportText({
    waybill: trip.waybillId ?? "",
    stop,
    role: trip.receiver?.address === stop ? "receiver" : "giver",
    expected,
    counted: entry.counted,
    condition: entry.how,
    note: note ? orderHash(new TextEncoder().encode(note)) : "0".repeat(64),
    time,
  });
}

/**
 * The count this company saved for a trip. A refusal is a report, not a count, and so is anything filed before the box
 * was signed for.
 */
export const countFiled = (
  reports: Report[],
  { waybillId, deliveredAt }: Pick<Trip, "waybillId" | "deliveredAt">,
  address: string,
) =>
  deliveredAt === null
    ? undefined
    : reports.findLast(
        (r) =>
          r.waybillId === waybillId &&
          r.signer.address === address &&
          r.createdAt >= deliveredAt &&
          parseReport(r.text)?.condition !== "refused",
      );

class NotSigned extends Error {
  /** why: the wallet's two lines, when the wallet is the cause. */
  constructor(readonly why: readonly [string, string] | null) {
    super("Nothing was signed.");
  }
}
/** The ledger's waybill is not the trip on the screen, so no key signs. */
export class NotTheLedger extends Error {
  constructor() {
    super(NOT_THE_LEDGER);
  }
}

/** A trip as the screen shows it, beside the waybill that the ledger holds for it. */
export type OnLedger = Pick<Session, "waybillId"> & {
  trip: Trip;
  /** The shipper's address on the screen. */
  sponsor: string;
  own: ReturnType<Session["own"]>;
  w: Waybill;
};
/** Reads a trip's waybill. The server only says which one it is. Throws NotTheLedger when there is none. */
export async function onLedger(
  { chain, waybillId, own }: Pick<Session, "chain" | "waybillId" | "own">,
  /** The shipment that the page asked for. */
  id: string,
  shipment: Pick<Shipment, "shipmentId" | "goods" | "shipper">,
  trip: Trip,
): Promise<Answer<OnLedger>> {
  if (!trip.waybillId) throw new NotTheLedger();
  const read = await chain.read([trip.waybillId]);
  if (read.kind !== "ok") return read;
  const w = read.value[0];
  if (!w) throw new NotTheLedger();
  const value = {
    trip,
    sponsor: shipment.shipper.address,
    waybillId,
    own: own(id, shipment, trip),
    w,
  };
  return { kind: "ok", value };
}
/** Every signature of a stop comes after this: the ledger's terms are this trip, and the key is the company it acts as. */
function mustAgree(
  { trip, sponsor, waybillId, own, w }: OnLedger,
  as: "receiver" | "giver",
  signer: Signer,
) {
  if (agreed(trip, sponsor, w, waybillId, { ...own, signs: { [as]: signer.address } }))
    throw new NotTheLedger();
}

/** The receiver signs for the box, which pays the carrier. A box already signed for is not signed for again. */
export async function deliverBox(
  chain: Pick<Chain, "read" | "send">,
  ledger: OnLedger,
  signer: Signer,
): Promise<Answer<null>> {
  mustAgree(ledger, "receiver", signer);
  const { w } = ledger;
  if (w.delivered_at > 0) return { kind: "ok", value: null };
  if (w.state !== "Moving") return { kind: "failed", why: "other" };
  const payer = await forPress(signer);
  const sent = await chain.send({ kind: "deliver", id: w.id }, { payer, signers: [] });
  if (sent.kind === "ok") return { kind: "ok", value: null };
  // It may have landed all the same. The ledger says.
  const after = await chain.read([w.id]);
  return after.kind === "ok" && after.value[0]?.delivered_at ? { kind: "ok", value: null } : sent;
}

/** Signs the report and sends it. Nothing here calls the contract. */
export async function fileReport({
  api,
  shipmentId,
  signer,
  ledger,
  expected,
  entry,
  time,
}: Omit<ReportInput, "stop" | "trip"> & {
  api: ShipApi;
  shipmentId: string;
  signer: Signer;
  ledger: OnLedger;
}): Promise<Report> {
  const { trip } = ledger;
  mustAgree(ledger, trip.receiver?.address === signer.address ? "receiver" : "giver", signer);
  const text = draftReport({ trip, stop: signer.address, expected, entry, time });
  const by = await forPress(signer);
  const signature = await by.message(text).catch(async (error: unknown) => {
    // The wallet's code is large, so the page loads it only when a wallet has something to say.
    const { walletWords } = await import("./wallet");
    throw new NotSigned(walletWords(error));
  });
  return api.report(shipmentId, { text, signature, note: noteOf(expected, entry) });
}

/** what: the sign screen calls it a count, the report screen a report. */
export function unsavedWords(error: unknown, what: "count" | "report"): string {
  if (error instanceof NotTheLedger) return error.message;
  if (error instanceof StopFault) return pressFault[error.kind].join(" ");
  if (error instanceof NotSigned) {
    const words = error.why?.join(" ") ?? answerWords({ kind: "failed", why: "wallet" });
    if (what === "report") return words;
    // The delivery may already have been sent, so only the count is said not to be signed.
    return `${words.replace(/ ?Nothing was (sent|signed)\./, "")} Your count was not signed.`;
  }
  if (!(error instanceof ShipFault)) return "Needs a connection";
  if (error.status === 422)
    return what === "count"
      ? "The count did not check, so it was not saved. Sign it again."
      : "The report did not check, so it was not saved. Nothing else changed.";
  if (error.status === 429) return "You have filed 4 reports on this trip. That is the limit.";
  if (error.status === 403) return "Only the two stops on this trip can report on it.";
  if (error.code === "SOURCE_MISMATCH")
    return "This trip changed. Load the page again. Nothing was saved.";
  if (error.code === "PENDING_CHAIN") return "Stellar did not answer, so nothing was saved. Try again.";
  return error.message;
}

/**
 * The report's time is this device's clock, and the server refuses one that is 10 minutes off. So the clock is
 * checked against the ledger before anything is signed. Null when it is right.
 */
export async function clockFault(time: Chain["time"], device: number, what: "count" | "report") {
  const ledger = await time();
  if (ledger.kind !== "ok") return answerWords(ledger);
  return Math.abs(device - ledger.value.at) > 600
    ? `Your clock is more than 10 minutes off. Set it, then sign the ${what} again.`
    : null;
}

export type Signed =
  /** Nothing was signed. */
  | { step: "stopped"; words: string }
  /** The delivery did not land, or Stellar has not said that it did. */
  | { step: "undelivered"; words: string }
  /** The box is signed for and the carrier is paid. The count is not saved. */
  | { step: "unsaved"; words: string }
  | { step: "done" };

/** One press: the clock, then the delivery, which pays the carrier, then the count. */
export async function signForBox({
  chainTime,
  device,
  deliver,
  file,
}: {
  chainTime: Chain["time"];
  device: number;
  deliver(): Promise<Answer<unknown>>;
  file(): Promise<unknown>;
}): Promise<Signed> {
  const off = await clockFault(chainTime, device, "count");
  if (off) return { step: "stopped", words: off };
  let answer: Answer<unknown>;
  try {
    answer = await deliver();
  } catch (error) {
    if (error instanceof NotTheLedger) return { step: "stopped", words: error.message };
    if (error instanceof StopFault) return { step: "stopped", words: pressFault[error.kind].join(" ") };
    throw error;
  }
  if (answer.kind !== "ok") return { step: "undelivered", words: answerWords(answer) };
  try {
    await file();
  } catch (error) {
    return { step: "unsaved", words: unsavedWords(error, "count") };
  }
  return { step: "done" };
}
