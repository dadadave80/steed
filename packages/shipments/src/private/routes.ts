import { ServiceError } from "@steed/db";
import type { Query } from "@steed/db/connection";
import { digest } from "@steed/db/private";
import type { ReportFacts, ResultFacts, TripFacts } from "@steed/sdk/private-wire";
import { isHeld } from "@steed/sdk/stop-address";
import { type SQL, sql } from "drizzle-orm";
import { Hono, type Context as HonoContext } from "hono";
import { z } from "zod";
import type { LedgerReader } from "../ledger.ts";
import { type Bucket, charge, networkOf } from "../limits.ts";
import { body, company, IDLE, INVITE } from "../routes.ts";
import { list } from "../rows.ts";
import type { ActorEnv, Context } from "../types.ts";
import { follower, isWatched } from "./follow.ts";
import { boxOf, KEPT, MOST, measure, PAGE } from "./limits.ts";
import {
  addressOf,
  boxes,
  fullView,
  holderOf,
  isFixedEnd,
  load,
  mySeat,
  newest,
  type OrderRow,
  orderView,
  outcomeOf,
  partiesOf,
  placesOf,
  reportsOf,
  type SeatRow,
  takenIn,
} from "./rows.ts";

const refs = /^p[0-9a-f]{32}$/;
const digits = /^[0-9a-f]{64}$/;
const hex64 = z.string().regex(digits);
const slot = z.string().regex(/^(carrier:[1-6]|stop:[0-6])$/);
const round = z.int().min(1).max(60);
const position = z.int().min(1).max(6);
/** The first try of a trip is 0. */
const attempt = z.int().min(0).max(4);
const address = z.string().regex(/^[CG][A-Z2-7]{55}$/);
const revision = z.int().min(1).max(1_000_000);
const once = <T>(all: readonly T[], name: (one: T) => string) =>
  new Set(all.map(name)).size === all.length;
/**
 * How long a registered waybill that is not on the ledger stays with the browser that registered it. That browser signs
 * right after it registers, and its transaction is good for 300 seconds (VALID in the SDK). The rest is room for slow
 * clocks and for a Stellar node that is behind.
 */
export const HOLD = 600;

const keptShape = z.strictObject({
  credentialId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,255}$/)
    .nullable(),
  mark: z.string().regex(/^[0-9a-f]{16}$/),
  box: boxOf("kept"),
});
/** The text comes back letter for letter, so it may hold these three fields and not one sign more. */
const isKept = (text: string) => {
  try {
    const kept: unknown = JSON.parse(text);
    return keptShape.safeParse(kept).success && JSON.stringify(kept) === text;
  } catch {
    return false;
  }
};
const shapes = {
  empty: z.strictObject({}),
  order: z.strictObject({ ref: z.string().regex(refs), read: hex64 }),
  invites: z.strictObject({
    invites: z
      .array(z.strictObject({ slot, round, digest: hex64, revision, box: boxOf("seat") }))
      .min(1)
      .max(MOST.invitedAtOnce)
      .refine((all) => once(all, (i) => i.slot)),
  }),
  seat: z.strictObject({ slot, round }),
  pages: z
    .strictObject({
      full: z.strictObject({ revision, box: boxOf("full") }).optional(),
      seats: z
        .array(z.strictObject({ slot, round, revision, box: boxOf("seat") }))
        .min(1)
        .max(MOST.pagesAtOnce)
        .refine((all) => once(all, (p) => `${p.slot}/${p.round}`))
        .optional(),
    })
    .refine((pages) => pages.full !== undefined || pages.seats !== undefined),
  waybill: z.strictObject({
    position,
    attempt,
    waybillId: hex64,
    carrier: address,
    giver: address,
    receiver: address,
    was: hex64.optional(),
  }),
  /** was: the registered waybill that the asking browser itself put there, if it did. */
  tried: z.strictObject({ position, attempt, was: hex64.optional() }),
  report: z.strictObject({ position, attempt, waybillId: hex64, box: boxOf("report") }),
  accept: z
    .strictObject({
      token: hex64,
      reply: boxOf("reply"),
      signs: address.regex(/^G/).optional(),
      kept: z.string().max(2_000).refine(isKept).optional(),
      held: z
        .string()
        .regex(/^[A-Za-z0-9+/]{86}==$/)
        .optional(),
    })
    .refine((answer) => (answer.signs === undefined) === (answer.kept === undefined))
    .refine((answer) => answer.held === undefined || answer.signs !== undefined),
  token: z.strictObject({ token: hex64 }),
  result: z.strictObject({ digest: hex64, box: boxOf("result"), trips: position }),
};
type Tried = Pick<TripFacts, "position" | "attempt">;
const tried = (row: OrderRow, at: Tried) =>
  row.trips.find((t) => t.position === at.position && t.attempt === at.attempt);
