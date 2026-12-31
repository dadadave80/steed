import { expect, test } from "bun:test";
import { linkPart } from "@steed/sdk/private";
import type { InvitePreview } from "@steed/sdk/shipment-wire";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { fakeSigner, fakeWorld } from "../../lib/ship/fake";
import { openedIn } from "../../lib/ship/invitation";
import { JoinFault } from "../../lib/ship/join";
import { StopFault } from "../../lib/ship/private/stop";
import {
  ACCEPTED,
  acceptFault,
  CARRIER_PUBLIC,
  COPY_LINK,
  KEEP_LINK,
  madeWords,
  OPEN_AGAIN,
  oneKey,
  STOP_PUBLIC,
  USUAL_PUBLIC,
  WITH_USUAL,
  whyUsual,
} from "../../lib/ship/private/words";
import { DRAFT } from "../../lib/ship/sample";
import { StoreFault } from "../../lib/ship/store";
import { type Seat, ShipFault } from "../../lib/ship/types";
import type { Session } from "./company";
import {
  AcceptedBefore,
  acceptInvite,
  InviteView,
  inviteFault,
  isOver,
  type Joined,
  keyWay,
  NoInvitation,
  sentAs,
  takeToken,
  Ways,
} from "./invite";

const token = "ab".repeat(32);
/** What a carrier's link had after a dot in the releases before this one: the seed of a logger. */
const seed = "cd".repeat(32);

test("the invite page reads the token from after the # and never puts it in a URL or a log", () => {
  const replaced: unknown[] = [];
  const history = { state: { a: 1 }, replaceState: (...args: unknown[]) => replaced.push(args) };
  const logs: unknown[] = [];
  const { log, info, warn, error, debug } = console;
  Object.assign(
    console,
    Object.fromEntries(
      ["log", "info", "warn", "error", "debug"].map((k) => [k, (...a: unknown[]) => logs.push(a)]),
    ),
  );
  try {
    const place = { pathname: "/invite", search: "", hash: `#${token}.${seed}` };
    const at = (hash: string) =>
      takeToken(
        { ...place, hash },
        history,
        openedIn(() => undefined),
      );
    expect(at(place.hash)).toEqual({ token });
    expect(at(`#${token}`)).toEqual({ token });
    expect(at("")).toBe("none");
    expect(at("#abc")).toBe("broken");
  } finally {
    Object.assign(console, { log, info, warn, error, debug });
  }
  expect(logs).toEqual([]);
  expect(replaced[0]).toEqual([{ a: 1 }, "", "/invite"]);
  expect(JSON.stringify(replaced)).not.toContain(token);
  expect(JSON.stringify(replaced)).not.toContain(seed);
});

test("a page that is loaded again still has its invitation, and a new link takes its place", () => {
  const kept = new Map<string, string>();
  const tab = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  };
  // Each call is a page that has just loaded. As in a browser, the address has no hash once it was taken out of it.
  const load = (hash: string, kept: ReturnType<typeof openedIn>) => {
    const place = { pathname: "/invite", search: "", hash };
    const replaceState = (_state: unknown, _title: string, url?: string | URL | null) => {
      place.hash = new URL(String(url), "https://steed.test").hash;
    };
    const taken = takeToken(place, { state: null, replaceState }, kept);
    expect(place.hash).toBe("");
    return taken;
  };
  const at = (hash: string) =>
    load(
      hash,
      openedIn(() => tab),
    );
  expect(at("")).toBe("none");
  // A link that was made before the seed left it opens too. Its seed is dropped at once and kept nowhere.
  expect(at(`#${token}.${seed}`)).toEqual({ token });
  expect([...kept.values()].join()).not.toContain(seed);
  expect(at("")).toEqual({ token });
  // Half a link says so, and does not open the last one in its place.
  for (const half of ["#abc", `#${token}.`, `#${token}.abc`]) expect(at(half)).toBe("broken");
  expect(at(`#${seed}`)).toEqual({ token: seed });
  expect(at("")).toEqual({ token: seed });
  // A tab that was open through the update still has the old link.
  kept.set("steed.invitation", `#${token}.${seed}`);
  expect(at("")).toEqual({ token });
  // A browser that keeps nothing still opens the link.
  const full = openedIn(() => {
    throw Error("no storage");
  });
  expect(load(`#${token}`, full)).toEqual({ token });
  const none = render(createElement(NoInvitation, { broken: false }));
  expect(none.replaceAll("&#x27;", "'")).toContain(OPEN_AGAIN);
  expect(none).toContain('href="/work"');
  expect(none).toContain('href="/arrivals"');
  expect(render(createElement(NoInvitation, { broken: true }))).toContain("This link is not complete.");
});

