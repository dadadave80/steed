// A private order as the screens know it: what this browser opened, beside what the server has read on Stellar. The
// server's part never adds a word, a company or a try. It says how the tries of the page stand, and nothing more.
import { hashParts } from "@steed/schema";
import type {
  Named,
  OrderFacts,
  PagePlace,
  PageTrip,
  ReportFacts,
  TripFacts,
} from "@steed/sdk/private-wire";
import { parseReport } from "@steed/sdk/shipment";
import type { Company, Report, Shipment, Summary, Terms, Trip } from "@steed/sdk/shipment-wire";
import { type PasskeyProof, reportSigner } from "@steed/sdk/statement";
import { checkStatement, type Statement } from "@steed/sdk/stop-address";
import { openReport } from "./pages";

/** Asks Stellar whether this passkey opens the company now. */
export type Owns = (owner: PasskeyProof & { address: string }) => Promise<"yes" | "no" | "silent">;
export const ownsOnStellar: Owns = async (owner) =>
  (await import("@steed/accounts/owned")).ownsNow(owner);

/** What was opened of an order. */
export type Shown = {
  ref: string;
  /** The address that the reader's company acts with here. */
  me: string;
  shipper: Named;
  number: string;
  goods: Shipment["goods"];
  tripCount: number;
  revision: number;
  places: PagePlace[];
  trips: PageTrip[];
  /** What the reader's own company signed about its address, by the stop. */
  own?: ReadonlyMap<number, Statement>;
  /** The key of one try's reports. */
  reportKey(tried: { position: number; attempt: number }): string | undefined;
};

const triedAs = (t: { position: number; attempt: number }) => `${t.position}/${t.attempt}`;
const said = new Map<string, Promise<boolean>>();
/** Whether a company and the address made for it signed for each other at this stop. Kept under all that was checked. */
export function signedAt(ref: string, position: number, statement: Statement): Promise<boolean> {
  const about = JSON.stringify([ref, position, statement]);
  const known = said.get(about);
  if (known) return known;
  const answer = checkStatement({ ref, slot: `stop:${position}` }, statement).then(
    (proof) => proof !== null,
    () => false,
  );
  said.set(about, answer);
  return answer;
}
/** Whether every statement on a page checks. One that does not makes the whole page count as not opened. */
export const allSigned = async (ref: string, places: readonly PagePlace[]) =>
  (await Promise.all(places.map((p) => !p.statement || signedAt(ref, p.position, p.statement)))).every(
    Boolean,
  );

const TERMS = ["pickupFee", "deliveryFee", "bonus", "pickupBy", "deliverBy", "proveSecs"] as const;
export const sixTerms = (t: Terms): Terms => ({
  pickupFee: t.pickupFee,
  deliveryFee: t.deliveryFee,
  bonus: t.bonus,
  pickupBy: t.pickupBy,
  deliverBy: t.deliverBy,
  proveSecs: t.proveSecs,
});
/** What the server knows of a try. Null for a try whose waybill it does not have. */
const standing = (f: TripFacts | undefined, plan: Terms) => {
  // The server learns the amounts from the ledger. Until it has seen the waybill there, the plan's are the only ones.
  const terms = (f?.state && f.terms) || plan;
  return {
    terms: sixTerms(terms),
    ...(TERMS.some((part) => terms[part] !== plan[part]) && { planned: plan }),
    logger: f?.logger ?? null,
    waybillId: f?.waybillId ?? null,
    status: f ? (f.state ?? "waiting") : "planned",
    pickedAt: f?.pickedAt ?? null,
    deliveredAt: f?.deliveredAt ?? null,
    closedAt: f?.closedAt ?? null,
    root: f?.root ?? null,
    hashes: {},
    seenLedger: f?.seenLedger ?? null,
    seenAt: f?.seenAt ?? null,
  } satisfies Partial<Trip>;
};
/** The stops and tries. Null when an address on it is not signed for: whose it is may then not be said at all. */
export async function routeOf(
  { ref, places, trips, own }: Pick<Shown, "ref" | "places" | "trips" | "own">,
  facts: readonly TripFacts[],
): Promise<Pick<Shipment, "stops" | "trips"> | null> {
  const stops = places.map(({ position, name, place, company, statement }) => {
    const mine = own?.get(position);
    const signed = statement ?? (mine && mine.address === company?.address ? mine : undefined);
    const known: Company | null = signed
      ? { address: signed.address, name: signed.name, usual: signed.company, statement: signed }
      : company;
    return { position, name, place, company: known };
  });
  for (const { position, company } of stops)
    if (company?.statement && !(await signedAt(ref, position, company.statement))) return null;
  /** A trip's giver and receiver are the companies of its stops, unless its waybill says another one. */
  const at = (position: number, on: Named | null): Company | null => {
    const company = stops.find((stop) => stop.position === position)?.company;
    return on && company?.address === on.address ? company : on;
  };
  return {
    stops,
    trips: trips.map((t) => ({
      position: t.position,
      attempt: t.attempt,
      live: t.live,
      mode: t.mode,
      carrier: t.carrier,
      giver: at(t.position - 1, t.giver),
      receiver: at(t.position, t.receiver),
      ...standing(
        facts.find((f) => triedAs(f) === triedAs(t) && f.waybillId === t.waybillId),
        t.terms,
      ),
    })),
  };
}

const NO_NOTE = "0".repeat(64);
const digest = (text: string) => hashParts("", new TextEncoder().encode(text));
const owners = new Map<string, true>();
/**
 * The reports that check, and how many do not. Only the stop that a waybill names can report on it, in its own role,
 * with its own signature, over this note and at about the time at which it was filed. A yes about a passkey is kept
 * while the page is open, under everything that it was a yes about.
 */
