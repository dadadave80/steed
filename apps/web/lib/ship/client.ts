// The shipment pages' own way to the Steed server. Every private request names its seat, and an answer made for
// another company is thrown away.
import { type Session, walletMessage } from "@steed/accounts/protocol";
import type { AuthRequest, Ceremony, ChallengeResponse } from "@steed/accounts/wire";
import type { Outcome, ResultPage } from "@steed/sdk/private-wire";
import type { ShipmentLink } from "@steed/sdk/shipment";
import type { Company, Report, SharedShipment, ShipError, Shipment } from "@steed/sdk/shipment-wire";
import { about, asOf } from "./asked";
import type { FakeApi } from "./fake";
import { type Ground, withPrivate, withPrivateReader } from "./private/adapter";
import { browserShelf } from "./private/book";
import { privateReader, privateWire } from "./private/wire";
import { StoreFault } from "./store";
import { type Seat, type ShipApi, ShipFault } from "./types";

type Net = {
  fetch(url: string, init: RequestInit): Promise<Response>;
  origin(): string;
  wait(ms: number): Promise<void>;
  /** Whether this browser made the seat's company, so it can sign in by itself. */
  own(seat: Seat): boolean | Promise<boolean>;
  /** What makes and checks an address for an order. Left out: this browser's own passkeys. */
  stops?: Ground;
};
type Way = { headers?: Record<string, string>; body?: unknown; credentials?: RequestCredentials };
type Open = { address: string; csrf: string };
export type PublicApi = Pick<ShipApi, "shared" | "preview"> & {
  /** What a private order's full link opens. The key in the link is not sent. */
  full(link: ShipmentLink): Promise<SharedShipment & Pick<Shipment, "badReports">>;
  /** What a result link opens, from the secret in it. */
  result(secret: string): Promise<ResultPage & { outcome: Outcome }>;
};

const noSession = () => new ShipFault(401, "NO_SESSION", "Your sign-in ran out after an hour.");
const other = () =>
  new ShipFault(409, "OTHER_COMPANY", "This answer was for another company. Nothing is shown.", true);
const atWrongSite = [
  "Steed does not take sign-ins from this web address.",
  "The address of this page is the cause, not your account. If it starts with 127.0.0.1, open it at localhost.",
] as const;
const wrongSite = () => new ShipFault(403, "WRONG_SITE", atWrongSite[0]);
const part = encodeURIComponent;

