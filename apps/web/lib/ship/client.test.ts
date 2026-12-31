import { afterEach, beforeEach, expect, test } from "bun:test";
import { walletMessage } from "@steed/accounts/protocol";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import { Keypair } from "@stellar/stellar-sdk";
import { faultWords, shipApi, shipClient } from "./client";
import { fakeSeats } from "./fake";
import { DRAFT, SHIPMENT } from "./sample";
import { StoreFault } from "./store";
import { type Seat, ShipFault } from "./types";

const ORIGIN = "https://steed.test";
const seats = fakeSeats();
const shipper = seats[0] as Seat;
const carrier = seats[1] as Seat;

type Asked = {
  path: string;
  method: string;
  seat: string | null;
  headers: Headers;
  init: RequestInit;
  text: string;
};
/** A server with one session for each seat, as the seat header picks a cookie. */
function server() {
  const asked: Asked[] = [];
  const cookies = new Map<string, { principalId: string | null; csrfToken: string }>();
  const challenges = new Map<string, { address: string; nonce: string }>();
  let [made, guests, most] = [0, 0, 0];
  const world = {
    asked,
    cookies,
    /** Answers to give before the real one, by path. */
    first: new Map<string, (Response | Error)[]>(),
    answer(asked: Asked): unknown {
      const me = cookies.get(asked.seat ?? "")?.principalId;
      if (asked.path !== "/private/orders")
        return { ...SHIPMENT, me, id: asked.path.split("/")[2] ?? SHIPMENT.id };
      const { ledger, createdAt, updatedAt, expiresAt } = SHIPMENT;
      const { ref } = JSON.parse(asked.text);
      return {
        ...{ me, ref, role: "shipper", shipper: me, revision: 0, trips: [], mine: [] },
        ...{ ledger, createdAt, updatedAt, expiresAt },
      };
    },
    most: () => most,
    async fetch(url: string, init: RequestInit = {}) {
      const headers = new Headers(init.headers);
      const path = url.slice(`${ORIGIN}/api/v1`.length);
      const seat = headers.get("Steed-Seat");
      const one = {
        path,
        method: init.method ?? "GET",
        seat,
        headers,
        init,
        text: String(init.body ?? ""),
      };
      asked.push(one);
      if (path === "/guest-sessions") most = Math.max(most, ++guests);
      await Bun.sleep(1);
      if (path === "/guest-sessions") guests--;
      const early = world.first.get(path)?.shift();
      if (early instanceof Error) throw early;
      if (early) return early;
      const held = cookies.get(seat ?? "");
      const json = (body: unknown, status = 200) => Response.json(body, { status });
      const fail = (status: number, code: string) =>
        json({ error: { code, message: code, retryable: false } }, status);
      if (path.startsWith("/public/")) return json({ path });
      if (path === "/session") return json(held ?? null);
      if (path === "/guest-sessions") {
        const session = held ?? { principalId: null, csrfToken: `csrf-${++made}` };
        cookies.set(seat ?? "", session);
        return json(session);
      }
      if (!held) return fail(401, "NO_SESSION");
      if (one.method === "POST" && headers.get("X-CSRF-Token") !== held.csrfToken)
        return fail(403, "NOT_AUTHORIZED");
      const body = one.text ? JSON.parse(one.text) : null;
      if (path === "/auth/challenges") {
        const id = crypto.randomUUID();
        challenges.set(id, { address: body.address, nonce: `nonce-${id}` });
        return json({ challengeId: id, purpose: "external", nonce: `nonce-${id}`, expires: 1900000000 });
      }
      if (path === "/auth/verify") {
        const challenge = challenges.get(body.challengeId);
        const fits =
          challenge &&
          Keypair.fromPublicKey(challenge.address).verifyMessage(
            walletMessage(ORIGIN, challenge.address, challenge.nonce, 1900000000),
            Uint8Array.from(atob(body.signature), (c) => c.charCodeAt(0)),
          );
        if (!fits) return json({ code: "SIGN_IN" }, 403);
        const session = { principalId: challenge.address, csrfToken: `csrf-${++made}` };
        cookies.set(seat ?? "", session);
        return json({ account: { mode: "external", address: challenge.address, owners: [] }, session });
      }
      if (path === "/guest-sessions/logout") {
        cookies.delete(seat ?? "");
        return json({ ok: true });
      }
      if (!held.principalId) return fail(403, "NOT_AUTHORIZED");
      return json(world.answer(one));
    },
  };
  return world;
}
let site = server();
const waits: number[] = [];
const client = (own = true) =>
  shipClient({
    fetch: (url, init) => site.fetch(url, init),
    origin: () => ORIGIN,
    wait: async (ms) => void waits.push(ms),
    own: async () => own,
  });
