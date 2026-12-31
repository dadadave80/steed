import { ServiceError } from "@steed/db";
import type { Query } from "@steed/db/connection";
import { sql } from "drizzle-orm";
import type { Context } from "./types.ts";

/** What one thing may be at most. Characters, unless the name says bytes. */
export const SIZES = {
  bodyBytes: 16_384,
  orderBytes: 4_000,
  noteBytes: 500,
  trips: 6,
  attempts: 12,
  goods: 20,
  name: 60,
  place: 80,
  label: 60,
  reports: 24,
  reportsByOneStop: 4,
  log: 100,
} as const;
export const bytes = (text: string) => Buffer.byteLength(text, "utf8");

/** Most of each a UTC day. A session is free, so these count by company, by network address and for everyone. */
const DAILY = {
  new: { company: 10, network: 40, all: 500 },
  change: { company: 200, network: 2_000, all: null },
  /** Writes of a private order's pages. A plan that changes rewrites several of them at once. */
  page: { company: 600, network: 6_000, all: null },
  /** Questions to Stellar that no earlier answer may stand in for. They count also when nothing changes after them. */
  look: { company: 400, network: 4_000, all: null },
} as const;
export type Bucket = keyof typeof DAILY;
const NEW_NAMES = 3_000;
/** Shipments kept at one time. After that a new one takes the place of an idle draft. */
export const KEPT = 2_000;

/** Adds one to a day's counter, and only while it is below its cap. */
async function count(ctx: Context, q: Query, bucket: string, cap: number) {
  const day = Math.floor(ctx.now() / 86_400);
  const [counted] = await q(sql`INSERT INTO steed_ship_limit(scope, bucket, day, spent)
    VALUES (${ctx.scope}, ${bucket}, ${day}, 1)
    ON CONFLICT(scope, bucket, day) DO UPDATE SET spent = steed_ship_limit.spent + 1
      WHERE steed_ship_limit.spent < ${cap}
    RETURNING spent`);
  if (!counted) throw new ServiceError("LIMIT_EXCEEDED");
}
/** Runs in the same transaction as the change, so a refused change costs nothing. */
export async function charge(ctx: Context, q: Query, kind: Bucket, me: string, network: string | null) {
  const caps = DAILY[kind];
  await count(ctx, q, `${kind}|${me}`, caps.company);
  if (network) await count(ctx, q, `${kind}|net|${network}`, caps.network);
  if (caps.all) await count(ctx, q, `${kind}|all`, caps.all);
}
export const chargeName = (ctx: Context, q: Query) => count(ctx, q, "name|all", NEW_NAMES);

let warned = Number.NEGATIVE_INFINITY;
/**
 * The caller's network address as a keyed digest that changes every day. The address itself is never kept. Without an
 * address no limit for one network can work, so the log says so once an hour.
 */
export function networkOf(
  { vault, now }: Pick<Context, "vault" | "now">,
  forwarded: string | undefined,
): string | null {
  const address = forwarded?.split(",")[0]?.trim();
  if (address) return vault.csrf(`network|${Math.floor(now() / 86_400)}|${address}`);
  if (Math.abs(now() - warned) >= 3_600) {
    warned = now();
    console.warn(
      "Steed: a request came without a network address. Limits for one network are off for it.",
    );
  }
  return null;
}
