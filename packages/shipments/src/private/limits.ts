import { ServiceError } from "@steed/db";
import type { Query } from "@steed/db/connection";
import { boxLength, STEPS } from "@steed/sdk/private";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Context } from "../types.ts";

/** What one private order may be at most. */
export const MOST = {
  /** All its boxes together. */
  characters: 300_000,
  /** Of every place and every round. */
  invitations: 60,
  invitedAtOnce: 13,
  pagesAtOnce: 60,
  tries: 12,
  reports: 24,
  /** Of one address about one waybill. */
  reportsEach: 4,
} as const;
/** Private orders kept at one time. After that a new one takes the place of an idle draft. */
export const KEPT = 1_500;
export const PAGE = 20;

/** These always have all their steps. A shorter one would tell something about what is in it. */
const WHOLE: readonly string[] = ["report", "kept"];
/** Locked text of one kind. The server cannot open it, so its first byte and its length are all there is to check. */
export function boxOf(kind: keyof typeof STEPS) {
  const most = STEPS[kind];
  const steps = Array.from({ length: most }, (_, n) => n + 1).filter(
    (n) => n === most || !WHOLE.includes(kind),
  );
  const lengths = new Set(steps.map(boxLength));
  return z
    .string()
    .max(boxLength(most))
    .refine((box) => lengths.has(box.length) && /^A[Q-Za-f][A-Za-z0-9_-]+$/.test(box));
}

/** Runs after the change and in its transaction, so an order that would grow too large stays as it was. */
export async function measure({ scope }: Context, q: Query, ref: string) {
  const [all] = await q<{ n: number }>(sql`SELECT
      (SELECT COALESCE(LENGTH(full_box), 0) + COALESCE(LENGTH(result_box), 0) FROM steed_private_order
        WHERE scope = ${scope} AND ref = ${ref})
    + (SELECT COALESCE(SUM(LENGTH(page_box) + COALESCE(LENGTH(reply_box), 0) + COALESCE(LENGTH(kept_box), 0)), 0)
        FROM steed_private_seat WHERE scope = ${scope} AND ref = ${ref})
    + (SELECT COALESCE(SUM(LENGTH(box)), 0) FROM steed_private_report
        WHERE scope = ${scope} AND ref = ${ref}) AS n`);
  if (Number(all?.n) > MOST.characters) throw new ServiceError("LIMIT_EXCEEDED");
}