const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
beforeEach(() => {
  site = server();
  waits.length = 0;
  const kept = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
      removeItem: (key: string) => void kept.delete(key),
    },
  });
});
afterEach(() => {
  if (before) Object.defineProperty(globalThis, "localStorage", before);
  else Reflect.deleteProperty(globalThis, "localStorage");
});
const fault = (code: string) => (error: unknown) => error instanceof ShipFault && error.code === code;
async function caught(run: Promise<unknown>) {
  try {
    await run;
  } catch (error) {
    return error;
  }
  throw Error("It did not throw.");
}

test("an_answer_for_another_company_is_refused", async () => {
  const api = client().shipApi(shipper);
  await api.get("a");
  const right = site.answer;
  site.answer = () => ({ ...SHIPMENT, me: carrier.signer.address });
  expect(fault("OTHER_COMPANY")(await caught(api.get("a")))).toBe(true);
  expect(fault("OTHER_COMPANY")(await caught(api.create(DRAFT, "order-204-key")))).toBe(true);
  site.answer = () => ({ address: carrier.signer.address, name: "Brine Line Marine" });
  expect(fault("OTHER_COMPANY")(await caught(api.company()))).toBe(true);
  site.answer = () => ({
    shipments: [],
    next: null,
    ledger: SHIPMENT.ledger,
    me: carrier.signer.address,
  });
  expect(fault("OTHER_COMPANY")(await caught(api.list()))).toBe(true);
  // A Shipment with no me at all is not this company's either.
  site.answer = () => ({ ...SHIPMENT, me: undefined });
  expect(fault("OTHER_COMPANY")(await caught(api.get("a")))).toBe(true);
  // Nothing of it was kept: the next call asks again, and gets its own answer.
  site.answer = right;
  const before = site.asked.filter((a) => a.path === "/shipments/a").length;
  expect((await api.get("a")).me).toBe(shipper.signer.address);
  expect(site.asked.filter((a) => a.path === "/shipments/a")).toHaveLength(before + 1);
});

test("an answer about another shipment is refused", async () => {
  const api = client().shipApi(shipper);
  const calls = {
    get: () => api.get("a"),
    savePlan: () => api.savePlan("a", 1, DRAFT),
    seal: () => api.seal("a", "00", "11"),
    link: () => api.link("a", 1, 0, "22"),
    saveTrip: () =>
      api.saveTrip("a", 1, {
        attempt: 0,
        terms: SHIPMENT.trips[0]!.terms,
        newCarrier: false,
        giver: "stop",
      }),
    removeInvite: () => api.removeInvite("a", "stop:0"),
  };
  for (const call of Object.values(calls)) expect((await call()).id).toBe("a");
  site.answer = () => ({ ...SHIPMENT, id: "b", me: shipper.signer.address });
  for (const [name, call] of Object.entries(calls)) {
    const error = await caught(call());
    expect([name, fault("OTHER_SHIPMENT")(error)]).toEqual([name, true]);
    expect(faultWords(error)[0]).toBe("This answer was about another shipment. Nothing is shown.");
  }
});