const sameWaybill = (a: TripFacts, b: z.infer<typeof shapes.waybill>) =>
  a.waybillId === b.waybillId && partiesOf(a).join() === partiesOf(b).join();
/** Somebody has this place. After a refund a carrier's place may go to another one, and the old one keeps its tries. */
function isTaken(row: OrderRow, slot: string) {
  const [kind, place] = slot.split(":");
  const over =
    kind === "carrier" &&
    newest(row).some((t) => t.position === Number(place) && t.state === "refunded");
  return holderOf(row, slot) !== undefined && !over;
}

/**
 * Whether a company may not have this place, or not with this address. The contract refuses a carrier that also gives,
 * takes or pays for its own trip. The rest keeps one company at one address in one order, and never lets an address
 * that was made for a stop stand where the usual one is on Stellar already.
 */
function clashes(row: OrderRow, seat: SeatRow, me: string, signs: string | undefined): boolean {
  const [kind, place] = seat.slot.split(":");
  const n = Number(place);
  const ids = signs === undefined ? [me] : [me, signs];
  const has = (slot: string) => {
    const other = holderOf(row, slot);
    return other !== undefined && ids.some((a) => a === other.company || a === other.signs);
  };
  // A place that was taken off keeps its address from being made again, and keeps no company out with it.
  const strangers = row.seats.filter((s) => s !== seat && s.company !== me && s.signs !== null);
  if (strangers.some((s) => s.signs === signs || (s.removedAt === null && s.signs === me))) return true;
  const mine = takenIn(row).filter((s) => s.company === me && s.digest !== seat.digest);
  if (kind === "carrier")
    return (
      signs !== undefined ||
      me === row.shipper ||
      has(`stop:${n - 1}`) ||
      has(`stop:${n}`) ||
      mine.some((s) => s.signs !== null)
    );
  if (has(`carrier:${n}`) || has(`carrier:${n + 1}`)) return true;
  if (signs !== undefined) {
    const companies = [me, row.shipper, ...row.seats.map((s) => s.company)];
    if (companies.includes(signs) || me === row.shipper) return true;
    if (mine.some((s) => s.slot.startsWith("carrier"))) return true;
  }
  return mine.some((s) => s.slot.startsWith("stop") && addressOf(s) !== (signs ?? me));
}

/**
 * older cleans up the older kind of order, its names and the daily counters, which both kinds share. made: whether a stop
 * may answer with an address made for the order, see madeAddresses in types.ts.
 */
