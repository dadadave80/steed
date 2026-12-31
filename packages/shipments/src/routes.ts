import { type Actor, equalToken, ServiceError } from "@steed/db";
import type { Query } from "@steed/db/connection";
import { canonicalInput, digest } from "@steed/db/private";
import { orderHash, readToken, shipmentId } from "@steed/sdk/shipment";
import type { Draft, Report } from "@steed/sdk/shipment-wire";
import { plainText } from "@steed/sdk/stop-address";
import { type SQL, sql } from "drizzle-orm";
import { type Env, Hono, type Context as HonoContext } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { follower, isWatched } from "./follow.ts";
import type { LedgerReader } from "./ledger.ts";
import { bytes, charge, chargeName, KEPT, networkOf, SIZES } from "./limits.ts";
import { fileReport, signedReport } from "./report.ts";
import {
  companies,
  holder,
  insertTrip,
  invitesOf,
  list,
  load,
  loadOne,
  note,
  previewView,
  seen,
  sharedView,
  shipmentView,
  summaries,
} from "./rows.ts";
import type { ActorEnv, Context, InviteRow, Order, ShipmentRow, TripRow } from "./types.ts";

const DAY = 86_400;
/** A draft, or a sealed shipment that nothing on the ledger belongs to, goes this long after its last change. */
export const IDLE = 7 * DAY;
export const INVITE = 72 * 3_600;
const PAGE = 50;

const hex64 = z.string().regex(/^[a-f0-9]{64}$/);
const stroops = z.string().regex(/^(0|[1-9]\d{0,17})$/);
const above0 = stroops.refine((s) => s !== "0");
const seconds = z.int().min(1).max(4_102_444_800);
// The contract's own limits on terms that do not depend on the time they are opened.
const terms = z.strictObject({
  pickupFee: stroops,
  deliveryFee: above0,
  bonus: above0,
  pickupBy: seconds,
  deliverBy: seconds,
  proveSecs: z.int().min(60).max(DAY),
});
const inOrder = (t: { pickupBy: number; deliverBy: number }) => t.deliverBy - t.pickupBy >= 60;
const mode = z.enum(["boat", "truck", "drone", "other"]);
/** The first try of a trip is 0. */
const attempt = z.int().min(0).max(4);
/** What somebody typed. A sign that nobody sees could turn a name or an amount beside it round. */
const typed = (max: number, lines = false) =>
  z
    .string()
    .max(max)
    .refine((s) => plainText(s, lines) === s);