/** A second shipment with nobody in it yet, so there is an invitation to open. */
async function open(slot: string) {
  const world = await fakeWorld(() => 1800000000);
  const shipper = world.api.as(world.seats[0]!.signer.address);
  const { id } = await shipper.create(DRAFT, "another");
  const [invite] = await shipper.invite(id, [{ slot, label: "them" }]);
  const preview = await world.api.as(world.seats[0]!.signer.address).preview(invite!.token);
  return { world, preview, token: invite!.token };
}
const bare = (html: string) => html.replace(/<\/?(b|span)( class="whole")?>/g, "");
type Props = Parameters<typeof InviteView>[0];
const view = (preview: Props["preview"], over: Partial<Props> = {}) =>
  render(
    createElement(InviteView, {
      preview,
      own: null,
      busy: null,
      fault: null,
      accepted: false,
      onAccept() {},
      onSignIn() {},
      ...over,
    }),
  );

test("a carrier's invitation says the three amounts, the deadlines and that nothing is locked", async () => {
  const { preview } = await open("carrier:2");
  const html = bare(view(preview));
  for (const words of [
    "Alder Vale Medical invites you to carry trip 2 of 3.",
    "From Pier 9 Cold Store, East dock, to Bayline Depot, East shore.",
    "15 XLM when you and Pier 9 Cold Store sign the pickup.",
    "70 XLM when Bayline Depot signs for the box.",
    "30 XLM if the box stays sealed, and between 2 and 8\u00a0°C.",
    "Pick up within 25 minutes of the lock. Deliver within 35 minutes.",
    "This money is not locked yet. You will see it locked before you move.",
    "This name is what they call themselves. Check the address.",
    "Simulated logger. Alder Vale Medical makes this logger’s key and gives it to you after the lock, so it could forge this trip’s record too.",
    preview.shipper.address,
    "Sign in to accept",
    "With a passkey or with Varial. You stay on this page.",
    "accept with a key made in this browser",
  ])
    expect(html).toContain(words);
});

test("a carrier reads before it accepts that the shipper itself signs at the end", async () => {
  const { preview } = await open("carrier:3");
  const says = (shipperSigns: boolean | null | undefined) => bare(view({ ...preview, shipperSigns }));
  const own =
    "Alder Vale Medical also signs for the box at the end of this trip. It decides whether your delivery is paid.";
  const nobody =
    "Nobody has accepted as Harbor Street Clinic yet. Whoever does decides whether your delivery is paid.";
  expect(says(true)).toContain(own);
  // Before the buttons, because after the accept it is too late to know it.
  expect(says(true).indexOf(own)).toBeLessThan(says(true).indexOf("Sign in to accept"));
  expect(says(false)).not.toMatch(/decides whether your delivery is paid/);
  expect(says(null)).toContain(nobody);
  // A server that does not say is not put into words.
  expect(says(undefined)).not.toMatch(/decides whether your delivery is paid/);
  // What the server itself answers, before and after the shipper takes its own last stop.
  const world = await fakeWorld(() => 1800000000);
  const shipper = world.api.as(world.seats[0]!.signer.address);
  const { id } = await shipper.create(DRAFT, "another");
  const [carrier, stop] = await shipper.invite(id, [
    { slot: "carrier:3", label: "them" },
    { slot: "stop:3", label: "us" },
  ]);
  expect((await shipper.preview(carrier!.token)).shipperSigns).toBeNull();
  await shipper.accept(stop!.token);
  expect((await shipper.preview(carrier!.token)).shipperSigns).toBe(true);
});

test("an invitation says what is in the box", async () => {
  const { preview } = await open("carrier:1");
  const goods = [
    { name: "Vaccine, single-dose vials", quantity: 400, unit: "doses" },
    { name: "Insulin", quantity: 1200, unit: "pens" },
  ];
  expect(view({ ...preview, goods })).toContain(
    "In the box: 400 doses of vaccine, single-dose vials, 1,200 pens of insulin.",
  );
  // An older order's invitation has none, and then the page claims nothing.
  expect(view({ ...preview, goods: undefined })).not.toContain("In the box");
});

