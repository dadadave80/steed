import { TERMS } from "@steed/schema";

export interface Assessment {
  billed: number[];
  duplicateRows: number[];
  missing: number[];
  qualified: number;
  earnedStroops: string;
  heldStroops: string;
}

/** The fourth invoice row deliberately references the third successful payment. */
export function invoice(repaired = false): number[] {
  return [0, 1, 2, repaired ? 3 : 2];
}

export function validTicket(index: number) {
  return Number.isInteger(index) && index >= 0 && index < TERMS.count;
}

/** Private preview. The proof uses confirmed payment records, never invoice rows. */
export function reconcile(
  confirmed: readonly number[],
  billed: readonly number[] = invoice(confirmed.includes(3)),
): Assessment {
  if (
    confirmed.length > TERMS.count ||
    billed.length !== TERMS.count ||
    !confirmed.every(validTicket) ||
    !billed.every(validTicket)
  )
    throw new Error("Invalid ticket references");
  const distinct = new Set(confirmed);
  return {
    billed: [...billed],
    duplicateRows: billed.flatMap((reference, index) =>
      billed.indexOf(reference) === index ? [] : [index],
    ),
    missing: invoice(true).filter((index) => !distinct.has(index)),
    qualified: distinct.size,
    earnedStroops: (BigInt(distinct.size) * TERMS.commission).toString(),
    heldStroops: (BigInt(TERMS.count - distinct.size) * TERMS.commission).toString(),
  };
}