const words = (max: number) => typed(max).refine((s) => s.trim() !== "");
const draftShape = {
  orderFile: z.string().refine((s) => bytes(s) <= SIZES.orderBytes),
  stops: z
    .array(z.strictObject({ name: words(SIZES.name), place: typed(SIZES.place) }))
    .max(SIZES.trips + 1),
  trips: z.array(terms.extend({ mode }).refine(inOrder)).min(1).max(SIZES.trips),
};
const orderShape = z.strictObject({
  v: z.literal(1),
  number: words(SIZES.orderBytes),
  goods: z
    .array(
      z.strictObject({
        name: words(SIZES.orderBytes),
        quantity: z.int().min(1).max(4_294_967_295),
        unit: typed(SIZES.orderBytes),
      }),
    )
    .min(1)
    .max(SIZES.goods),
  deliverTo: typed(SIZES.orderBytes),
  needBy: typed(SIZES.orderBytes),
  note: typed(SIZES.orderBytes, true),
}) satisfies z.ZodType<Order>;
const isOrder = (file: string) => {
  try {
    const order = orderShape.safeParse(JSON.parse(file));
    // A stop report carries the sum in 32 bits.
    return order.success && order.data.goods.reduce((n, g) => n + g.quantity, 0) <= 4_294_967_295;
  } catch {
    return false;
  }
};
const fits = (d: Draft) => d.stops.length === d.trips.length + 1 && isOrder(d.orderFile);
const slot = z.string().regex(/^(carrier:[1-6]|stop:[0-6])$/);
const shapes = {
  empty: z.strictObject({}),
  company: z.strictObject({ name: words(SIZES.name) }),
  draft: z.strictObject(draftShape).refine(fits),
  plan: z.strictObject({ revision: z.int().min(0), ...draftShape }).refine(fits),
  invites: z.strictObject({
    invites: z
      .array(z.strictObject({ slot, label: words(SIZES.label) }))
      .min(1)
      .max(2 * SIZES.trips + 1)
      .refine((all) => new Set(all.map((i) => i.slot)).size === all.length),
  }),
  slot: z.strictObject({ slot }),
  token: z.strictObject({ token: hex64 }),
  seal: z.strictObject({ key: hex64, shipmentId: hex64 }),
  waybill: z.strictObject({ attempt, waybillId: hex64 }),
  tripPlan: z.strictObject({
    attempt,
    // A new carrier may travel another way. Without a mode the trip keeps the one it has.
    terms: terms.extend({ mode: mode.optional() }).refine(inOrder),
    newCarrier: z.boolean(),
    giver: z.enum(["stop", "carrier", "shipper"]),
  }),
  report: z.strictObject({
    text: z.string().max(1_000),
    // A key's 64 bytes, or what a passkey's device answered.
    signature: z.string().regex(/^([A-Za-z0-9+/]{86}==|p1\.[A-Za-z0-9_-]{400,3000})$/),
    note: typed(SIZES.noteBytes, true).refine((s) => bytes(s) <= SIZES.noteBytes),
  }),
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digits = /^[a-f0-9]{64}$/;

export async function body<T>(c: HonoContext, shape: z.ZodType<T>): Promise<T> {
  const input = await c.req.json().catch(() => {
    throw new ServiceError("BAD_REQUEST");
  });
  const result = shape.safeParse(input);
  if (!result.success) throw new ServiceError("BAD_REQUEST");
  return result.data;
}
/** Who is asking. It comes from the session and from nowhere else. */
export function company(c: HonoContext<ActorEnv>): string {
  const actor: Actor = c.get("actor");
  if (!actor.principalId || !/^[CG][A-Z2-7]{55}$/.test(actor.principalId))
    throw new ServiceError("NOT_AUTHORIZED");
  return actor.principalId;
}
const secret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");

export function shipmentRoutes(ctx: Context, read: LedgerReader) {
  const { db, scope, vault, now } = ctx;
  const follow = follower(ctx, read);

  /**
   * One change to one shipment. It locks the shipment, checks again that me may make it, and runs work, all in one
   * transaction. as "member" is for a company on a trip. work answers "same" if there was nothing left to change.
   */
  async function change<T>(
    c: HonoContext<ActorEnv>,
    work: (q: Query, row: ShipmentRow, me: string) => Promise<T>,
    as: "shipper" | "member" = "shipper",
  ): Promise<T> {
    const me = company(c);
    const id = shipmentParam(c);
    return db.write(async (q) => {
      await lock(q, id);
      const row = await loadOne(ctx, q, id, as === "shipper" ? seen.byShipper(me) : seen.by(me));
      if (!row) throw new ServiceError("NOT_FOUND");
      const result = await work(q, row, me);
      if (result !== "same") {
        await charge(ctx, q, "change", me, network(c));
        await touch(q, row, as === "shipper");
      }
      return result;
    });
  }
  const lock = (q: Query, id: string) =>
    q(sql`UPDATE steed_ship_shipment SET revision = revision WHERE scope = ${scope} AND id = ${id}`);
  const touch = (q: Query, row: ShipmentRow, byShipper: boolean) =>
    q(sql`UPDATE steed_ship_shipment SET updated_at = ${now()},
        revision = revision + ${byShipper ? 1 : 0},
        expires_at = ${row.trips.some((t) => t.state) ? row.expiresAt : now() + IDLE}
      WHERE scope = ${scope} AND id = ${row.id}`);

  // Vercel overwrites this header, so a caller cannot choose it there.
  const network = (c: HonoContext) => networkOf(ctx, c.req.header("x-forwarded-for"));

  function shipmentParam(c: HonoContext): string {
    const id = c.req.param("id") ?? "";
    if (!uuid.test(id)) throw new ServiceError("NOT_FOUND");
    return id;
  }
  function positionParam(c: HonoContext): number {
    const position = c.req.param("position") ?? "";
    if (!/^[1-6]$/.test(position)) throw new ServiceError("NOT_FOUND");
    return Number(position);
  }
  async function mine(c: HonoContext<ActorEnv>, rule: (me: string) => SQL = seen.byShipper) {
    const id = shipmentParam(c);
    const row = await db.read((q) => loadOne(ctx, q, id, rule(company(c))));
    if (!row) throw new ServiceError("NOT_FOUND");
    return row;
  }
  /** For a change that depends on what the ledger says right now. */
  async function settle(c: HonoContext<ActorEnv>, row: ShipmentRow) {
    // Every question to Stellar itself is counted, whatever becomes of the request.
    if (row.trips.some(isWatched)) await db.write((q) => charge(ctx, q, "look", company(c), network(c)));
    if ((await follow([row], true)).ledger.stale) throw new ServiceError("PENDING_CHAIN");
  }
  /** A shipment as it is now, for the company that asks. */
  async function show(me: string, id: string) {
    const get = () => db.read((q) => loadOne(ctx, q, id, seen.by(me)));
    let row = await get();
    if (!row) throw new ServiceError("NOT_FOUND");
    const { ledger, changed } = await follow([row]);
    if (changed) row = await get();
    if (!row) throw new ServiceError("NOT_FOUND");
    const current = row;
    return db.read((q) => shipmentView(ctx, q, current, me, ledger));
  }
  const shown = async (c: HonoContext<ActorEnv>) => c.json(await show(company(c), shipmentParam(c)));

  /** Fills in who holds each place. Only tries the ledger does not have yet can change. */
  function seat(row: Pick<ShipmentRow, "shipper" | "trips">, t: TripRow, invites: InviteRow[]) {
    const given: Record<TripRow["box"]["from"], () => string | null> = {
      stop: () => holder(invites, `stop:${t.position - 1}`),
      shipper: () => row.shipper,
      carrier: () =>
        row.trips.findLast(
          (o) => o.position === t.position && o.attempt < t.attempt && o.pickedAt !== null,
        )?.carrier ?? null,
    };
    t.carrier = holder(invites, `carrier:${t.position}`);
    t.giver = given[t.box.from]();
    t.receiver = holder(invites, `stop:${t.position}`);
    // The contract refuses a carrier that is also the shipper, the giver or the receiver of its own trip.
    if (t.carrier && [row.shipper, t.giver, t.receiver].includes(t.carrier))
      throw new ServiceError("BAD_REQUEST");
  }
  async function reseat(q: Query, row: ShipmentRow) {
    const invites = await invitesOf(ctx, q, [row.id]);
    for (const t of row.trips.filter((o) => o.live && !o.state)) {
      seat(row, t, invites);
      await q(sql`UPDATE steed_ship_trip SET carrier = ${t.carrier}, giver = ${t.giver}, receiver = ${t.receiver}
        WHERE scope = ${scope} AND id = ${t.id}`);
    }
  }
  const planned = (trips: Draft["trips"]): TripRow[] =>
    trips.map(({ mode, ...plan }, n) => ({
      id: crypto.randomUUID(),
      position: n + 1,
      attempt: 0,
      live: true,
      carrier: null,
      giver: null,
      receiver: null,
      box: { plan, mode, from: "stop" },
      waybillId: null,
      state: null,
      pickedAt: null,
      deliveredAt: null,
      closedAt: null,
      root: null,
      seenLedger: null,
      seenAt: null,
    }));
  /** carrier:1 is trip 1, and stop:0 is where trip 1 starts, so both kinds end at the same number. */
  const hasPlace = (row: ShipmentRow, name: string) =>
    Number(name.split(":")[1]) < row.order.stops.length;
  /** Would a company in this place be on a trip? A try the ledger has keeps the companies it was locked with. */
  const isOpen = (row: ShipmentRow, name: string) => {
    const [kind, place] = name.split(":");
    const n = Number(place);
    return row.trips.some(
      (t) =>
        t.live &&
        !t.state &&
        (t.position === n || (kind === "stop" && t.position === n + 1 && t.box.from === "stop")),
    );
  };

  /** Deletes a little of what ran out. New rows only come in while people use the site, so this keeps up. */
  async function sweep() {
    const time = now();
    const old = await db.read((q) =>
      q<{ id: string }>(sql`SELECT id FROM steed_ship_shipment
        WHERE scope = ${scope} AND expires_at <= ${time} ORDER BY expires_at LIMIT 20`),
    );
    const rows = old.length
      ? await db.read((q) => load(ctx, q, sql`s.id IN (${list(old.map((r) => r.id))})`, true))
      : [];
    // A waybill can land while nobody looks. Then the shipment stays, and its new end is already stored.
    const { ledger } = await follow(rows);
    const gone = rows.filter((row) => !ledger.stale || !row.trips.some((t) => t.waybillId && !t.state));
    await db.write(async (q) => {
      if (gone.length)
        await q(sql`DELETE FROM steed_ship_shipment WHERE scope = ${scope} AND expires_at <= ${time}
          AND id IN (${list(gone.map((row) => row.id))})`);
      await q(sql`DELETE FROM steed_ship_company WHERE scope = ${scope} AND address IN (
        SELECT c.address FROM steed_ship_company c WHERE c.scope = ${scope} AND c.updated_at <= ${time - 30 * DAY}
          AND NOT EXISTS (SELECT 1 FROM steed_ship_shipment s WHERE s.scope = c.scope AND s.shipper = c.address)
          AND NOT EXISTS (SELECT 1 FROM steed_ship_trip t WHERE t.scope = c.scope AND t.carrier = c.address)
          AND NOT EXISTS (SELECT 1 FROM steed_ship_trip t WHERE t.scope = c.scope AND t.giver = c.address)
          AND NOT EXISTS (SELECT 1 FROM steed_ship_trip t WHERE t.scope = c.scope AND t.receiver = c.address)
        LIMIT 200)`);
      await q(sql`DELETE FROM steed_ship_limit WHERE scope = ${scope} AND (bucket, day) IN (
        SELECT bucket, day FROM steed_ship_limit WHERE scope = ${scope} AND day <= ${Math.floor(time / DAY) - 2}
        LIMIT 200)`);
    });
  }

  /** Nothing on the ledger belongs to it, and nobody changed it for an hour. */
  const idle = (): SQL => sql`s.updated_at <= ${now() - 3_600} AND NOT EXISTS (
    SELECT 1 FROM steed_ship_trip t WHERE t.scope = s.scope AND t.shipment_id = s.id AND t.state IS NOT NULL)`;
  const isFull = async (q: Query) => {
    const [kept] = await q<{ n: number }>(
      sql`SELECT COUNT(*) AS n FROM steed_ship_shipment WHERE scope = ${scope}`,
    );
    return Number(kept?.n) >= KEPT;
  };
  /** When Steed is full: the oldest idle drafts, after a look at the ledger. */
  async function drafts(): Promise<string[]> {
    const rows = await db.read(async (q) => {
      if (!(await isFull(q))) return [];
      const found = await q<{ id: string }>(sql`SELECT s.id FROM steed_ship_shipment s
        WHERE s.scope = ${scope} AND ${idle()} ORDER BY s.created_at, s.id LIMIT 20`);
      return found.length ? load(ctx, q, sql`s.id IN (${list(found.map((r) => r.id))})`, true) : [];
    });
    const { ledger } = await follow(rows, true);
    return rows.filter((row) => !ledger.stale || !row.trips.some(isWatched)).map((row) => row.id);
  }
  async function makeRoom(q: Query, from: string[]) {
    if (!(await isFull(q))) return;
    const [out] = from.length
      ? await q(sql`DELETE FROM steed_ship_shipment WHERE scope = ${scope} AND id IN (
          SELECT s.id FROM steed_ship_shipment s WHERE s.scope = ${scope} AND s.id IN (${list(from)})
            AND ${idle()} ORDER BY s.created_at, s.id LIMIT 1) RETURNING id`)
      : [];
    if (!out) throw new ServiceError("LIMIT_EXCEEDED");
  }

  const app = new Hono<ActorEnv>();
  const small = bodyLimit({
    maxSize: SIZES.bodyBytes,
    onError: () => {
      throw new ServiceError("BAD_REQUEST");
    },
  });
  for (const path of ["/company", "/shipments", "/shipments/*", "/invites/*"]) {
    app.use(path, small);
    app.use(path, async (c, next) => {
      company(c);
      await next();
    });
  }

  app.get("/company", async (c) =>
    c.json(await db.read(async (q) => (await companies(ctx, q, [company(c)]))(company(c)))),
  );
  app.post("/company", async (c) => {
    const me = company(c);
    const name = (await body(c, shapes.company)).name.trim();
    await sweep();
    await db.write(async (q) => {
      const box = vault.seal("ship-company", me, { name });
      const [named] = await q(sql`SELECT address FROM steed_ship_company
        WHERE scope = ${scope} AND address = ${me}`);
      if (!named) await chargeName(ctx, q);
      await charge(ctx, q, "change", me, network(c));
      await q(sql`INSERT INTO steed_ship_company(scope, address, profile_box, created_at, updated_at)
        VALUES (${scope}, ${me}, ${box}, ${now()}, ${now()})
        ON CONFLICT(scope, address) DO UPDATE SET profile_box = ${box}, updated_at = ${now()}`);
    });
    return c.json({ address: me, name });
  });

  app.get("/shipments", async (c) => {
    const me = company(c);
    const before = c.req.query("before");
    const cursor = /^(\d{1,12})\.([0-9a-f-]{36})$/.exec(before ?? "");
    if (before !== undefined && !cursor) throw new ServiceError("BAD_REQUEST");
    const older = cursor
      ? sql`AND (s.created_at < ${Number(cursor[1])} OR (s.created_at = ${Number(cursor[1])} AND s.id < ${cursor[2]}))`
      : sql``;
    const on = (column: SQL) =>
      sql`SELECT shipment_id FROM steed_ship_trip WHERE scope = ${scope} AND ${column} = ${me}`;
    const found = await db.read((q) =>
      q<{ id: string }>(sql`SELECT s.id FROM steed_ship_shipment s
        WHERE s.scope = ${scope} AND s.expires_at > ${now()} ${older}
          AND (s.shipper = ${me} OR s.id IN (${on(sql`carrier`)} UNION ${on(sql`giver`)} UNION ${on(sql`receiver`)}))
        ORDER BY s.created_at DESC, s.id DESC LIMIT ${PAGE + 1}`),
    );
    const ids = found.slice(0, PAGE).map((r) => r.id);
    const page = async () =>
      ids.length ? db.read((q) => load(ctx, q, sql`s.id IN (${list(ids)}) AND ${seen.by(me)}`)) : [];
    let rows = await page();
    const { ledger, changed } = await follow(rows);
    if (changed) rows = await page();
    const shipments = await db.read((q) => summaries(ctx, q, rows, me));
    const last = rows.at(-1);
    const next = found.length > PAGE && last ? `${last.createdAt}.${last.id}` : null;
    return c.json({ me, shipments, next, ledger });
  });

  app.post("/shipments", async (c) => {
    const me = company(c);
    const draft = await body(c, shapes.draft);
    const key = digest(c.req.header("idempotency-key") ?? "");
    const request = digest(canonicalInput(draft));
    await sweep();
    const spare = await drafts();
    const id = await db.write(async (q) => {
      // One new shipment at a time, so a repeated request finds the one the first made.
      if (db.dialect === "postgres") await q(sql`SELECT pg_advisory_xact_lock(2038851615)`);
      const [first] = await q<{ id: string; request_digest: string }>(sql`SELECT id, request_digest
        FROM steed_ship_shipment WHERE scope = ${scope} AND shipper = ${me} AND request_key = ${key}`);
      if (first) {
        if (first.request_digest !== request) throw new ServiceError("IDEMPOTENCY_CONFLICT");
        return first.id;
      }
      await charge(ctx, q, "new", me, network(c));
      await makeRoom(q, spare);
      const id = crypto.randomUUID();
      const order = vault.seal("ship-order", id, { file: draft.orderFile, stops: draft.stops });
      await q(sql`INSERT INTO steed_ship_shipment(scope, id, shipper, request_key, request_digest, order_box,
          created_at, updated_at, expires_at)
        VALUES (${scope}, ${id}, ${me}, ${key}, ${request}, ${order}, ${now()}, ${now()}, ${now() + IDLE})`);
      for (const t of planned(draft.trips)) await insertTrip(ctx, q, id, t);
      await note(ctx, q, { id, sequence: 0 }, me, "order.written");
      return id;
    });
    return c.json(await show(me, id), 201);
  });

  app.get("/shipments/:id", shown);

  app.post("/shipments/:id/plan", async (c) => {
    const plan = await body(c, shapes.plan);
    await change(c, async (q, row, me) => {
      // After sealing only the lock writes here: it puts the real deadlines in before anything is signed.
      if (
        row.trips.some((t) => t.waybillId) ||
        (row.shipmentId &&
          (plan.orderFile !== row.order.file || plan.stops.length !== row.order.stops.length))
      )
        throw new ServiceError("ALREADY_APPLIED");
      if (plan.revision !== row.revision) throw new ServiceError("STALE_REVISION");
      row.order = { file: plan.orderFile, stops: plan.stops };
      await q(sql`UPDATE steed_ship_shipment SET order_box = ${vault.seal("ship-order", row.id, row.order)}
        WHERE scope = ${scope} AND id = ${row.id}`);
      // Companies that accepted keep their place if the place still exists.
      const gone = (await invitesOf(ctx, q, [row.id])).filter((i) => !hasPlace(row, i.slot));
      if (gone.length)
        await q(sql`DELETE FROM steed_ship_invite WHERE scope = ${scope} AND shipment_id = ${row.id}
          AND slot IN (${list(gone.map((i) => i.slot))})`);
      await q(sql`DELETE FROM steed_ship_trip WHERE scope = ${scope} AND shipment_id = ${row.id}`);
      row.trips = planned(plan.trips);
      for (const t of row.trips) await insertTrip(ctx, q, row.id, t);
      await reseat(q, row);
      await note(ctx, q, row, me, "plan.changed");
    });
    return shown(c);
  });

  app.post("/shipments/:id/delete", async (c) => {
    await body(c, shapes.empty);
    await change(c, async (q, row) => {
      if (row.shipmentId) throw new ServiceError("ALREADY_APPLIED");
      await q(sql`DELETE FROM steed_ship_shipment WHERE scope = ${scope} AND id = ${row.id}`);
    });
    return c.json({ me: company(c), ok: true });
  });

  app.post("/shipments/:id/invites", async (c) => {
    const wanted = (await body(c, shapes.invites)).invites;
    const invites = await change(c, async (q, row, me) => {
      const held = await invitesOf(ctx, q, [row.id]);
      const made: { slot: string; token: string; expiresAt: number }[] = [];
      for (const { slot, label } of wanted) {
        if (!hasPlace(row, slot)) throw new ServiceError("BAD_REQUEST");
        if (holder(held, slot) || !isOpen(row, slot)) throw new ServiceError("ALREADY_APPLIED");
        const token = secret();
        const expiresAt = now() + INVITE;
        await q(sql`DELETE FROM steed_ship_invite
          WHERE scope = ${scope} AND shipment_id = ${row.id} AND slot = ${slot}`);
        await q(sql`INSERT INTO steed_ship_invite(scope, shipment_id, slot, token_digest, label_box, created_at,
            expires_at)
          VALUES (${scope}, ${row.id}, ${slot}, ${digest(token)},
            ${vault.seal("ship-invite", `${row.id}|${slot}`, label)}, ${now()}, ${expiresAt})`);
        made.push({ slot, token, expiresAt });
      }
      await note(ctx, q, row, me, "invites.sent");
      return made;
    });
    return c.json({ me: company(c), invites });
  });

  app.post("/shipments/:id/invites/remove", async (c) => {
    const { slot } = await body(c, shapes.slot);
    await settle(c, await mine(c));
    await change(c, async (q, row, me) => {
      if (!hasPlace(row, slot)) throw new ServiceError("BAD_REQUEST");
      const out = holder(await invitesOf(ctx, q, [row.id]), slot);
      const named = row.trips.some(
        (t) =>
          t.live &&
          // A registered waybill may be on its way to the ledger, and its terms name these companies.
          (t.state ? t.state !== "refunded" : t.waybillId !== null) &&
          out &&
          [t.carrier, t.giver, t.receiver].includes(out),
      );
      // The first and the last stop are part of the shipment id.
      const fixed = row.shipmentId && ["stop:0", `stop:${row.order.stops.length - 1}`].includes(slot);
      if (named || fixed) throw new ServiceError("ALREADY_APPLIED");
      await q(sql`DELETE FROM steed_ship_invite
        WHERE scope = ${scope} AND shipment_id = ${row.id} AND slot = ${slot}`);
      await reseat(q, row);
      await note(ctx, q, row, me, "invite.removed", Number(slot.split(":")[1]));
    });
    return shown(c);
  });

  /** The invitation a token opens, while its shipment lasts. A link reader has no company. */
  async function invitation(q: Query, token: string) {
    const [found] = await q<{ shipment_id: string; slot: string }>(sql`SELECT shipment_id, slot
      FROM steed_ship_invite WHERE scope = ${scope} AND token_digest = ${digest(token)}`);
    const invite =
      found && (await invitesOf(ctx, q, [found.shipment_id])).find((i) => i.slot === found.slot);
    // The token itself is the permission here. It shows only what previewView names.
    const row = invite && (await loadOne(ctx, q, invite.shipmentId, sql`TRUE`));
    if (!invite || !row) throw new ServiceError("NOT_FOUND");
    return { invite, row };
  }
  app.post("/invites/accept", async (c) => {
    const me = company(c);
    const { token } = await body(c, shapes.token);
    const id = await db.write(async (q) => {
      const { invite } = await invitation(q, token);
      await lock(q, invite.shipmentId);
      const [taken] =
        await q(sql`UPDATE steed_ship_invite SET accepted_by = ${me}, accepted_at = ${now()}
        WHERE scope = ${scope} AND token_digest = ${digest(token)} AND accepted_by IS NULL
          AND expires_at > ${now()} RETURNING slot`);
      const { invite: held, row } = await invitation(q, token);
      if (!taken) {
        if (held.acceptedBy === me) return row.id;
        throw new ServiceError(held.acceptedBy ? "NOT_FOUND" : "EXPIRED");
      }
      await reseat(q, row);
      await note(ctx, q, row, me, "invite.accepted", Number(held.slot.split(":")[1]));
      await charge(ctx, q, "change", me, network(c));
      await touch(q, row, false);
      return row.id;
    });
    return c.json({ me, id });
  });

  app.post("/shipments/:id/seal", async (c) => {
    const seal = await body(c, shapes.seal);
    await change(c, async (q, row, me) => {
      if (row.shipmentId) {
        if (row.shipmentId === seal.shipmentId && row.key === seal.key) return "same";
        throw new ServiceError("ALREADY_APPLIED");
      }
      const invites = await invitesOf(ctx, q, [row.id]);
      const origin = holder(invites, "stop:0");
      const destination = holder(invites, `stop:${row.order.stops.length - 1}`);
      if (!origin || !destination) throw new ServiceError("BAD_REQUEST");
      const real = shipmentId({
        key: seal.key,
        sponsor: me,
        origin,
        destination,
        orderHash: orderHash(new TextEncoder().encode(row.order.file)),
      });
      if (real !== seal.shipmentId) throw new ServiceError("SOURCE_MISMATCH");
      const [twin] = await q(sql`SELECT id FROM steed_ship_shipment
        WHERE scope = ${scope} AND shipment_id = ${real}`);
      if (twin) throw new ServiceError("ALREADY_APPLIED");
      await q(sql`UPDATE steed_ship_shipment SET shipment_id = ${real},
          read_digest = ${digest(readToken(seal.key))}, key_box = ${vault.seal("ship-key", row.id, seal.key)}
        WHERE scope = ${scope} AND id = ${row.id}`);
      await note(ctx, q, row, me, "shipment.sealed");
    });
    return shown(c);
  });

  const current = (row: ShipmentRow, position: number) =>
    row.trips.find((t) => t.live && t.position === position);
  /** The shipper's browser calls this before it sends the transaction, so a closed tab loses nothing. */
  app.post("/shipments/:id/trips/:position/waybill", async (c) => {
    const position = positionParam(c);
    const link = await body(c, shapes.waybill);
    const before = await mine(c);
    const held = current(before, position)?.waybillId;
    if (held && held !== link.waybillId) await settle(c, before);
    await change(c, async (q, row, me) => {
      const t = current(row, position);
      if (!row.shipmentId || !t || t.attempt !== link.attempt || !t.carrier || !t.giver || !t.receiver)
        throw new ServiceError("BAD_REQUEST");
      if (t.waybillId === link.waybillId) return "same";
      if (t.state) throw new ServiceError("ALREADY_APPLIED");
      await q(sql`UPDATE steed_ship_trip SET waybill_id = ${link.waybillId}
        WHERE scope = ${scope} AND id = ${t.id}`);
      await note(ctx, q, row, me, "waybill.registered", position);
    });
    return shown(c);
  });

  /** A late trip, a new carrier or a make-up waybill. Money of an earlier try must be back first. */
  app.post("/shipments/:id/trips/:position/plan", async (c) => {
    const position = positionParam(c);
    const plan = await body(c, shapes.tripPlan);
    const before = await mine(c);
    if (!before.shipmentId) throw new ServiceError("BAD_REQUEST");
    await settle(c, before);
    await change(c, async (q, row, me) => {
      const t = current(row, position);
      if (!t) throw new ServiceError("BAD_REQUEST");
      const again = t.state === "refunded" && plan.attempt === t.attempt + 1;
      if (!again && (t.state || plan.attempt !== t.attempt)) throw new ServiceError("ALREADY_APPLIED");
      if (again && row.trips.length >= SIZES.attempts) throw new ServiceError("LIMIT_EXCEEDED");
      const { mode = t.box.mode, ...terms } = plan.terms;
      const next: TripRow = {
        ...t,
        id: crypto.randomUUID(),
        attempt: plan.attempt,
        box: { plan: terms, mode, from: plan.giver },
        waybillId: null,
        state: null,
        pickedAt: null,
        deliveredAt: null,
        closedAt: null,
        root: null,
        seenLedger: null,
        seenAt: null,
      };
      // A try the ledger never had is written anew. A refunded one stays, with its own carrier.
      if (again)
        await q(sql`UPDATE steed_ship_trip SET live = 0 WHERE scope = ${scope} AND id = ${t.id}`);
      else await q(sql`DELETE FROM steed_ship_trip WHERE scope = ${scope} AND id = ${t.id}`);
      row.trips = [...row.trips.filter((o) => again || o !== t), next];
      if (plan.newCarrier)
        await q(sql`DELETE FROM steed_ship_invite WHERE scope = ${scope} AND shipment_id = ${row.id}
          AND slot = ${`carrier:${position}`}`);
      seat(row, next, await invitesOf(ctx, q, [row.id]));
      if (plan.giver === "carrier" && !next.giver) throw new ServiceError("BAD_REQUEST");
      await insertTrip(ctx, q, row.id, next);
      await note(ctx, q, row, me, again ? "trip.replaced" : "plan.changed", position);
    });
    return shown(c);
  });

  app.post("/shipments/:id/reports", async (c) => {
    const me = company(c);
    const report = await body(c, shapes.report);
    const before = await mine(c, seen.by);
    const { waybill } = await signedReport(report, me);
    const { ledger } = await follow([before]);
    const waiting = before.trips.some((t) => t.waybillId === waybill && !t.state);
    let filed: Report | undefined;
    await change(
      c,
      async (q, row) => {
        // The waybill may be there. Without Stellar nobody can say.
        if (waiting && ledger.stale) throw new ServiceError("PENDING_CHAIN");
        const result = await fileReport(ctx, q, row, me, report);
        filed = { ...result.filed, signer: (await companies(ctx, q, [me]))(me) };
        if (result.again) return "same";
        await note(ctx, q, row, me, "report.filed", result.position);
      },
      "member",
    );
    return c.json(filed, 201);
  });

  // A link reader has no session. Every refusal is the same 404, so a guess learns nothing.
  const shared = new Hono();
  shared.get("/invite", async (c) => {
    const token = c.req.header("steed-invite") ?? "";
    if (!digits.test(token)) throw new ServiceError("NOT_FOUND");
    return c.json(
      await db.read(async (q) => {
        const { invite, row } = await invitation(q, token);
        if (invite.acceptedBy) throw new ServiceError("NOT_FOUND");
        if (invite.expiresAt <= now()) throw new ServiceError("EXPIRED");
        return previewView(ctx, q, row, invite);
      }),
    );
  });
  shared.get("/:shipmentId", async (c) => {
    const id = c.req.param("shipmentId");
    const token = c.req.header("steed-read") ?? "";
    const get = () =>
      db.read(async (q) => {
        const [row] = digits.test(id) && digits.test(token) ? await load(ctx, q, seen.byLink(id)) : [];
        if (!row?.readDigest || !equalToken(row.readDigest, digest(token)))
          throw new ServiceError("NOT_FOUND");
        return row;
      });
    let row = await get();
    const { ledger, changed } = await follow([row]);
    if (changed) row = await get();
    return c.json(await db.read((q) => sharedView(ctx, q, row, ledger)));
  });

  return {
    /** Mount after the API's session check. It runs before every route here and says who is asking. */
    mount: <E extends Env & ActorEnv>(api: Hono<E>) => void api.route("/", app as unknown as Hono<E>),
    shared,
    sweep,
  };
}

/** What every shipment route answers when the shipment tables are not there. v1 is not affected. */
export function closedRoutes() {
  const app = new Hono();
  for (const path of ["/company", "/shipments", "/shipments/*", "/invites/*", "/private/*"])
    app.all(path, () => {
      throw new ServiceError("SERVICE_UNAVAILABLE");
    });
  const shared = new Hono();
  shared.all("*", () => {
    throw new ServiceError("SERVICE_UNAVAILABLE");
  });
  return {
    mount: <E extends Env & ActorEnv>(api: Hono<E>) => void api.route("/", app as unknown as Hono<E>),
    shared,
    sweep: async () => {},
  };
}