test("the way in stays in the window while nobody is signed in, and an accept never lies over its terms", async () => {
  const { preview } = await open("carrier:2");
  const own = { name: "Kestrel Freight", address: "GKESTREL" };
  const foot = (html: string) => /<div class="(act bar[^"]*)">(.*)$/s.exec(html) as unknown as string[];
  const [, slim, inside] = foot(view(preview)) as [string, string, string];
  expect(slim).toBe("act bar slim");
  expect(inside).toContain("Sign in to accept");
  expect(inside).toContain("Signing in accepts nothing.");
  // What accepts by itself stands in the page, under what it promises.
  expect(inside).not.toContain("accept with a key made in this browser");
  expect(view(preview)).toContain("accept with a key made in this browser");
  for (const over of [{ own }, { sent: "key" as const }, { own, sent: "own" as const }]) {
    const [, classes, words] = foot(view(preview, over)) as [string, string, string];
    expect(classes).toBe("act bar flows");
    expect(words.match(/press main/g)).toHaveLength(1);
  }
});

test("a stop's invitation says what its signature does", async () => {
  const { preview } = await open("stop:1");
  const html = view(preview);
  expect(html).toContain("Alder Vale Medical invites you to be the stop between trip 1 and trip 2.");
  expect(html).toContain("Your signature pays the carrier. A report you sign moves no money.");
  expect(html).not.toContain("XLM");
});

test("an invitation says before accepting that two companies sign a pickup", async () => {
  const pair = "Both companies sign the pickup. On two devices, one signs and sends the other a link.";
  const carrier = view((await open("carrier:2")).preview);
  // It stands before the buttons.
  expect(carrier.indexOf(pair)).toBeGreaterThan(0);
  expect(carrier.indexOf(pair)).toBeLessThan(carrier.indexOf("Sign in to accept"));
  for (const slot of ["stop:0", "stop:1"]) expect(view((await open(slot)).preview)).toContain(pair);
  // The last stop only signs for the box, and it signs alone.
  expect(view((await open("stop:3")).preview)).not.toContain(pair);
});

test("the one main button signs in, or accepts as the company that is signed in", async () => {
  const { preview } = await open("carrier:2");
  const main = (over: Partial<Props>) =>
    [...view(preview, over).matchAll(/<button[^>]*class="press main"[^>]*>([^<]*)</g)].map((m) => m[1]);
  const address = `C${"A".repeat(51)}WXYZ`;
  expect(main({})).toEqual(["Sign in to accept"]);
  expect(view(preview)).toMatch(/<button[^>]*aria-haspopup="dialog"[^>]*>Sign in to accept/);
  expect(main({ own: { name: "North Pier Foods", address } })).toEqual(["Accept as North Pier Foods"]);
  // The name is only a name, so the whole address stands under it.
  expect(bare(view(preview, { own: { name: "North Pier Foods", address } }))).toContain(address);
  expect(main({ own: { name: null, address } })).toEqual(["Accept as CAAA…WXYZ"]);
  // The key made here takes the place of the company that is signed in.
  const leaves = "Then North Pier Foods is signed out here.";
  expect(view(preview, { own: { name: "North Pier Foods", address } })).toContain(leaves);
  expect(view(preview)).not.toContain("is signed out here");
  // Once an accept was sent, no other company is offered.
  expect(main({ own: { name: "North Pier Foods", address }, sent: "key" })).toEqual([
    "Try again with the key made here",
  ]);
  expect(view(preview, { sent: "own" })).not.toContain("a key made in this browser");
});

test("no button of an invitation works while a new sign-in opens its company", async () => {
  const { preview } = await open("carrier:2");
  const address = `C${"A".repeat(51)}WXYZ`;
  const off = (ready: boolean) =>
    view(preview, { own: { name: null, address }, ready }).match(/aria-disabled="true"/g)?.length ?? 0;
  expect([off(true), off(false)]).toEqual([0, 2]);
});

