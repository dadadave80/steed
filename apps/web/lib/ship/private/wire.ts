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
    async create(order) {
      const facts = await ask<OrderFacts>("/private/orders", order);
      if (facts.ref === order.ref) return facts;
      throw new ShipFault(409, "OTHER_SHIPMENT", "This answer was about another order.", true);
    },
    get: (ref, since = 0) => one(ref, since ? `?since=${since}` : ""),
    remove: async (ref) => void (await ask<Mine>(at(ref, "/delete"), {})),
    invite: async (ref, invites) =>
      (
        await ask<Mine & { invites: { slot: string; expiresAt: number }[] }>(at(ref, "/invites"), {
          invites,
        })
      ).invites,
    uninvite: async (ref, slot, round) =>
      void (await ask<Mine>(at(ref, "/invites/remove"), { slot, round })),
    pages: async (ref, pages) => void (await ask<Mine>(at(ref, "/pages"), pages)),
    waybill: (ref, trip) => one(ref, "/waybill", trip),
    forgetWaybill: (ref, trip) => one(ref, "/waybill/remove", trip),
    report: async (ref, report) =>
      (await ask<Mine & { report: ReportFacts }>(at(ref, "/reports"), report)).report,
    accept: (answer) => ask<Mine & { ref: string; seat: MySeat }>("/private/invites/accept", answer),
    open: (token) => ask<Mine & { ref: string; seat: MySeat }>("/private/invites/open", { token }),
    forgetName: () => ask<Mine & { kept: boolean }>("/private/names/forget", {}),
    result: async (ref, result) => void (await ask<Mine>(at(ref, "/result"), result)),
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
