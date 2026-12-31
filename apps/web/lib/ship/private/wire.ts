// The private routes over HTTP. ask and call are client.ts's own, with its sessions, its seat header and its faults.
import type {
  InviteFacts,
  MySeat,
  OrderFacts,
  OrderPage,
  PrivateReader,
  PrivateWire,
  ReportFacts,
} from "@steed/sdk/private-wire";
import { type Seat, ShipFault } from "../types";

type Way = { headers?: Record<string, string>; body?: unknown; credentials?: RequestCredentials };
type Mine = { me: string };

/**
 * Every body is written out field by field. An object of the book has the order's words and prices beside what its route
 * takes, and none of them may go along by being passed on.
 */
export function privateWire(
  call: <T>(seat: Seat, path: string, body?: unknown, key?: string) => Promise<T>,
  seat: Seat,
): PrivateWire {
  const at = (ref: string, path = "") => `/private/orders/${encodeURIComponent(ref)}${path}`;
  const ask = <T>(path: string, body?: unknown) => call<T>(seat, path, body);
  /** An answer about another order is thrown away, as asked.ts does for the older ones. */
  const one = async (ref: string, path = "", body?: unknown) => {
    const facts = await ask<OrderFacts>(at(ref, path), body);
    if (facts.ref === ref) return facts;
    throw new ShipFault(409, "OTHER_SHIPMENT", "This answer was about another order.", true);
  };
  return {
    list: (before) =>
      ask<OrderPage>(`/private/orders${before ? `?before=${encodeURIComponent(before)}` : ""}`),
    async create({ ref, read }) {
      const facts = await ask<OrderFacts>("/private/orders", { ref, read });
      if (facts.ref === ref) return facts;
      throw new ShipFault(409, "OTHER_SHIPMENT", "This answer was about another order.", true);
    },
    get: (ref, since = 0) => one(ref, since ? `?since=${since}` : ""),
    remove: async (ref) => void (await ask<Mine>(at(ref, "/delete"), {})),
    invite: async (ref, invites) =>
      (
        await ask<Mine & { invites: { slot: string; expiresAt: number }[] }>(at(ref, "/invites"), {
          invites: invites.map(({ slot, round, digest, revision, box }) => ({
            ...{ slot, round, digest, revision, box },
          })),
        })
      ).invites,
    uninvite: async (ref, slot, round) =>
      void (await ask<Mine>(at(ref, "/invites/remove"), { slot, round })),
    pages: async (ref, { full, seats }) =>
      void (await ask<Mine>(at(ref, "/pages"), {
        ...(full && { full: { revision: full.revision, box: full.box } }),
        ...(seats && {
          seats: seats.map(({ slot, round, revision, box }) => ({ slot, round, revision, box })),
        }),
      })),
    waybill: (ref, { position, attempt, waybillId, carrier, giver, receiver, was }) =>
      one(ref, "/waybill", { position, attempt, waybillId, carrier, giver, receiver, was }),
    forgetWaybill: (ref, { position, attempt, was }) =>
      one(ref, "/waybill/remove", { position, attempt, was }),
    report: async (ref, { position, attempt, waybillId, box }) =>
      (
        await ask<Mine & { report: ReportFacts }>(at(ref, "/reports"), {
          ...{ position, attempt, waybillId, box },
        })
      ).report,
    accept: ({ token, reply, signs, kept, held }) =>
      ask<Mine & { ref: string; seat: MySeat }>("/private/invites/accept", {
        ...{ token, reply, signs, kept, held },
      }),
    open: (token) => ask<Mine & { ref: string; seat: MySeat }>("/private/invites/open", { token }),
    forgetName: () => ask<Mine & { kept: boolean }>("/private/names/forget", {}),
    result: async (ref, { digest, box, trips }) =>
      void (await ask<Mine>(at(ref, "/result"), { digest, box, trips })),
  };
}
export function privateReader(
  ask: <T>(path: string, way: Way) => Promise<T>,
  headers: Record<string, string>,
): PrivateReader {
  const read = <T>(path: string, name: "Steed-Invite" | "Steed-Read", token: string) =>
    ask<T>(`/public/shipments/private/${path}`, {
      headers: { ...headers, [name]: token },
      credentials: "omit",
    });
  return {
    invite: (token) => read<InviteFacts>("invite", "Steed-Invite", token),
    full: (token) => read("full", "Steed-Read", token),
    result: (token) => read("result", "Steed-Read", token),
  };
}