test("an accept on its way says what the page is doing", async () => {
  const { preview } = await open("carrier:2");
  const at = (busy: Props["busy"]) => view(preview, { busy });
  expect(at(null)).not.toMatch(/Setting up|Accepting/);
  expect(at("key")).toContain("Setting up your company. This takes a few seconds.");
  expect(at("own")).toContain("Accepting the invitation.");
});

test("a used invitation says so", async () => {
  const { world, token: used } = await open("carrier:2");
  await world.api.as(fakeSigner("71".repeat(32)).address).accept(used);
  const fault = await world.api
    .as(fakeSigner("72".repeat(32)).address)
    .accept(used)
    .catch((error: unknown) => error);
  expect(inviteFault(fault, "Alder Vale Medical")[0]).toBe(
    "This invitation was already used, or was taken back.",
  );
  expect(inviteFault(new ShipFault(409, "EXPIRED", ""), "Alder Vale Medical")).toEqual([
    "This invitation ran out.",
    "Invitations last 72 hours. Ask Alder Vale Medical for a new one.",
  ]);
  expect(inviteFault(new ShipFault(400, "BAD_REQUEST", ""), "Alder Vale Medical")[0]).toBe(
    "Steed did not take this company for this place.",
  );
});

test("the server's no to the invitation itself ends it, and silence does not", async () => {
  const w = await joining([]);
  const answers = async (fault: ShipFault) => {
    const joined: Joined = {};
    const session = {
      ...w.session,
      api: (seat: Parameters<Session["api"]>[0]) => ({
        ...w.session.api(seat),
        accept: () => Promise.reject(fault),
      }),
    };
    await go(w, { joined, session });
    return !!joined.over;
  };
  expect(await answers(new ShipFault(404, "NOT_FOUND", ""))).toBe(true);
  expect(await answers(new ShipFault(409, "EXPIRED", ""))).toBe(true);
  for (const [status, code] of [
    [0, "NO_ANSWER"],
    [400, "BAD_REQUEST"],
    [401, "NO_SESSION"],
    [403, "NOT_AUTHORIZED"],
    [429, "TOO_MANY"],
    [503, "BUSY"],
  ] as const) {
    expect([status, await answers(new ShipFault(status, code, ""))]).toEqual([status, false]);
    expect(isOver(new ShipFault(status, code, ""))).toBe(false);
  }
  expect(isOver(new ShipFault(404, "NOT_FOUND", ""))).toBe(true);
});

test("an accepted carrier goes to its work and a stop to its arrivals", async () => {
  for (const [slot, words, href] of [
    ["carrier:1", "Go to Carrying", "/work"],
    ["stop:3", "Go to Receiving", "/arrivals"],
  ] as const) {
    const { preview } = await open(slot);
    const html = view(preview, { accepted: true });
    expect(html).toContain("You are in.");
    expect(html).toContain("will see your address before it locks any money.");
    expect(html).toContain(words);
    expect(html).toContain(`href="${href}"`);
  }
});

test("a browser that keeps nothing says so before it accepts", async () => {
  const w = await joining([]);
  const session = { ...w.session, join: () => Promise.reject(new StoreFault()) };
  const joined = {};
  expect(await go(w, { session, joined })).toEqual([
    "This browser cannot keep keys.",
    "Nothing was accepted. Try another browser.",
  ]);
  expect(joined).toEqual({});
});

test("a carrier's link that was made before the seed left it still opens and accepts", async () => {
  const w = await joining([]);
  const place = { pathname: "/invite", search: "", hash: `#${w.invite}.${seed}` };
  const history = { state: null, replaceState() {} };
  const link = takeToken(
    place,
    history,
    openedIn(() => undefined),
  );
  if (typeof link === "string") throw Error(link);
  expect((await w.session.preview(link.token)).position).toBe(2);
  const joined: Joined = {};
  expect(await go(w, { link, joined })).toBeNull();
  const { signer } = joined.key as Seat;
  const { shipments } = await w.api(signer.address).list();
  expect(shipments.map((one) => one.trips.map((trip) => trip.carrier?.address))).toEqual([
    [signer.address],
  ]);
  expect(JSON.stringify(joined)).not.toContain(seed);
});