test("a trip that has not changed is still read at the ledger's own time, so what counts from it goes on", async () => {
  const api = client().shipApi(shipper);
  const [one, two] = SHIPMENT.trips as [Trip, Trip];
  const trips = [
    { ...one, seenAt: 100 },
    { ...two, seenAt: null },
  ];
  const seen = async (ledger: Partial<Shipment["ledger"]>) => {
    const answer = { ...SHIPMENT, trips, id: "a", me: shipper.signer.address };
    site.answer = () => ({ ...answer, ledger: { ...SHIPMENT.ledger, ...ledger } });
    return (await api.get("a")).trips.map((t) => t.seenAt);
  };
  expect(await seen({ at: 115, stale: false })).toEqual([115, null]);
  // An old copy of the ledger, or none, says nothing new.
  expect(await seen({ at: 115, stale: true })).toEqual([100, null]);
  expect(await seen({ at: null, stale: false })).toEqual([100, null]);
  expect(await seen({ at: 90, stale: false })).toEqual([100, null]);
});

test("every_request_names_its_seat", async () => {
  const live = client();
  const calls = (seat: Seat) => {
    const api = live.shipApi(seat);
    return [
      api.get("a"),
      api.savePlan("a", 1, DRAFT),
      api.create(DRAFT, "order-204-key"),
      api.removeInvite("a", "stop:0"),
      api.seal("a", "00", "11"),
      api.link("a", 1, 0, "22"),
    ];
  };
  await Promise.all([...calls(shipper), ...calls(carrier)]);
  expect(new Set(site.asked.map((a) => a.seat))).toEqual(new Set(["1", "2"]));
  for (const one of site.asked) {
    expect(one.init.credentials).toBe("same-origin");
    expect(one.init.cache).toBe("no-store");
    if (one.method === "GET") continue;
    expect(one.headers.get("Idempotency-Key") ?? "").toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{7,127}$/);
    expect(one.headers.get("Content-Type")).toBe("application/json");
  }
});

test("a new order leaves as a name and a digest, and never by the readable way", async () => {
  const id = (await client().shipApi(shipper).create(DRAFT, "order-204-key")).id;
  const asked = site.asked.filter((a) => a.path.includes("shipments") || a.path.includes("orders"));
  expect(asked.map((a) => [a.method, a.path])).toEqual([["POST", "/private/orders"]]);
  expect(JSON.parse(asked[0]?.text ?? "")).toEqual({
    ref: id,
    read: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  // The caller's own key can hold an address, so the request has one of its own.
  expect(asked[0]?.headers.get("Idempotency-Key")).toMatch(/^[0-9a-f-]{36}$/);
});

test("a link reader sends its token in a header and no cookie", async () => {
  const { publicApi } = client();
  await publicApi.shared("ab".repeat(32), "cd");
  await publicApi.preview("token");
  expect(site.asked.map((a) => [a.path, a.init.credentials])).toEqual([
    [`/public/shipments/${"ab".repeat(32)}`, "omit"],
    ["/public/shipments/invite", "omit"],
  ]);
  expect(site.asked[0]?.headers.get("Steed-Read")).toBe("cd");
  expect(site.asked[1]?.headers.get("Steed-Invite")).toBe("token");
});

test("a seat signs in once, and a reload finds its session again", async () => {
  await client().shipApi(shipper).get("a");
  expect(site.asked.map((a) => a.path)).toEqual([
    "/session",
    "/guest-sessions",
    "/auth/challenges",
    "/auth/verify",
    "/shipments/a",
  ]);
  site.asked.length = 0;
  const again = client().shipApi(shipper);
  await again.get("a");
  await again.get("a");
  expect(site.asked.map((a) => a.path)).toEqual(["/session", "/shipments/a", "/shipments/a"]);
});

test("a browser company signs in again by itself, and a wallet is asked", async () => {
  const live = client();
  const api = live.shipApi(shipper);
  await api.get("a");
  site.cookies.clear();
  expect((await api.savePlan("a", 1, DRAFT)).me).toBe(shipper.signer.address);
  const signatures = () => site.asked.filter((a) => a.path === "/auth/verify").length;
  expect(signatures()).toBe(2);

  const wallet = client(false);
  const seat: Seat = { ...carrier, n: 9 };
  expect(fault("NO_SESSION")(await caught(wallet.shipApi(seat).get("a")))).toBe(true);
  expect(signatures()).toBe(2);
  await wallet.signIn(seat);
  await wallet.shipApi(seat).get("a");
  site.cookies.delete("9");
  expect(fault("NO_SESSION")(await caught(wallet.shipApi(seat).get("a")))).toBe(true);
  expect(signatures()).toBe(3);
});

test("the page's own client never signs in by itself as a company this browser did not make", async () => {
  const real = globalThis.fetch;
  const place = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: ORIGIN } });
  const asked: string[] = [];
  globalThis.fetch = Object.assign(async (url: unknown) => {
    asked.push(String(url));
    return Response.json(null);
  }, real);
  try {
    expect(fault("NO_SESSION")(await caught(shipApi({ ...carrier, n: 9 }).get("a")))).toBe(true);
  } finally {
    globalThis.fetch = real;
    if (place) Object.defineProperty(globalThis, "location", place);
    else Reflect.deleteProperty(globalThis, "location");
  }
  expect(asked).toEqual([`${ORIGIN}/api/v1/session`]);
});