export function privateRoutes(
  ctx: Context,
  read: LedgerReader,
  older: () => Promise<void> = async () => {},
  made = true,
) {
  const { db, scope, now } = ctx;
  const follow = follower(ctx, read);
  // Vercel overwrites this header, so a caller cannot choose it there.
  const network = (c: HonoContext) => networkOf(ctx, c.req.header("x-forwarded-for"));

  const lock = (q: Query, ref: string) =>
    q(sql`UPDATE steed_private_order SET revision = revision WHERE scope = ${scope} AND ref = ${ref}`);
  /** revision says to a page that something is new here. Nothing is ever decided by it. */
  const touch = (q: Query, row: OrderRow) =>
    q(sql`UPDATE steed_private_order SET updated_at = ${now()}, revision = revision + 1,
        expires_at = ${row.trips.some((t) => t.state) ? row.expiresAt : now() + IDLE}
      WHERE scope = ${scope} AND ref = ${row.ref}`);
  function refParam(c: HonoContext): string {
    const ref = c.req.param("ref") ?? "";
    if (!refs.test(ref)) throw new ServiceError("NOT_FOUND");
    return ref;
  }
  const mustShip = (row: OrderRow | undefined, me: string): OrderRow => {
    if (row?.shipper !== me) throw new ServiceError("NOT_FOUND");
    return row;
  };
  /** The shipper's own order, as it was before a look at the ledger. */
  const mine = async (c: HonoContext<ActorEnv>) =>
    mustShip((await db.read((q) => load(ctx, q, [refParam(c)])))[0], company(c));

  /**
   * One change to one order. It locks the order, checks again that me may make it, and runs work, all in one
   * transaction. as "member" is for any company in the order. work answers "same" if there was nothing left to change.
   */
  async function change(
    c: HonoContext<ActorEnv>,
    work: (q: Query, row: OrderRow, me: string) => Promise<unknown>,
    { as = "shipper", bucket = "change" }: { as?: "shipper" | "member"; bucket?: Bucket } = {},
  ) {
    const me = company(c);
    const ref = refParam(c);
    await db.write(async (q) => {
      await lock(q, ref);
      const [row] = await load(ctx, q, [ref]);
      if (!row) throw new ServiceError("NOT_FOUND");
      if (as === "shipper") mustShip(row, me);
      else placesOf(row, me);
      if ((await work(q, row, me)) === "same") return;
      await charge(ctx, q, bucket, me, network(c));
      await touch(q, row);
    });
  }
  /** Asks Stellar itself about tries that can still change. That is counted, whatever becomes of the request. */
  async function look(c: HonoContext<ActorEnv>, row: OrderRow, trips: TripFacts[]) {
    if (trips.some(isWatched)) await db.write((q) => charge(ctx, q, "look", company(c), network(c)));
    return follow([{ ref: row.ref, trips }], true);
  }
  /** For a change that depends on what the ledger says about these tries right now. */
  async function settle(c: HonoContext<ActorEnv>, row: OrderRow, trips: TripFacts[]) {
    if ((await look(c, row, trips)).ledger.stale) throw new ServiceError("PENDING_CHAIN");
  }
  /**
   * Whether a registered waybill can still land. Only the browser that registered it knows if it was sent, and that one
   * names it in was. Two browsers with a copy of one order would otherwise lock a trip twice.
   */
  const mayLand = (held: TripFacts, was: string | undefined) =>
    held.waybillId !== was && now() - held.registeredAt < HOLD;
  /** An order as it is now, for the company that asks. */
  async function show(me: string, ref: string, since = 0) {
    const get = async () => {
      const [row] = await db.read((q) => load(ctx, q, [ref], { with: boxes.for(me, since) }));
      if (!row) throw new ServiceError("NOT_FOUND");
      placesOf(row, me);
      return row;
    };
    let row = await get();
    const { ledger, changed } = await follow([row]);
    if (changed) row = await get();
    return orderView(row, me, ledger, await db.read((q) => reportsOf(ctx, q, ref)));
  }

  /** Deletes a little of what ran out. New rows only come in while people use the site, so this keeps up. */
  async function sweep() {
    await older();
    const time = now();
    const old = await db.read((q) =>
      q<{ ref: string }>(sql`SELECT ref FROM steed_private_order
        WHERE scope = ${scope} AND expires_at <= ${time} ORDER BY expires_at LIMIT 20`),
    );
    const rows = await db.read((q) =>
      load(
        ctx,
        q,
        old.map((r) => r.ref),
        { ended: true },
      ),
    );
    // A waybill can land while nobody looks. Then the order stays, and its new end is already stored. Only silence
    // keeps an order: a waybill that was there once and is gone from the ledger says nothing about the others.
    const { ledger } = await follow(rows);
    // One at a time, so that two clean-ups at once never wait for each other.
    for (const row of rows)
      if (ledger.reason === null || row.trips.every((t) => t.state))
        await db.write((q) =>
          q(sql`DELETE FROM steed_private_order
            WHERE scope = ${scope} AND ref = ${row.ref} AND expires_at <= ${time}`),
        );
  }
  /** Nothing on the ledger belongs to it, and nobody changed it for an hour. */
  const idle = (): SQL => sql`o.updated_at <= ${now() - 3_600} AND NOT EXISTS (
    SELECT 1 FROM steed_private_trip t WHERE t.scope = o.scope AND t.ref = o.ref AND t.state IS NOT NULL)`;
  const isFull = async (q: Query) => {
    const [kept] = await q<{ n: number }>(
      sql`SELECT COUNT(*) AS n FROM steed_private_order WHERE scope = ${scope}`,
    );
    return Number(kept?.n) >= KEPT;
  };
  /** When Steed is full: the oldest idle drafts, after a look at the ledger. */
  async function drafts(): Promise<string[]> {
    const rows = await db.read(async (q) => {
      if (!(await isFull(q))) return [];
      const found = await q<{ ref: string }>(sql`SELECT o.ref FROM steed_private_order o
        WHERE o.scope = ${scope} AND ${idle()} ORDER BY o.created_at, o.ref LIMIT 20`);
      return load(
        ctx,
        q,
        found.map((r) => r.ref),
        { ended: true },
      );
    });
    const { ledger } = await follow(rows, true);
    return rows
      .filter((row) => ledger.reason === null || !row.trips.some(isWatched))
      .map((row) => row.ref);
  }
  async function makeRoom(q: Query, from: string[]) {
    if (!(await isFull(q))) return;
    const [out] = from.length
      ? await q(sql`DELETE FROM steed_private_order WHERE scope = ${scope} AND ref IN (
          SELECT o.ref FROM steed_private_order o WHERE o.scope = ${scope} AND o.ref IN (${list(from)})
            AND ${idle()} ORDER BY o.created_at, o.ref LIMIT 1) RETURNING ref`)
      : [];
    if (!out) throw new ServiceError("LIMIT_EXCEEDED");
  }

  const app = new Hono<ActorEnv>();
  app.use("*", async (c, next) => {
    company(c);
    await next();
  });

  app.get("/orders", async (c) => {
    const me = company(c);
    const before = c.req.query("before");
    const cursor = /^(\d{1,12})\.(p[0-9a-f]{32})$/.exec(before ?? "");
    if (before !== undefined && !cursor) throw new ServiceError("BAD_REQUEST");
    const older = cursor
      ? sql`AND (o.created_at < ${Number(cursor[1])} OR (o.created_at = ${Number(cursor[1])} AND o.ref < ${cursor[2]}))`
      : sql``;
    const found = await db.read((q) =>
      q<{ ref: string; created_at: number }>(sql`SELECT o.ref, o.created_at FROM steed_private_order o
        WHERE o.scope = ${scope} AND o.expires_at > ${now()} ${older}
          AND (o.shipper = ${me} OR o.ref IN (SELECT c.ref FROM steed_private_seat c
            WHERE c.scope = ${scope} AND c.company = ${me} AND c.removed_at IS NULL))
        ORDER BY o.created_at DESC, o.ref DESC LIMIT ${PAGE + 1}`),
    );
    const page = () =>
      db.read((q) =>
        load(
          ctx,
          q,
          found.slice(0, PAGE).map((r) => r.ref),
          { with: boxes.kept(me) },
        ),
      );
    let rows = await page();
    const { ledger, changed } = await follow(rows);
    if (changed) rows = await page();
    const orders = rows.flatMap((row) => {
      // A company that was removed a moment ago is no reason to refuse it the rest of its list.
      const here = row.shipper === me || takenIn(row).some((s) => s.company === me);
      return here ? [orderView(row, me, ledger)] : [];
    });
    const last = found.length > PAGE ? found[PAGE - 1] : undefined;
    return c.json({ me, orders, next: last ? `${last.created_at}.${last.ref}` : null, ledger });
  });

  app.post("/orders", async (c) => {
    const me = company(c);
    const { ref, read } = await body(c, shapes.order);
    await sweep();
    const spare = await drafts();
    await db.write(async (q) => {
      // One new order at a time, so a repeated request finds the one the first made.
      if (db.dialect === "postgres") await q(sql`SELECT pg_advisory_xact_lock(2038851617)`);
      const [first] = await q<{ shipper: string; read_digest: string }>(sql`SELECT shipper, read_digest
        FROM steed_private_order WHERE scope = ${scope} AND ref = ${ref}`);
      if (first) {
        if (first.shipper !== me) throw new ServiceError("NOT_FOUND");
        if (first.read_digest !== read) throw new ServiceError("IDEMPOTENCY_CONFLICT");
        return;
      }
      await charge(ctx, q, "new", me, network(c));
      await makeRoom(q, spare);
      const [made] =
        await q(sql`INSERT INTO steed_private_order(scope, ref, shipper, read_digest, created_at,
          updated_at, expires_at)
        VALUES (${scope}, ${ref}, ${me}, ${read}, ${now()}, ${now()}, ${now() + IDLE})
        ON CONFLICT DO NOTHING RETURNING ref`);
      // The link of another order would open this one. No browser makes that.
      if (!made) throw new ServiceError("NOT_FOUND");
    });
    return c.json(await show(me, ref), 201);
  });

  app.get("/orders/:ref", async (c) => {
    const since = c.req.query("since") ?? "0";
    if (!/^\d{1,12}$/.test(since)) throw new ServiceError("BAD_REQUEST");
    return c.json(await show(company(c), refParam(c), Number(since)));
  });

  app.post("/orders/:ref/delete", async (c) => {
    await body(c, shapes.empty);
    await change(c, async (q, row) => {
      if (row.trips.length) throw new ServiceError("ALREADY_APPLIED");
      await q(sql`DELETE FROM steed_private_order WHERE scope = ${scope} AND ref = ${row.ref}`);
    });
    return c.json({ me: company(c), ok: true });
  });

  app.post("/orders/:ref/invites", async (c) => {
    const { invites } = await body(c, shapes.invites);
    const before = await mine(c);
    // The ledger may know of a refund that this server has not seen yet.
    if (invites.some((i) => isTaken(before, i.slot))) await follow([before]);
    const made: { slot: string; expiresAt: number }[] = [];
    await change(c, async (q, row) => {
      let fresh = 0;
      for (const i of invites) {
        const rounds = row.seats.filter((s) => s.slot === i.slot);
        const again = rounds.find((s) => s.round === i.round && s.digest === i.digest);
        if (again) {
          made.push({ slot: i.slot, expiresAt: again.expiresAt });
          continue;
        }
        if (isTaken(row, i.slot)) throw new ServiceError("ALREADY_APPLIED");
        if (rounds.some((s) => s.round >= i.round)) throw new ServiceError("BAD_REQUEST");
        if (row.seats.length + ++fresh > MOST.invitations) throw new ServiceError("LIMIT_EXCEEDED");
        await q(sql`UPDATE steed_private_seat SET removed_at = ${now()} WHERE scope = ${scope}
          AND ref = ${row.ref} AND slot = ${i.slot} AND company IS NULL AND removed_at IS NULL`);
        const expiresAt = now() + INVITE;
        const [kept] =
          await q(sql`INSERT INTO steed_private_seat(scope, ref, slot, round, token_digest, page_box,
            page_revision, expires_at, created_at)
          VALUES (${scope}, ${row.ref}, ${i.slot}, ${i.round}, ${i.digest}, ${i.box}, ${i.revision}, ${expiresAt},
            ${now()})
          ON CONFLICT DO NOTHING RETURNING slot`);
        // One link opens one place.
        if (!kept) throw new ServiceError("BAD_REQUEST");
        made.push({ slot: i.slot, expiresAt });
      }
      if (!fresh) return "same";
      await measure(ctx, q, row.ref);
    });
    return c.json({ me: company(c), invites: made });
  });

  app.post("/orders/:ref/invites/remove", async (c) => {
    const { slot, round } = await body(c, shapes.seat);
    const before = await mine(c);
    const placed = (row: OrderRow) =>
      row.seats.find((s) => s.slot === slot && s.round === round && s.removedAt === null);
    if (placed(before)) await settle(c, before, newest(before));
    await change(c, async (q, row) => {
      const seat = placed(row);
      if (!seat) return "same";
      if (seat.company !== null) {
        const { company } = seat;
        const named = newest(row).some(
          (t) => t.state !== "refunded" && partiesOf(t).includes(addressOf({ ...seat, company })),
        );
        if (named || isFixedEnd(row, slot)) throw new ServiceError("ALREADY_APPLIED");
      }
      await q(sql`UPDATE steed_private_seat SET removed_at = ${now()}
        WHERE scope = ${scope} AND ref = ${row.ref} AND slot = ${slot} AND round = ${round}`);
    });
    return c.json({ me: company(c), ok: true });
  });

  app.post("/orders/:ref/pages", async (c) => {
    const { full, seats = [] } = await body(c, shapes.pages);
    await change(
      c,
      async (q, row) => {
        let written = 0;
        // The same box again is a repeated request. Any other one has to be newer than what is there.
        const isNew = async (held: number, revision: number, same: SQL) => {
          if (revision > held) return true;
          if (revision === held && (await q(sql`SELECT 1 AS n FROM ${same}`)).length) return false;
          throw new ServiceError("STALE_REVISION");
        };
        const order = sql`steed_private_order WHERE scope = ${scope} AND ref = ${row.ref}`;
        if (
          full &&
          (await isNew(row.fullRevision, full.revision, sql`${order} AND full_box = ${full.box}`))
        ) {
          written++;
          await q(sql`UPDATE steed_private_order SET full_box = ${full.box}, full_revision = ${full.revision}
            WHERE scope = ${scope} AND ref = ${row.ref}`);
        }
        for (const page of seats) {
          // A removal and a write can cross. The page of a place that is gone goes nowhere.
          const seat = row.seats.find((s) => s.slot === page.slot && s.round === page.round);
          if (!seat || seat.removedAt !== null) continue;
          const here = sql`scope = ${scope} AND ref = ${row.ref} AND slot = ${page.slot} AND round = ${page.round}`;
          const same = sql`steed_private_seat WHERE ${here} AND page_box = ${page.box}`;
          if (!(await isNew(seat.pageRevision, page.revision, same))) continue;
          written++;
          await q(sql`UPDATE steed_private_seat SET page_box = ${page.box}, page_revision = ${page.revision}
            WHERE ${here}`);
        }
        if (!written) return "same";
        await measure(ctx, q, row.ref);
      },
      { bucket: "page" },
    );
    return c.json({ me: company(c), ok: true });
  });

  /** The shipper's browser calls this before it sends the transaction, so a closed tab loses nothing. */
  app.post("/orders/:ref/waybill", async (c) => {
    const { was, ...waybill } = await body(c, shapes.waybill);
    const priorTry = { position: waybill.position, attempt: waybill.attempt - 1 };
    const before = await mine(c);
    const looked = tried(before, waybill);
    if (!looked || !sameWaybill(looked, waybill)) {
      const prior = tried(before, priorTry);
      await settle(
        c,
        before,
        [looked, prior].filter((t) => t !== undefined),
      );
    }
    await change(c, async (q, row) => {
      const held = tried(row, waybill);
      const here = sql`scope = ${scope} AND ref = ${row.ref}
        AND position = ${waybill.position} AND attempt = ${waybill.attempt}`;
      if (held && sameWaybill(held, waybill)) {
        // It is about to be sent again, so its time begins anew.
        if (!held.state)
          await q(sql`UPDATE steed_private_trip SET registered_at = ${now()} WHERE ${here}`);
        return "same";
      }
      if (held?.state) throw new ServiceError("ALREADY_APPLIED");
      // Another tab registered this one since, and nobody has looked for it on the ledger.
      if (held && held.waybillId !== looked?.waybillId) throw new ServiceError("STALE_REVISION");
      if (held && mayLand(held, was)) throw new ServiceError("OPERATION_PENDING");
      if (waybill.attempt > 0 && tried(row, priorTry)?.state !== "refunded")
        throw new ServiceError("BAD_REQUEST");
      if (!held && row.trips.length >= MOST.tries) throw new ServiceError("LIMIT_EXCEEDED");
      const known = new Set([row.shipper, ...takenIn(row).map(addressOf)]);
      if (!partiesOf(waybill).every((a) => known.has(a))) throw new ServiceError("BAD_REQUEST");
      if (held) await q(sql`DELETE FROM steed_private_trip WHERE ${here}`);
      const [kept] =
        await q(sql`INSERT INTO steed_private_trip(scope, ref, position, attempt, waybill_id, carrier,
          giver, receiver, registered_at)
        VALUES (${scope}, ${row.ref}, ${waybill.position}, ${waybill.attempt}, ${waybill.waybillId},
          ${waybill.carrier}, ${waybill.giver}, ${waybill.receiver}, ${now()})
        ON CONFLICT DO NOTHING RETURNING waybill_id`);
      // A waybill belongs to one try of an order. Which order it is of, nobody can tell before it is on the ledger, so
      // another one that names it as well is no reason to refuse it here. It goes from there as soon as it is locked.
      if (!kept) throw new ServiceError("ALREADY_APPLIED");
    });
    return c.json(await show(company(c), refParam(c)));
  });

  app.post("/orders/:ref/waybill/remove", async (c) => {
    const { was, ...at } = await body(c, shapes.tried);
    const before = await mine(c);
    const looked = tried(before, at);
    if (looked) await settle(c, before, [looked]);
    await change(c, async (q, row) => {
      const held = tried(row, at);
      if (!held) return "same";
      if (held.state) throw new ServiceError("ALREADY_APPLIED");
      if (held.waybillId !== looked?.waybillId) throw new ServiceError("STALE_REVISION");
      if (mayLand(held, was)) throw new ServiceError("OPERATION_PENDING");
      await q(sql`DELETE FROM steed_private_trip WHERE scope = ${scope} AND ref = ${row.ref}
        AND position = ${at.position} AND attempt = ${at.attempt}`);
    });
    return c.json(await show(company(c), refParam(c)));
  });

  app.post("/orders/:ref/reports", async (c) => {
    const me = company(c);
    const { box, ...about } = await body(c, shapes.report);
    const ref = refParam(c);
    const [before] = await db.read((q) => load(ctx, q, [ref]));
    if (!before) throw new ServiceError("NOT_FOUND");
    placesOf(before, me);
    // The waybill may have landed since anybody looked. Without Stellar nobody can say.
    const unseen = tried(before, about);
    const silent = unseen?.state === null && (await look(c, before, [unseen])).ledger.stale;
    let filed: ReportFacts | undefined;
    await change(
      c,
      async (q, row) => {
        const { addresses } = placesOf(row, me);
        const trip = tried(row, about);
        const signer = trip && [trip.giver, trip.receiver].find((a) => addresses.has(a));
        if (!signer || trip.waybillId !== about.waybillId) throw new ServiceError("BAD_REQUEST");
        if (!trip.state) throw new ServiceError(silent ? "PENDING_CHAIN" : "BAD_REQUEST");
        const id = digest(box);
        const all = await reportsOf(ctx, q, ref);
        filed = all.find((r) => r.id === id);
        if (filed) {
          if (filed.signer === signer && filed.waybillId === about.waybillId) return "same";
          throw new ServiceError("BAD_REQUEST");
        }
        const own = all.filter((r) => r.waybillId === about.waybillId && r.signer === signer);
        if (all.length >= MOST.reports || own.length >= MOST.reportsEach)
          throw new ServiceError("LIMIT_EXCEEDED");
        filed = { id, ...about, signer, box, createdAt: now() };
        await q(sql`INSERT INTO steed_private_report(scope, ref, id, position, attempt, waybill_id, signer, company,
            box, created_at)
          VALUES (${scope}, ${ref}, ${id}, ${about.position}, ${about.attempt}, ${about.waybillId}, ${signer}, ${me},
            ${box}, ${filed.createdAt})`);
        await measure(ctx, q, ref);
      },
      { as: "member" },
    );
    return c.json({ me, report: filed }, 201);
  });

  /** The invitation that a token opens, while its order lasts. */
  async function invitation(q: Query, token: string, boxed = boxes.none) {
    const [found] = await q<{ ref: string }>(sql`SELECT ref FROM steed_private_seat
      WHERE scope = ${scope} AND token_digest = ${digest(token)}`);
    const [row] = found ? await load(ctx, q, [found.ref], { with: boxed }) : [];
    const seat = row?.seats.find((s) => s.digest === digest(token));
    if (!row || !seat || seat.removedAt !== null) throw new ServiceError("NOT_FOUND");
    return { row, seat };
  }
  /** The place that a token opens, for the company that has accepted it and for nobody else. */
  async function opened(q: Query, token: string, me: string) {
    const { row, seat } = await invitation(q, token, boxes.for(me, 0));
    const mine = takenIn(row).find((s) => s.digest === seat.digest && s.company === me);
    if (!mine) throw new ServiceError("NOT_FOUND");
    return { ref: row.ref, seat: mySeat(mine) };
  }
  app.post("/invites/open", async (c) => {
    const me = company(c);
    const { token } = await body(c, shapes.token);
    return c.json({ me, ...(await db.read((q) => opened(q, token, me))) });
  });
  app.post("/invites/accept", async (c) => {
    const me = company(c);
    const { token, reply, signs, kept, held } = await body(c, shapes.accept);
    if (signs !== undefined && !made) throw new ServiceError("BAD_REQUEST");
    const answer = await db.write(async (q) => {
      await lock(q, (await invitation(q, token)).row.ref);
      const { row, seat } = await invitation(q, token, boxes.for(me, 0));
      if (seat.company !== null && seat.company !== me) throw new ServiceError("NOT_FOUND");
      if (seat.company === null && seat.expiresAt <= now()) throw new ServiceError("EXPIRED");
      if (seat.reply === reply && seat.signs === (signs ?? null) && seat.kept === (kept ?? null))
        return opened(q, token, me);
      // Before anything is said about the address: the answer to a stranger's one tells who is in the order.
      if (signs !== undefined && signs !== seat.signs) {
        const words = { round: seat.round, company: me, address: signs };
        if (!isHeld({ ref: row.ref, slot: seat.slot }, words, held))
          throw new ServiceError("BAD_REQUEST");
      }
      if (clashes(row, seat, me, signs)) throw new ServiceError("BAD_REQUEST");
      const old = seat.company && addressOf({ ...seat, company: seat.company });
      // A waybill or the shipment's id names the address, so the place cannot move to another one any more.
      if (
        old !== (signs ?? me) &&
        (isFixedEnd(row, seat.slot) || row.trips.some((t) => partiesOf(t).some((a) => a === old)))
      )
        throw new ServiceError("ALREADY_APPLIED");
      // Later than every answer before it, so a browser that asks for the newer ones finds it.
      const at = Math.max(now(), ...row.seats.map((s) => (s.acceptedAt ?? 0) + 1));
      await q(sql`UPDATE steed_private_seat SET company = ${me}, signs = ${signs ?? null}, reply_box = ${reply},
          kept_box = ${kept ?? null}, accepted_at = ${at}
        WHERE scope = ${scope} AND token_digest = ${seat.digest}`);
      await measure(ctx, q, row.ref);
      await charge(ctx, q, "change", me, network(c));
      await touch(q, row);
      return opened(q, token, me);
    });
    return c.json({ me, ...answer });
  });

  app.post("/names/forget", async (c) => {
    const me = company(c);
    await body(c, shapes.empty);
    const kept = await db.write(async (q) => {
      const named = sql`SELECT 1 AS n FROM steed_ship_company WHERE scope = ${scope} AND address = ${me}`;
      if (!(await q(named)).length) return false;
      const uses =
        await q(sql`SELECT 1 AS n FROM steed_ship_shipment WHERE scope = ${scope} AND shipper = ${me}
        UNION ALL SELECT 1 AS n FROM steed_ship_trip WHERE scope = ${scope} AND ${me} IN (carrier, giver, receiver)
        UNION ALL SELECT 1 AS n FROM steed_ship_invite WHERE scope = ${scope} AND accepted_by = ${me} LIMIT 1`);
      if (uses.length) return true;
      await charge(ctx, q, "change", me, network(c));
      await q(sql`DELETE FROM steed_ship_company WHERE scope = ${scope} AND address = ${me}`);
      return false;
    });
    return c.json({ me, kept });
  });

  app.post("/orders/:ref/result", async (c) => {
    const { digest, box, trips } = await body(c, shapes.result);
    await change(c, async (q, row) => {
      if (row.trips.some((t) => t.position > trips)) throw new ServiceError("BAD_REQUEST");
      const [other] = await q(sql`SELECT ref FROM steed_private_order
        WHERE scope = ${scope} AND result_digest = ${digest} AND ref <> ${row.ref}`);
      if (other) throw new ServiceError("BAD_REQUEST");
      const [held] =
        await q(sql`SELECT ref FROM steed_private_order WHERE scope = ${scope} AND ref = ${row.ref}
        AND result_digest = ${digest} AND result_box = ${box} AND result_trips = ${trips}`);
      if (held) return "same";
      await q(sql`UPDATE steed_private_order SET result_digest = ${digest}, result_box = ${box},
          result_trips = ${trips} WHERE scope = ${scope} AND ref = ${row.ref}`);
      await measure(ctx, q, row.ref);
    });
    return c.json({ me: company(c), ok: true });
  });

  // A link's reader has no session. Every refusal is the same 404, so a guess learns nothing.
  const shared = new Hono();
  const tokenIn = (c: HonoContext, name: "steed-invite" | "steed-read") => {
    const token = c.req.header(name) ?? "";
    if (!digits.test(token)) throw new ServiceError("NOT_FOUND");
    return token;
  };
  shared.get("/invite", async (c) => {
    const token = tokenIn(c, "steed-invite");
    return c.json(
      await db.read(async (q) => {
        const { row, seat } = await invitation(q, token);
        if (seat.company !== null) return { accepted: true };
        if (seat.expiresAt <= now()) throw new ServiceError("EXPIRED");
        const [page] = await q<{ page_box: string }>(sql`SELECT page_box FROM steed_private_seat
          WHERE scope = ${scope} AND token_digest = ${seat.digest} AND company IS NULL AND removed_at IS NULL`);
        if (!page) throw new ServiceError("NOT_FOUND");
        const { slot, round, expiresAt } = seat;
        const { ref, shipper } = row;
        return { accepted: false, ref, slot, round, shipper, box: page.page_box, expiresAt };
      }),
    );
  });
  /** The order whose link this is, as the ledger has it now, with the one box that the link opens. */
  async function linked<T extends Record<string, unknown>>(columns: SQL, rule: SQL) {
    const get = () =>
      db.read(async (q) => {
        const [found] = await q<T & { ref: string }>(sql`SELECT ref, ${columns} FROM steed_private_order
          WHERE scope = ${scope} AND ${rule}`);
        const [row] = found ? await load(ctx, q, [found.ref]) : [];
        if (!found || !row) throw new ServiceError("NOT_FOUND");
        return { found, row };
      });
    const first = await get();
    const { ledger, changed } = await follow([first.row]);
    return { ...(changed ? await get() : first), ledger };
  }
  shared.get("/full", async (c) => {
    const { found, row, ledger } = await linked<{ full_box: string }>(
      sql`full_box`,
      sql`read_digest = ${digest(tokenIn(c, "steed-read"))} AND full_box IS NOT NULL`,
    );
    return c.json(
      fullView(row, found.full_box, ledger, await db.read((q) => reportsOf(ctx, q, row.ref))),
    );
  });
  shared.get("/result", async (c) => {
    const { found, row } = await linked<{ result_box: string; result_trips: number }>(
      sql`result_box, result_trips`,
      sql`result_digest = ${digest(tokenIn(c, "steed-read"))}`,
    );
    const facts: ResultFacts = {
      box: found.result_box,
      outcome: outcomeOf(Number(found.result_trips), row.trips),
    };
    return c.json(facts);
  });
  shared.all("*", () => {
    throw new ServiceError("NOT_FOUND");
  });

  return { app, shared, sweep };
}

/** What every private route answers when the private tables are not there. Older orders go on. */
export function closedPrivate(older: () => Promise<void>) {
  const closed = () => {
    throw new ServiceError("SERVICE_UNAVAILABLE");
  };
  return {
    app: new Hono<ActorEnv>().all("*", closed),
    shared: new Hono().all("*", closed),
    sweep: older,
  };
}