/** A session whose join makes a new company each time, as a browser key does. */
async function joining(lose: unknown[]) {
  const { world, token: invite } = await open("carrier:2");
  let made = 0;
  const session: Pick<Session, "join" | "api" | "preview"> = {
    preview: world.api.as(world.seats[0]!.signer.address).preview,
    async join() {
      made++;
      const signer = fakeSigner(`${70 + made}`.repeat(32));
      return { n: 9, name: "New company", short: "New", what: "Company", signer };
    },
    api(seat) {
      const api = world.api.as(seat.signer.address);
      return {
        ...api,
        // The server accepts, and only its answer is lost.
        async accept(token) {
          const answer = await api.accept(token);
          if (lose.length) throw lose.shift();
          return answer;
        },
      };
    },
  };
  return { session, invite, api: world.api.as, made: () => made };
}

const noAnswer = new ShipFault(0, "NO_ANSWER", "Steed is not answering.");
const go = (
  w: Awaited<ReturnType<typeof joining>>,
  over: Partial<Parameters<typeof acceptInvite>[0]> = {},
) =>
  acceptInvite({
    how: "key",
    joined: {},
    session: w.session,
    link: { token: w.invite },
    shipper: "Alder Vale Medical",
    ...over,
  });

test("an accept that lands and loses its answer is retried as the same company", async () => {
  const w = await joining([noAnswer]);
  const joined = {};
  expect(await go(w, { joined })).toEqual([
    "Steed did not answer.",
    "The invitation may have been accepted. Try again.",
  ]);
  expect(await go(w, { joined })).toBeNull();
  expect(w.made()).toBe(1);
});

test("an accept as the signed-in company is for the company that the button names", async () => {
  const signed = (n: number) => ({
    ...{ n: 9 as const, name: "Own", short: "Own", what: "Company" },
    signer: fakeSigner(`${n}`.repeat(32)),
  });
  const w = await joining([noAnswer]);
  const joined: Joined = {};
  const as = (n: number, fault?: ShipFault, shown = n) =>
    go(w, {
      how: "own",
      as: signed(shown).signer.address,
      joined,
      session: {
        join: async () => signed(n),
        api: (seat) =>
          fault ? { ...w.session.api(seat), accept: () => Promise.reject(fault) } : w.session.api(seat),
      },
    });
  // The sign-in ran out before the accept, so the page asks for a new one.
  expect(await as(81, new ShipFault(401, "NO_SESSION", ""))).toEqual([
    "Your sign-in ran out.",
    "Sign in again, then accept.",
  ]);
  expect(joined.out).toBe(true);
  expect(sentAs(joined)).toBeNull();
  // Another company signed in since, and the button still names the last one. Nobody pressed accept for the new one.
  expect((await as(82, undefined, 81))?.[0]).toBe("Another company is signed in now.");
  expect(joined.own?.signer.address).toBe(signed(81).signer.address);
  // The page names it now. It is the one that accepts, and its lost answer is asked for again.
  expect((await as(82))?.[0]).toBe("Steed did not answer.");
  expect(joined).not.toHaveProperty("out");
  expect(joined.own?.signer.address).toBe(signed(82).signer.address);
  expect(sentAs(joined)).toBe("own");
  expect(await as(82)).toBeNull();
});

test("a company the invitation cannot take is not asked again", async () => {
  const w = await joining([new ShipFault(400, "BAD_REQUEST", "")]);
  const joined = {};
  await go(w, { joined });
  expect(joined).toEqual({});
});

test("after an accept with no answer, the other button retries it as the same company", async () => {
  const w = await joining([noAnswer]);
  const joined = {};
  expect((await go(w, { joined }))?.[0]).toBe("Steed did not answer.");
  expect(await go(w, { joined, how: "own" })).toBeNull();
  expect(w.made()).toBe(1);
});

test("an accept with no answer, then a refusal to try, is retried as the same company", async () => {
  // The first accept lands and only its answer is lost. The second never gets as far as the invitation.
  const w = await joining([noAnswer, new ShipFault(429, "LIMIT", "")]);
  const joined: Joined = {};
  expect((await go(w, { joined }))?.[0]).toBe("Steed did not answer.");
  expect((await go(w, { joined }))?.[0]).toBe("Too many tries.");
  expect(sentAs(joined)).toBe("key");
  expect(await go(w, { joined })).toBeNull();
  expect(w.made()).toBe(1);
});