test("a session another tab replaced is read again before a change is sent once more", async () => {
  const api = client().shipApi(shipper);
  await api.get("a");
  site.cookies.set("1", { principalId: shipper.signer.address, csrfToken: "other-tab" });
  await api.savePlan("a", 1, DRAFT);
  expect(site.asked.filter((a) => a.path === "/auth/verify")).toHaveLength(1);
  // A plain "not allowed" is not sent twice.
  const no = () =>
    Response.json({ error: { code: "NOT_AUTHORIZED", message: "", retryable: false } }, { status: 403 });
  site.first.set("/shipments/a/seal", [no(), no()]);
  expect(fault("NOT_AUTHORIZED")(await caught(api.seal("a", "00", "11")))).toBe(true);
  expect(site.asked.filter((a) => a.path === "/shipments/a/seal")).toHaveLength(1);
});

test("seats_sign_in_one_after_another", async () => {
  const live = client();
  const busy = (status: number) => new Response('{"code":"UNAVAILABLE"}', { status });
  site.first.set("/guest-sessions", [busy(429)]);
  site.first.set("/auth/verify", [busy(503)]);
  await Promise.all(seats.map((seat) => live.signIn(seat)));
  expect(site.most()).toBe(1);
  expect(waits).toEqual([1000, 1000]);
  expect([...site.cookies.values()].map((c) => c.principalId)).toEqual(
    seats.map((s) => s.signer.address),
  );
});

test("a sign-in that stays busy stops after three more tries, and the next seat still gets its turn", async () => {
  const live = client();
  site.first.set(
    "/guest-sessions",
    Array.from({ length: 4 }, () => new Response("{}", { status: 503 })),
  );
  const [one, two] = await Promise.allSettled([live.signIn(shipper), live.signIn(carrier)]);
  expect(waits).toEqual([1000, 1000, 1000]);
  expect(one.status === "rejected" && faultWords(one.reason)[0]).toBe("Busy. Try again in a minute.");
  expect(two.status).toBe("fulfilled");
});

test("a wallet's busy sign-in is not tried again by itself", async () => {
  site.first.set("/auth/verify", [new Response("{}", { status: 503 })]);
  expect(fault("BUSY")(await caught(client(false).signIn({ ...carrier, n: 9 })))).toBe(true);
  expect(site.asked.filter((a) => a.path === "/auth/verify")).toHaveLength(1);
  expect(waits).toEqual([]);
});

test("a read-only Steed is not called busy", async () => {
  const error = { code: "SPONSOR_PAUSED", message: "Sponsorship is paused.", retryable: true };
  site.first.set("/guest-sessions", [Response.json({ error }, { status: 503 })]);
  const words = faultWords(await caught(client().signIn(shipper)));
  expect(words).toEqual([
    "Steed is read-only right now.",
    "Nobody can sign in. Shared links still check.",
  ]);
  expect(waits).toEqual([]);
});

test("signing out ends the seat's session, whoever made it last", async () => {
  const live = client();
  const api = live.shipApi(shipper);
  await api.get("a");
  await live.signIn(carrier);
  // Another tab made the token new, so the one held here is old.
  site.cookies.set("1", { principalId: shipper.signer.address, csrfToken: "other-tab" });
  await live.signOut(1);
  expect([...site.cookies.keys()]).toEqual(["2"]);
  // A seat with nobody in it is already out.
  await live.signOut(9);
});

