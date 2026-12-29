// A stop's signed count and its problem reports: one format, the protocol's stop report. It moves no money.
import { orderHash, parseReport, type ReportFields, reportText } from "@steed/sdk/shipment";
import type { Report, Trip } from "@steed/sdk/shipment-wire";
import type { Answer, Chain, Signer } from "@steed/sdk/waybill-types";
import { type ShipApi, ShipFault } from "./types";
import { answerWords } from "./words";

export type Entry = { how: ReportFields["condition"]; counted: number; note: string };

export type ReportInput = {
  trip: Pick<Trip, "waybillId" | "receiver">;
  /** The signer's address. */
  stop: string;
  expected: number;
  entry: Entry;
  time: number;
};

/** The note goes with the report only when the count is short or the box is not intact. */
export const needsNote = (expected: number, entry: Entry) =>
  entry.how !== "intact" || entry.counted < expected;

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

class NotSigned extends Error {}

/** Signs the report and sends it. Nothing here calls the contract. */
export async function fileReport({
  api,
  shipmentId,
  signer,
  trip,
  expected,
  entry,
  time,
}: Omit<ReportInput, "stop"> & { api: ShipApi; shipmentId: string; signer: Signer }): Promise<Report> {
  const text = draftReport({ trip, stop: signer.address, expected, entry, time });
  const signature = await signer.message(text).catch(() => {
    throw new NotSigned();
  });
  return api.report(shipmentId, { text, signature, note: noteOf(expected, entry) });
}

/** what: the sign screen calls it a count, the report screen a report. */
export function unsavedWords(error: unknown, what: "count" | "report"): string {
  // The delivery may already be signed, so the count does not get the words for "Nothing was signed."
  if (error instanceof NotSigned)
    return what === "count"
      ? "You closed the wallet. Your count was not signed."
      : answerWords({ kind: "failed", why: "wallet" });
  if (!(error instanceof ShipFault)) return "Needs a connection";
  if (error.status === 422)
    return what === "count"
      ? "The count did not check, so it was not saved. Sign it again."
      : "The report did not check, so it was not saved. Nothing else changed.";
  if (error.status === 429) return "You have filed 4 reports on this trip. That is the limit.";
  if (error.status === 403) return "Only the two stops on this trip can report on it.";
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
  const answer = await deliver();
  if (answer.kind !== "ok") return { step: "undelivered", words: answerWords(answer) };
  try {
    await file();
  } catch (error) {
    return { step: "unsaved", words: unsavedWords(error, "count") };
  }
  return { step: "done" };
}