test("an invitation refused before anything was accepted leaves the choice of a company open", async () => {
  const w = await joining([]);
  const joined = {};
  const refusing: typeof w.session = {
    ...w.session,
    api: (seat) => ({
      ...w.session.api(seat),
      accept: () => Promise.reject(new ShipFault(429, "LIMIT", "")),
    }),
  };
  await go(w, { joined, session: refusing });
  expect(joined).not.toHaveProperty("sent");
});

test("a wallet that closes before the accept accepted nothing", async () => {
  const w = await joining([]);
  const session = { ...w.session, join: () => Promise.reject(Error("closed")) };
  expect(await go(w, { session })).toEqual([
    "No company was connected.",
    "Nothing was accepted. Try again.",
  ]);
});

test("what stopped the company before the accept is said in its own words", async () => {
  const w = await joining([]);
  const words: [string, string] = ["The Testnet faucet is not answering.", "Nothing was accepted."];
  const session = { ...w.session, join: () => Promise.reject(new JoinFault(words)) };
  const joined = {};
  expect(await go(w, { session, joined })).toEqual(words);
  expect(joined).toEqual({});
});

test("each answer the server gives to an accept has its own words", () => {
  const said = [401, 429, 503].map((status) =>
    inviteFault(new ShipFault(status, "X", ""), "Alder Vale Medical").join(" "),
  );
  expect(said).toEqual([
    "Your sign-in ran out. Press accept again.",
    "Too many tries. Wait a minute, then try again.",
    "Busy. Try again in a minute. ",
  ]);
});

test("a 403 on an accept names its real cause and never blames the account", () => {
  const said = (code: string) =>
    inviteFault(new ShipFault(403, code, ""), "Alder Vale Medical").join(" ");
  // The web address of the page was refused, not the company.
  for (const code of ["ORIGIN", "WRONG_SITE"])
    expect(said(code)).toBe(
      "Steed does not take sign-ins from this web address. The address of this page is the cause, not your account. If it starts with 127.0.0.1, open it at localhost.",
    );
  // Another tab took the sign-in. Loading this page again would lose the invitation, and the next press signs in anew.
  expect(said("NOT_AUTHORIZED")).toBe("This sign-in was replaced or has ended. Press accept again.");
  for (const code of ["ORIGIN", "WRONG_SITE", "NOT_AUTHORIZED", "X"])
    expect(said(code)).not.toMatch(/cannot act as a company|starts with G/);
});

test("a private invitation is read from after the #, and half of one says so", () => {
  const link = linkPart("i2", "9a".repeat(32));
  const at = (hash: string) =>
    takeToken(
      { pathname: "/invite", search: "", hash },
      { state: null, replaceState() {} },
      openedIn(() => undefined),
    );
  expect(at(`#${link}`)).toEqual({ token: link });
  for (const half of [`#${link.slice(0, -1)}`, "#i2.", `#${link}A`, `#r1.${link.slice(3)}`])
    expect(at(half)).toBe("broken");
});

const passkey = `C${"A".repeat(51)}WXYZ`;
const browserKey = `G${"A".repeat(51)}WXYZ`;
const text = (html: string) =>
  html.replace(/<\/?(b|span)( class="whole")?>/g, "").replaceAll("&#x27;", "'");