test("a sign-in that is waiting when the client closes opens no session", async () => {
  const live = client();
  const entering = [live.signIn(shipper), live.signIn(carrier)].map(caught);
  // The first is on its way to the server, and the second waits for it.
  while (!site.asked.length) await Bun.sleep(0);
  live.close();
  await Promise.all([live.signOut(1), live.signOut(2)]);
  for (const error of await Promise.all(entering)) expect(fault("NO_SESSION")(error)).toBe(true);
  expect(site.asked.map((a) => a.path)).not.toContain("/auth/verify");
  expect(site.asked.filter((a) => a.path === "/guest-sessions")).toHaveLength(1);
  expect(site.cookies.size).toBe(0);
});

test("a wallet that is still asking when the client closes is not waited for", async () => {
  const live = client(false);
  let prompts = 0;
  const seat: Seat = {
    ...carrier,
    n: 9,
    signer: {
      ...carrier.signer,
      message() {
        prompts++;
        return new Promise(() => {});
      },
    },
  };
  const entering = caught(live.signIn(seat));
  while (!prompts) await Bun.sleep(0);
  live.close();
  expect(fault("NO_SESSION")(await entering)).toBe(true);
  await live.signOut(9);
  expect(site.asked.map((a) => a.path)).not.toContain("/auth/verify");
  expect(site.cookies.has("9")).toBe(false);
});

test("a closed client asks nothing for a company, and can still sign seats out", async () => {
  const live = client();
  const api = live.shipApi(shipper);
  await api.get("a");
  live.close();
  site.asked.length = 0;
  for (const run of [
    live.signIn(shipper),
    live.signIn(carrier),
    api.accept("token"),
    api.get("a"),
    live.shipApi(carrier).list(),
    api.report("a", { text: "", signature: "", note: "" }),
  ])
    expect(fault("NO_SESSION")(await caught(run))).toBe(true);
  expect(site.asked).toEqual([]);
  await live.signOut(1);
  expect(site.cookies.has("1")).toBe(false);
});

test("an answer that comes after the client closed is given to nobody", async () => {
  const live = client();
  const api = live.shipApi(shipper);
  await api.get("a");
  site.asked.length = 0;
  const accepting = caught(api.accept("token"));
  while (!site.asked.some((a) => a.path === "/invites/accept")) await Bun.sleep(0);
  live.close();
  expect(fault("NO_SESSION")(await accepting)).toBe(true);
});

test("a sign-out waits for a sign-in on its way", async () => {
  const live = client();
  const entering = live.signIn(shipper);
  await live.signOut(1);
  await entering;
  expect(site.cookies.has("1")).toBe(false);
});

test("a 401 counts as signed out, and any other fault does not", async () => {
  const live = client();
  await live.signIn(shipper);
  const path = "/guest-sessions/logout";
  const no = (code: string, status: number) =>
    Response.json({ error: { code, message: "", retryable: false } }, { status });
  site.first.set(path, [new TypeError("failed"), no("UNAVAILABLE", 503), no("NO_SESSION", 401)]);
  expect(fault("NO_ANSWER")(await caught(live.signOut(1)))).toBe(true);
  expect(fault("UNAVAILABLE")(await caught(live.signOut(1)))).toBe(true);
  await live.signOut(1);
  site.first.set("/session", [new TypeError("failed")]);
  expect(fault("NO_ANSWER")(await caught(live.signOut(1)))).toBe(true);
});

test("no answer is not an answer", async () => {
  const api = client().shipApi(shipper);
  await api.get("a");
  site.first.set("/shipments/a/plan", [new TypeError("failed")]);
  const error = await caught(api.savePlan("a", 1, DRAFT));
  expect(fault("NO_ANSWER")(error)).toBe(true);
  expect(faultWords(error)[0]).toBe("Steed is not answering.");
  // A change that may have landed is never sent again by itself.
  expect(site.asked.filter((a) => a.path === "/shipments/a/plan")).toHaveLength(1);
  // A proxy's own page is no answer from Steed.
  site.first.set("/shipments/a", [new Response("<html>", { status: 502 })]);
  expect(faultWords(await caught(api.get("a")))[0]).toBe("Steed is not answering.");
});

