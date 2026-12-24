import { sql } from "drizzle-orm";
import type { Query } from "./connection.ts";
import type { RunKind } from "./types.ts";

/** All values are whole Testnet XLM. An epoch always keeps its strictest accepted caps. */
export type Sponsorship = Readonly<{
  epochXlm: number;
  hourXlm: number;
  workspaceEpochXlm: number;
  workspaceHourXlm: number;
  feesXlm: number;
}>;

export const publicSponsorship: Sponsorship = Object.freeze({
  epochXlm: 2000,
  hourXlm: 500,
  workspaceEpochXlm: 288,
  workspaceHourXlm: 144,
  feesXlm: 100,
});

// The runtime tests check these fixed reserves against the protocol's fee and principal terms.
export const reserveXlm = Object.freeze({ mission: 100, payments: 44 } satisfies Record<
  RunKind,
  number
>);

// Charge one allowance per admitted start, even on permanent failure. This is a conservative
// admission limit, equivalent to twenty 0.1 XLM transaction caps. It neither measures nor caps
// actual fees across retries. Passkey, administration, deployment and model costs are separate.
const feeAllowanceXlm = 2;

export function checkedSponsorship(value: Sponsorship): Sponsorship {
  const keys = Object.keys(publicSponsorship) as (keyof Sponsorship)[];
  if (
    !value ||
    Object.keys(value).length !== keys.length ||
    !keys.every(
      (key) =>
        Object.hasOwn(value, key) &&
        Number.isSafeInteger(value[key]) &&
        value[key] > 0 &&
        value[key] <= 999_999,
    )
  )
    throw Error("Invalid sponsorship limits");
  return Object.freeze({ ...value });
}

/** Called under the same epoch lock as admission. A stale replica cannot loosen limits. */
export function tightenSponsorship(saved: string | null, next: Sponsorship): Sponsorship {
  if (saved === null) return next;
  const current = checkedSponsorship(JSON.parse(saved));
  const merged = { ...current };
  for (const field of Object.keys(current) as (keyof Sponsorship)[])
    merged[field] = Math.min(current[field], next[field]);
  return merged;
}

/** The run is the reservation. It is inserted with the start operation and outbox row,
 * and its kind, owner and timestamp outlive private retention. Only terminal revision zero
 * represents a definitively failed start. Pending and refunded agreements count in full. */
export async function sponsorshipBalance(
  q: Query,
  policy: string,
  epoch: string,
  time: number,
  workspaceId = "",
) {
  const limits = checkedSponsorship(JSON.parse(policy));
  const cost = sql`CASE WHEN terminal = 1 AND revision = 0 THEN 0
    WHEN kind = 'mission' THEN ${reserveXlm.mission} ELSE ${reserveXlm.payments} END`;
  const recent = sql`created_at > ${time - 3600}`;
  const own = sql`workspace_id = ${workspaceId}`;
  const [usage] = await q<Record<"starts" | "total" | "hour" | "own" | "own_hour", string | number>>(
    sql`SELECT COUNT(*) AS starts, COALESCE(SUM(${cost}), 0) AS total,
      COALESCE(SUM(${cost}) FILTER (WHERE ${recent}), 0) AS hour,
      COALESCE(SUM(${cost}) FILTER (WHERE ${own}), 0) AS own,
      COALESCE(SUM(${cost}) FILTER (WHERE ${own} AND ${recent}), 0) AS own_hour
      FROM steed_run WHERE epoch = ${epoch}`,
  );
  if (!usage || Object.values(usage).some((n) => !Number.isSafeInteger(Number(n)) || Number(n) < 0))
    throw Error("Invalid sponsorship totals");
  // A fresh workspace cannot exceed either of its own configured ceilings.
  // Keep this baseline distinct from the current workspace's actual consumption.
  const global =
    (Number(usage.starts) + 1) * feeAllowanceXlm > limits.feesXlm
      ? 0
      : Math.min(
          limits.epochXlm - Number(usage.total),
          limits.hourXlm - Number(usage.hour),
          limits.workspaceEpochXlm,
          limits.workspaceHourXlm,
        );
  return {
    global,
    workspace: Math.min(
      global,
      limits.workspaceEpochXlm - Number(usage.own),
      limits.workspaceHourXlm - Number(usage.own_hour),
    ),
  };
}