test("before the buttons, each place says what of the company becomes public", async () => {
  const { preview: carrier } = await open("carrier:2");
  const { preview: stop } = await open("stop:1");
  const says = (preview: InvitePreview, over: Partial<Props>) => {
    const html = text(view({ ...preview, ref: `p${"1".repeat(32)}` }, over));
    return { html, before: html.slice(0, html.indexOf('class="act')) };
  };
  const own = { name: "North Pier Foods", address: passkey };
  expect(says(carrier, {}).before).toContain(CARRIER_PUBLIC);
  expect(says(carrier, { own, choice: "plain" }).before).toContain(CARRIER_PUBLIC);
  expect(says(stop, { stops: false }).before).toContain(STOP_PUBLIC);
  expect(says(stop, { own, choice: "plain" }).before).toContain(STOP_PUBLIC);
  for (const choice of ["wallet", "shipper", "carrier"] as const)
    expect(says(stop, { own, choice }).before).toContain(whyUsual[choice]);
  const made = says(stop, { own, choice: "made" });
  for (const words of [madeWords("passkey"), oneKey("passkey")]) expect(made.before).toContain(words);
  expect(made.html).toContain(USUAL_PUBLIC);
  expect(made.before).not.toContain(STOP_PUBLIC);
  // At a second place the company signs with the address that it has, and the page promises no new one.
  const had = says({ ...stop, mine: [{ slot: "stop:2", made: true }] }, { own, choice: "made" });
  expect(had.before).toContain(madeWords("passkey", true));
  expect(had.before).not.toContain("a new one");
  // A key in this browser asks no device, and says so.
  expect(says(stop, { own: { ...own, address: browserKey }, choice: "made" }).before).toContain(
    madeWords("browser"),
  );
  // Nobody is signed in. With made addresses on, the key made here says what it does, beside its own button.
  const nobody = says(stop, { stops: true }).html;
  for (const words of [madeWords("browser"), oneKey("browser")])
    expect(nobody.indexOf(words)).toBeGreaterThan(nobody.indexOf("accept with a key made"));
  expect(nobody).not.toContain(STOP_PUBLIC);
  expect(says(stop, { stops: false }).html).not.toContain(madeWords("browser"));
});

type Any = ReactElement<{ children?: ReactNode; className?: string; onClick?: () => void }>;
function find(node: ReactNode, out: Any[] = []): Any[] {
  if (Array.isArray(node)) for (const n of node) find(n, out);
  else if (isValidElement(node)) {
    out.push(node as Any);
    find((node as Any).props.children, out);
  }
  return out;
}
const written = (node: ReactNode): string =>
  Array.isArray(node) ? node.map(written).join("") : typeof node === "string" ? node : "";
/** The buttons as they stand, and what each one sends. */
function buttons(preview: InvitePreview, over: Partial<Parameters<typeof Ways>[0]>) {
  const sent: unknown[] = [];
  const tree = Ways({
    preview,
    own: { name: "North Pier Foods", address: passkey },
    sent: null,
    still: false,
    usualFirst: null,
    choice: "plain",
    stops: false,
    onAccept: (...given) => void sent.push(given),
    onSignIn: () => void sent.push("sign in"),
    ...over,
  });
  return find(tree)
    .filter((e) => e.type === "button")
    .map((e) => {
      sent.length = 0;
      e.props.onClick?.();
      return [written(e.props.children), e.props.className, ...sent];
    });
}
const asMine = "Accept as North Pier Foods";
const byKey = "Or accept with a key made in this browser";

test("each button of a place sends the address that its words promise", async () => {
  const { preview } = await open("stop:1");
  expect(buttons(preview, { choice: "made" })).toEqual([
    [asMine, "press main", ["own", "made"]],
    [WITH_USUAL, "link", ["own", "usual"]],
    [byKey, "link", ["key", undefined]],
  ]);
  // A company has one address in an order, so there is no second way once it has made one.
  const had = { ...preview, mine: [{ slot: "stop:2", made: true }] };
  expect(buttons(had, { choice: "made" }).map(([words]) => words)).toEqual([asMine, byKey]);
  for (const choice of ["plain", "wallet", "shipper", "carrier"] as const)
    expect(buttons(preview, { choice })[0]).toEqual([asMine, "press main", ["own", "usual"]]);
  // The device could not make the address: the usual one is now the thing to press.
  expect(buttons(preview, { choice: "made", usualFirst: "own" }).slice(0, 2)).toEqual([
    [WITH_USUAL, "press main", ["own", "usual"]],
    [asMine, "link", ["own", "made"]],
  ]);
  // A company that may not carry here is offered only another company.
  const { preview: carrier } = await open("carrier:2");
  expect(buttons(carrier, { choice: "barred" }).map(([words]) => words)).toEqual([byKey]);
  expect(text(view(carrier, { own: { name: null, address: passkey }, choice: "barred" }))).toContain(
    whyUsual.barred,
  );
  expect(buttons(preview, { own: null })).toEqual([["Sign in to accept", "press main", "sign in"]]);
  // Nobody is signed in: the key made here stands apart, and it accepts.
  const byKeyOf = (over: Partial<Parameters<typeof keyWay>[0]>) => {
    const sent: unknown[] = [];
    const onAccept = (...given: unknown[]) => void sent.push(given);
    const [one] = find(keyWay({ preview, stops: false, still: false, onAccept, ...over })).filter(
      (e) => e.type === "button",
    );
    one?.props.onClick?.();
    return [written(one?.props.children), one?.props.className, ...sent];
  };
  expect(byKeyOf({})).toEqual([byKey, "link", ["key", undefined]]);
  expect(byKeyOf({ usual: true })).toEqual([WITH_USUAL, "press", ["key", "usual"]]);
  expect(byKeyOf({ sent: true })).toEqual([
    "Try again with the key made here",
    "press main",
    ["key", undefined],
  ]);
  expect(byKeyOf({ still: true })).toEqual([byKey, "link"]);
  // While an answer is on its way, a press does nothing.
  for (const [, , ...sent] of buttons(preview, { choice: "made", still: true }))
    expect(sent).toEqual([]);
});