test("a browser that keeps nothing is told so, and not that the page broke", () => {
  expect(faultWords(new StoreFault())).toEqual(["This browser did not keep the change.", ""]);
  expect(faultWords(Error("x"))).toEqual(["Something broke on this page.", "Load it again."]);
  // A fault of a private order says its own words. None of the client's words for older orders stands in for them.
  for (const code of [
    "TOO_MANY",
    "NO_LOCK",
    "TOO_LONG",
    "DAMAGED",
    "ACCEPTED",
    "ADDRESS_CHANGED",
    "NOT_MINE",
    "BAD_ANSWER",
  ])
    expect(faultWords(new ShipFault(409, code, "Its own words."))).toEqual(["Its own words.", ""]);
});

test("a refused web address is not called a wrong account", async () => {
  const no = () =>
    Response.json({ error: { code: "NOT_AUTHORIZED", message: "", retryable: false } }, { status: 403 });
  // Every company's sign-in starts with a guest session, and only the page's web address can refuse that.
  site.first.set("/guest-sessions", [no()]);
  const refused = await caught(client().signIn(shipper));
  expect(fault("WRONG_SITE")(refused)).toBe(true);
  expect(faultWords(refused)).toEqual([
    "Steed does not take sign-ins from this web address.",
    "The address of this page is the cause, not your account. If it starts with 127.0.0.1, open it at localhost.",
  ]);
  // The screens with words of their own show a message they do not know as it is.
  expect((refused as ShipFault).message).toBe(faultWords(refused)[0]);
  // After that, another tab took the seat, or the signature did not fit.
  site.first.set("/auth/challenges", [no()]);
  const taken = await caught(client().signIn(shipper));
  site.first.set("/auth/verify", [Response.json({ code: "SIGN_IN" }, { status: 403 })]);
  const unfit = await caught(client().signIn(shipper));
  expect(faultWords(taken)[0]).toBe("This sign-in was replaced or has ended.");
  expect(faultWords(unfit)[0]).toBe("Steed did not accept the signature.");
  for (const error of [refused, taken, unfit])
    expect(faultWords(error).join(" ")).not.toContain("This account cannot act as a company");
});

test("no secret or key is ever in a request", async () => {
  const live = client();
  await live.signIn(shipper);
  await live.shipApi(shipper).get("a");
  const seed = "01".repeat(32);
  const secret = Keypair.fromRawEd25519Seed(Buffer.from(seed, "hex")).secret();
  for (const one of site.asked) {
    const all = one.path + one.text + JSON.stringify([...one.headers]);
    expect(all).not.toContain(seed);
    expect(all).not.toContain(secret);
  }
});

test("no v1 page sends a seat", async () => {
  const { Glob } = await import("bun");
  const web = `${import.meta.dir}/../..`;
  for (const root of ["app", "lib", "components", "../../packages/accounts/src", "../../apps/api/src"])
    for await (const file of new Glob("**/*.{ts,tsx}").scan(`${web}/${root}`)) {
      if (/(^|\/)(ship|\(ship\))\//.test(file) || root.endsWith("api/src")) continue;
      expect([file, /steed-seat/i.test(await Bun.file(`${web}/${root}/${file}`).text())]).toEqual([
        file,
        false,
      ]);
    }
});

test("each file of the shipment pages can be the first one loaded", async () => {
  // types.ts leads to the play, and the play leads back here. A page can start anywhere on that ring.
  const first = ["asked", "client", "play", "session", "setup", "types"].map(async (name) => {
    const run = Bun.spawn([process.execPath, "--no-env-file", `${import.meta.dir}/${name}.ts`], {
      stdout: "ignore",
      stderr: "pipe",
    });
    return [name, await run.exited, await new Response(run.stderr).text()];
  });
  for (const [name, code, words] of await Promise.all(first))
    expect([name, code, words]).toEqual([name, 0, ""]);
});