export function shipClient(net: Net) {
  const open = new Map<Seat["n"], Open>();
  let closed = false;
  let close = () => {};
  /** Fails when the client closes, so nothing waits for a wallet after that. */
  const shut = new Promise<never>((_, fail) => {
    close = () => {
      closed = true;
      fail(noSession());
    };
  });
  shut.catch(() => {});
  const stillOpen = () => {
    if (closed) throw noSession();
  };
  // Sign-ins wait for each other: the server refuses new sessions while its few database connections are busy.
  let last: Promise<unknown> = Promise.resolve();

  async function ask<T>(path: string, { headers, body, credentials = "same-origin" }: Way): Promise<T> {
    let response: Response;
    let answer: unknown;
    try {
      response = await net.fetch(`${net.origin()}/api/v1${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Accept: "application/json",
          ...(body === undefined
            ? {}
            : { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials,
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      answer = await response.json();
    } catch {
      throw new ShipFault(0, "NO_ANSWER", "Steed is not answering.", true);
    }
    if (response.ok) return answer as T;
    // The sign-in routes answer {code}. Every other route answers {error: {code, message, retryable}}.
    const said = (answer ?? {}) as Partial<ShipError> & { code?: string };
    throw new ShipFault(
      response.status,
      said.error?.code ?? said.code ?? "SERVICE_UNAVAILABLE",
      said.error?.message ?? "",
      said.error?.retryable ?? response.status >= 500,
    );
  }
  const seated = (seat: Pick<Seat, "n">, csrf?: string) => ({
    "Steed-Seat": String(seat.n),
    ...(csrf ? { "X-CSRF-Token": csrf } : {}),
  });

  async function enter(seat: Seat): Promise<Open> {
    stillOpen();
    const { address } = seat.signer;
    const guest = await ask<Session>("/guest-sessions", { headers: seated(seat), body: {} }).catch(
      (error: unknown) => {
        // No company is named yet, so the server can only have refused the web address of this page.
        throw error instanceof ShipFault && error.status === 403 ? wrongSite() : error;
      },
    );
    stillOpen();
    if (guest.principalId === address) return { address, csrf: guest.csrfToken };
    const headers = seated(seat, guest.csrfToken);
    const ceremony: Ceremony = { purpose: "external", address };
    const challenge = await ask<ChallengeResponse>("/auth/challenges", { headers, body: ceremony });
    if (challenge.purpose !== "external") throw other();
    stillOpen();
    const signature = await Promise.race([
      seat.signer.message(walletMessage(net.origin(), address, challenge.nonce, challenge.expires)),
      shut,
    ]);
    const body: AuthRequest = { challengeId: challenge.challengeId, signature };
    const { session } = await ask<{ session: Session }>("/auth/verify", { headers, body });
    if (session.principalId !== address) throw other();
    return { address, csrf: session.csrfToken };
  }
  /** Signs a company in to its seat, after every sign-in asked for before it. A wallet shows one message to sign. */
  async function signIn(seat: Seat): Promise<void> {
    stillOpen();
    const turn = last.then(async () => {
      if (open.get(seat.n)?.address === seat.signer.address) return;
      for (let again = (await net.own(seat)) ? 3 : 0; ; again--)
        try {
          open.set(seat.n, await enter(seat));
          return;
        } catch (error) {
          const busy = error instanceof ShipFault && (error.status === 429 || error.status === 503);
          if (!busy || error.code === "SPONSOR_PAUSED") throw error;
          if (again <= 0)
            throw new ShipFault(error.status, "BUSY", "Busy. Try again in a minute.", true);
          await net.wait(1000);
        }
    });
    last = turn.catch(() => {});
    return turn;
  }
  /** Finds a session this browser still has for the seat. Signs nothing. */
  async function resume(seat: Seat): Promise<Open | null> {
    const held = open.get(seat.n);
    if (held?.address === seat.signer.address) return held;
    const session = await ask<Session | null>("/session", { headers: seated(seat) });
    if (session?.principalId !== seat.signer.address) return null;
    const found = { address: seat.signer.address, csrf: session.csrfToken };
    open.set(seat.n, found);
    return found;
  }
  async function enterOnce(seat: Seat): Promise<Open> {
    const found = await resume(seat);
    if (found) return found;
    if (!(await net.own(seat))) throw noSession();
    await signIn(seat);
    return open.get(seat.n) as Open;
  }
  /** Ends the seat's session on the server, whoever holds it. Throws when the server did not say that it ended. */
  async function signOut(n: Seat["n"]): Promise<void> {
    // A sign-in on its way would open the seat again behind this.
    await last;
    // Another tab may have signed this seat in again, so the token is asked for and not remembered.
    const session = await ask<Session | null>("/session", { headers: seated({ n }) });
    if (session)
      await ask("/guest-sessions/logout", {
        headers: seated({ n }, session.csrfToken),
        body: {},
      }).catch((error: unknown) => {
        if (!(error instanceof ShipFault && error.status === 401)) throw error;
      });
    open.delete(n);
  }

  async function call<T>(seat: Seat, path: string, body?: unknown, key?: string): Promise<T> {
    stillOpen();
    let session = await enterOnce(seat);
    for (let again = true; ; again = false)
      try {
        stillOpen();
        const answer = await ask<T>(path, {
          headers: { ...seated(seat, session.csrf), ...(key ? { "Idempotency-Key": key } : {}) },
          body,
        });
        // What asked for this is gone, and must keep nothing of it.
        stillOpen();
        const me = (answer as { me?: unknown } | null)?.me;
        if (me !== undefined && me !== seat.signer.address) {
          open.delete(seat.n);
          throw other();
        }
        return answer;
      } catch (error) {
        // Neither of these did anything: the session ran out, or another tab signed this seat in again.
        const out = error instanceof ShipFault && (error.status === 401 || error.status === 403);
        if (!out || !again || closed) throw error;
        open.delete(seat.n);
        const next = await enterOnce(seat);
        if (next.csrf === session.csrf) throw error;
        session = next;
      }
  }
  /** Reads who an answer was made for, and throws it away if that is not this seat. */
  async function mine<T>(seat: Seat, answer: Promise<T>, who: (answer: T) => unknown): Promise<T> {
    const value = await answer;
    if (who(value) === seat.signer.address) return value;
    open.delete(seat.n);
    throw other();
  }

  const reader = (headers: Record<string, string>): Pick<ShipApi, "shared" | "preview"> => ({
    shared: (shipmentId, token) =>
      ask(`/public/shipments/${part(shipmentId)}`, {
        headers: { ...headers, "Steed-Read": token },
        credentials: "omit",
      }),
    preview: (token) =>
      ask("/public/shipments/invite", {
        headers: { ...headers, "Steed-Invite": token },
        credentials: "omit",
      }),
  });
  function shipApi(acting: Seat): ShipApi {
    // An address made for one order never signs in. Its company does.
    const seat = acting.usual ?? acting;
    const shipment = (path: string, body?: unknown, key?: string) =>
      mine(seat, call<Shipment>(seat, path, body, key), (s) => s?.me);
    /** Every answer about one shipment is about the one that was asked for. */
    const one = async (id: string, path = "", body?: unknown) =>
      asOf(about(id, await shipment(`${at(id)}${path}`, body)));
    const company = (body?: unknown) =>
      mine(seat, call<Company>(seat, "/company", body), (c) => c?.address);
    const at = (id: string) => `/shipments/${part(id)}`;
    const old: ShipApi = {
      ...reader(seated(seat)),
      company: () => company(),
      nameCompany: (name) => company({ name }),
      list: (before) => call(seat, `/shipments${before ? `?before=${part(before)}` : ""}`),
      create: (draft, key) => shipment("/shipments", draft, key),
      get: (id) => one(id),
      savePlan: (id, revision, draft) => one(id, "/plan", { revision, ...draft }),
      remove: async (id) => void (await call(seat, `${at(id)}/delete`, {})),
      invite: async (id, invites) =>
        (
          await call<{ invites: Awaited<ReturnType<ShipApi["invite"]>> }>(seat, `${at(id)}/invites`, {
            invites,
          })
        ).invites,
      removeInvite: (id, slot) => one(id, "/invites/remove", { slot }),
      accept: (token) => call(seat, "/invites/accept", { token }),
      seal: (id, key, shipmentId) => one(id, "/seal", { key, shipmentId }),
      link: (id, position, attempt, waybillId) =>
        one(id, `/trips/${position}/waybill`, { attempt, waybillId }),
      saveTrip: (id, position, plan) => one(id, `/trips/${position}/plan`, plan),
      report: (id, report) =>
        mine(seat, call<Report>(seat, `${at(id)}/reports`, report), (r) => r?.signer?.address),
    };
    const wire = privateWire(call, seat);
    return withPrivate(seat, old, wire, privateReader(ask, seated(seat)), browserShelf, net.stops);
  }
  /** close: from then on no company signs in or asks for anything here. Only signOut still works. */
  const publicApi = withPrivateReader(reader({}), privateReader(ask, {}));
  return { shipApi, signIn, signOut, close, publicApi, resume };
}

const live = shipClient({
  fetch: (url, init) => fetch(url, init),
  origin: () => location.origin,
  wait: (ms) => new Promise((done) => setTimeout(done, ms)),
  own: async (seat) => (await import("./wallet")).madeHere(seat),
});

/** In a fake build the server is in this page. The test is written out here so every other build drops the import. */
const standIn =
  process.env.NEXT_PUBLIC_STEED_SHIP_FAKE === "1"
    ? async () => (await (await import("./fake")).pageWorld()).api
    : null;
function pretend<T extends object>(find: () => Promise<T>): T {
  return new Proxy({} as T, {
    get: (_, name) =>
      // An object with a then would be taken for a promise.
      name === "then"
        ? undefined
        : async (...given: unknown[]) => {
            const api = (await find()) as Record<PropertyKey, (...given: unknown[]) => unknown>;
            return api[name]?.(...given);
          },
  });
}

/** The pretend server as this seat's company. An address made for one order asks as its company. */
export const asSeat = (api: FakeApi, { usual, ...seat }: Seat) =>
  usual ? api.as(usual.signer.address, usual) : api.as(seat.signer.address, seat);
/** The server, asked as this seat's company. A company this browser made signs in by itself when it has to. */
export const shipApi = (seat: Seat): ShipApi =>
  standIn ? pretend(async () => asSeat(await standIn(), seat)) : live.shipApi(seat);
/** What a link reader may ask, with no company and no cookie. */
export const publicApi: PublicApi = standIn
  ? pretend(async () => (await standIn()).reader)
  : live.publicApi;
/** Signs a company in to its seat. Call it for a wallet only when its owner presses a button. */
export const signIn = (seat: Seat): Promise<void> => (standIn ? Promise.resolve() : live.signIn(seat));
/** Signs a seat out on the server. Throws when the server did not say that it did. */
export const signOut = (n: Seat["n"]): Promise<void> => (standIn ? Promise.resolve() : live.signOut(n));
/** Ends this page's client. No company signs in or asks for anything again until the page is loaded anew. */
export const close = (): void => live.close();
/** Whether this browser still has a session for the seat's company. Signs nothing. */
export const signedIn = async (seat: Seat): Promise<boolean> =>
  standIn ? true : (await live.resume(seat)) !== null;

const steedAway = [
  "Steed is not answering.",
  "Money and proofs are on Stellar and are not affected. A shared link still checks.",
] as const;
const said: Record<string, readonly [string, string]> = {
  NO_ANSWER: steedAway,
  SERVICE_UNAVAILABLE: steedAway,
  UNAVAILABLE: steedAway,
  BUSY: ["Busy. Try again in a minute.", ""],
  LIMIT_EXCEEDED: [
    "Steed is full right now.",
    "New shipments are paused for everyone. Shared links, money and the earlier demos still work.",
  ],
  SPONSOR_PAUSED: ["Steed is read-only right now.", "Nobody can sign in. Shared links still check."],
  NO_SESSION: ["Your sign-in ran out after an hour.", ""],
  OTHER_COMPANY: ["This answer was for another company. Nothing is shown.", ""],
  WRONG_SITE: atWrongSite,
  ORIGIN: atWrongSite,
  // Every kind of company may use every route, so what is left is a session that another tab replaced.
  NOT_AUTHORIZED: ["This sign-in was replaced or has ended.", "Load the page again, then sign in."],
  SIGN_IN: ["Steed did not accept the signature.", "Nobody was signed in. Try again."],
  STALE_REVISION: ["This plan changed somewhere else. Load it again.", ""],
  PENDING_CHAIN: ["Stellar did not answer, so nothing was changed.", ""],
};
/** The headline and the line under it for a fault. None of them is a refusal by the contract. */
export function faultWords(error: unknown): readonly [string, string] {
  if (error instanceof StoreFault) return [error.message, ""];
  if (!(error instanceof ShipFault)) return ["Something broke on this page.", "Load it again."];
  return said[error.code] ?? [error.message || "Steed could not do this.", ""];
}