test("after a device that could not, or was not here, the usual address is the main button", async () => {
  const { preview } = await open("stop:1");
  const main = (kind: "unable" | "away" | "other" | "closed") =>
    [
      ...view(
        { ...preview, ref: `p${"1".repeat(32)}` },
        {
          own: { name: "North Pier Foods", address: passkey },
          choice: "made",
          fault: acceptFault[kind],
        },
      ).matchAll(/<button[^>]*class="press main"[^>]*>([^<]*)</g),
    ].map((m) => m[1]);
  expect(main("unable")).toEqual([WITH_USUAL]);
  expect(main("away")).toEqual([WITH_USUAL]);
  for (const kind of ["closed", "other"] as const)
    expect(main(kind)).toEqual(["Accept as North Pier Foods"]);
});

test("an accept sends the address that was chosen, and a device that said no leaves the choice open", async () => {
  const w = await joining([]);
  const sent: unknown[] = [];
  let fails: StopFault | null = new StopFault("unable");
  const session = {
    ...w.session,
    api: (seat: Parameters<Session["api"]>[0]) => ({
      ...w.session.api(seat),
      accept: async (token: string, as?: "made" | "usual") => {
        sent.push(as);
        if (fails) throw fails;
        return w.session.api(seat).accept(token);
      },
    }),
  };
  const joined: Joined = {};
  const chose: string[] = [];
  const choose = async (company: Seat) => {
    chose.push(company.signer.address);
    return fails ? ("made" as const) : ("usual" as const);
  };
  expect(await go(w, { session, joined, choose })).toBe(acceptFault.unable);
  expect(sentAs(joined)).toBeNull();
  fails = null;
  expect(await go(w, { session, joined, choose })).toBeNull();
  expect(sent).toEqual(["made", "usual"]);
  expect(chose).toEqual([joined.key!.signer.address, joined.key!.signer.address]);
  expect(joined.id).toBeString();
  // What stops the company from being asked what it may choose stops the press before anything is sent.
  const asked: Joined = {};
  const silent = () => Promise.reject(new ShipFault(0, "NO_ANSWER", "Steed is not answering."));
  expect((await go(w, { session, joined: asked, choose: silent }))?.[0]).toBe("Steed did not answer.");
  expect(sentAs(asked)).toBeNull();
});

test("a company that is in gets its link back to keep, for a private order only", async () => {
  const { preview } = await open("stop:3");
  const keep = `https://steed.test/invite#${linkPart("i2", "9a".repeat(32))}`;
  const html = text(view(preview, { accepted: true, keep }));
  expect(html).toContain(KEEP_LINK);
  expect(html).toContain(COPY_LINK);
  expect(text(view(preview, { accepted: true }))).not.toContain(KEEP_LINK);
});

test("an invitation that was accepted before is the way back in", () => {
  const page = (own: Parameters<typeof AcceptedBefore>[0]["own"]) =>
    text(
      render(
        createElement(AcceptedBefore, { own, busy: false, fault: null, onOpen() {}, onSignIn() {} }),
      ),
    );
  const nobody = page(null);
  for (const words of [...ACCEPTED, "Sign in", 'href="/work"', 'href="/arrivals"'])
    expect(nobody).toContain(words);
  expect(nobody).not.toContain("Open it as");
  const signed = page({ name: "North Pier Foods", address: passkey });
  expect(signed).toContain("Open it as North Pier Foods");
});