async function reportsOf(
  { ref, reportKey }: Pick<Shown, "ref" | "reportKey">,
  { stops, trips }: Pick<Shipment, "stops" | "trips">,
  filed: readonly ReportFacts[],
  owns: Owns,
): Promise<Pick<Shipment, "reports" | "badReports">> {
  const reports: Report[] = [];
  const bad = new Map<number, { count: number; unread: number }>();
  for (const one of filed) {
    const checked = await check(one);
    if (typeof checked !== "string") {
      reports.push(checked);
      continue;
    }
    const sum = bad.get(one.position) ?? { count: 0, unread: 0 };
    sum[checked]++;
    bad.set(one.position, sum);
  }
  async function check(one: ReportFacts): Promise<Report | "count" | "unread"> {
    const trip = trips.find((t) => triedAs(t) === triedAs(one) && t.waybillId === one.waybillId);
    const key = trip && reportKey(trip);
    const inside = key ? await openReport(key, { ref, ...one }, one.box) : null;
    const fields = inside && parseReport(inside.text);
    if (!trip || !fields) return "count";
    const { text, signature, note } = inside;
    const by = trip[fields.role];
    const fits =
      fields.waybill === one.waybillId &&
      by?.address === fields.stop &&
      one.signer === fields.stop &&
      fields.note === (note ? digest(note) : NO_NOTE) &&
      Math.abs(fields.time - one.createdAt) <= 600;
    if (!fits) return "count";
    const proof = await reportSigner(text, signature);
    if (!proof) return "count";
    if (proof !== "key") {
      const owner = { ...proof, address: fields.stop };
      const about = JSON.stringify([owner.address, proof.credentialId, proof.publicKey, proof.ruleId]);
      const answer = owners.has(about) ? "yes" : await owns(owner).catch(() => "silent" as const);
      if (answer === "silent") return "unread";
      if (answer === "no") return "count";
      owners.set(about, true);
    }
    const signer = stops.find((s) => s.company?.address === by.address)?.company ?? by;
    return {
      id: one.id,
      waybillId: one.waybillId,
      signer,
      text,
      signature,
      note,
      createdAt: one.createdAt,
    };
  }
  return {
    reports,
    ...(bad.size && {
      badReports: [...bad]
        .map(([position, sums]) => ({ position, ...sums }))
        .sort((a, b) => a.position - b.position),
    }),
  };
}

const updated = (facts: Pick<OrderFacts, "updatedAt">, editedAt = 0) =>
  Math.max(facts.updatedAt, editedAt);
/** An order that this browser opened. Null when an address in it is not signed for. */
export async function openView(
  shown: Shown,
  facts: OrderFacts,
  role: Shipment["role"],
  { owns, sealed, editedAt }: { owns: Owns; sealed?: string; editedAt?: number },
): Promise<Shipment | null> {
  const route = await routeOf(shown, facts.trips);
  if (!route) return null;
  const { ref, me, revision, number, goods, shipper, tripCount } = shown;
  return {
    id: ref,
    privacy: "open",
    shipmentId: sealed ?? null,
    me,
    role,
    revision,
    number,
    goods,
    shipper,
    tripCount,
    ...route,
    ...(await reportsOf(shown, route, facts.reports ?? [], owns)),
    ledger: facts.ledger,
    createdAt: facts.createdAt,
    updatedAt: updated(facts, editedAt),
    expiresAt: facts.expiresAt,
  };
}
/** The address that a company acts with in an order, as the server has it. */
export const actsAs = ({ me, mine }: Pick<OrderFacts, "me" | "mine">) =>
  [...mine].sort((a, b) => b.acceptedAt - a.acceptedAt)[0]?.signs ?? me;
/**
 * An order whose words this browser cannot open: the shipper's address, and the tries that the server has read on
 * Stellar. That is enough to take money back, and for nothing else.
 */
export function closedView(facts: OrderFacts, sealed?: string): Shipment {
  const trips = facts.trips.flatMap((f): Trip[] =>
    f.terms
      ? [
          {
            position: f.position,
            attempt: f.attempt,
            live: !facts.trips.some((t) => t.position === f.position && t.attempt > f.attempt),
            mode: "other",
            carrier: { address: f.carrier, name: null },
            giver: { address: f.giver, name: null },
            receiver: { address: f.receiver, name: null },
            ...standing(f, f.terms),
          },
        ]
      : [],
  );
  return {
    id: facts.ref,
    privacy: "closed",
    shipmentId: sealed ?? null,
    me: facts.role === "shipper" ? facts.me : actsAs(facts),
    role: facts.role,
    revision: facts.revision,
    number: "",
    goods: [],
    shipper: { address: facts.shipper, name: null },
    tripCount: Math.max(0, ...facts.trips.map((t) => t.position)),
    stops: [],
    trips: trips.sort((a, b) => a.position - b.position || a.attempt - b.attempt),
    reports: [],
    ledger: facts.ledger,
    createdAt: facts.createdAt,
    updatedAt: updated(facts),
    expiresAt: facts.expiresAt,
  };
}
/** An order as one row of a list. */
export const rowOf = ({
  id,
  number,
  role,
  shipper,
  tripCount,
  trips,
  updatedAt,
  privacy,
  me,
}: Shipment): Summary => ({ id, number, role, shipper, tripCount, trips, updatedAt, privacy, me });
