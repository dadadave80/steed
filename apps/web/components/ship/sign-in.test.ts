import { expect, jest, test } from "bun:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { ON } from "../../lib/ship/private/on";
import {
  ALL_PASSKEYS_LOST,
  BACKUP_OPENS,
  KEEP_LINK_FIRST,
  OLD_NAME,
  STAYS,
} from "../../lib/ship/private/words";
import {
  type Others,
  type SignedIn,
  type SignIn,
  SignInFault,
  type SignInStep,
  toRead,
  type Ways,
} from "../../lib/ship/sign-in-types";
import type { Store, Unread } from "../../lib/ship/store";
import { TEST_MONEY } from "../../lib/ship/words";
import {
  BackedView,
  BackupView,
  BalanceWords,
  Demo,
  FaultView,
  headOf,
  MineView,
  moneyNow,
  NameView,
  OtherPasskeys,
  sharedNow,
  WaitView,
  WayOut,
  WaysView,
  waitWords,
} from "./sign-in";
import { dropSeat, signInFlow, sorryFor } from "./sign-in-flow";

const ADDRESS = `C${"A".repeat(51)}WXYZ`;
const own: NonNullable<Store["wallet"]> = {
  address: ADDRESS,
  name: "North Pier Foods",
  passkey: { credentialId: "a", publicKey: "b", ruleId: 0 },
};
const can: Ways = { passkey: true, create: true, why: null, unfinished: false };
const banned = /\b(first|trustless|guaranteed cold|audited|tamper-proof|sponsor)\b|—/i;
const nothing = () => {};
const text = (page: ReactElement) =>
  render(page)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .replace(/&#x27;/g, "'")
    .trim();
/** The buttons and links of a screen, in their order. */
const controls = (page: ReactElement) =>
  [...render(page).matchAll(/<(?:button|a)\b[^>]*>(.*?)<\/(?:button|a)>/g)].map((m) =>
    (m[1] ?? "").replace(/<[^>]+>/g, "").trim(),
  );

/** A sign-in whose answers the test gives, and what the page was told. */
function desk(over: Partial<SignIn> = {}) {
  let wallet: Store["wallet"] = null;
  const told: string[] = [];
  const calls: string[] = [];
  const knows: [string, string[]][] = [];
  const signed = (change: Partial<SignedIn> = {}): SignedIn => {
    // The real sign-in keeps it beside the company in the same way.
    const unread = toRead({ shared: false, money: "there", ...change });
    wallet = {
      ...{ address: ADDRESS, name: change.name ?? null, passkey: own.passkey },
      ...(unread && { unread }),
    };
    const signer = { address: ADDRESS } as SignedIn["seat"]["signer"];
    return {
      seat: { n: 9, name: "", short: "", what: "", signer },
      ...{ name: null, money: "there", shared: false },
      ...change,
    };
  };
  const nine: SignIn = {
    ways: async () => can,
    async continueWithPasskey() {
      calls.push("passkey");
      return signed({ name: "North Pier Foods" });
    },
    async createPasskey() {
      calls.push("create");
      return signed();
    },
    checkCreation: async () => signed(),
    async addBackup() {
      calls.push("backup");
      return signed({ name: "North Pier Foods" });
    },
    connectVarial: async () => signed({ name: "North Pier Foods" }),
    async nameCompany(name) {
      calls.push(`name ${name}`);
      wallet = { ...wallet, address: ADDRESS, name };
    },
    async testMoney() {},
    others: async () => ({ address: ADDRESS, shared: false }),
    balance: async () => 1n,
    async signOut() {
      calls.push("out");
      wallet = null;
    },
    ...over,
  };
  /** Another page on the same store: a reload, or a second tab. */
  const page = () =>
    signInFlow({
      load: async () => nine,
      held: () => wallet,
      changed: (how) => told.push(how),
      read() {
        if (wallet) wallet = { ...wallet, unread: null };
      },
      // The real one keeps them beside the company too, and leaves late test money to be read.
      know(address, passkeys) {
        knows.push([address, passkeys]);
        if (wallet?.unread)
          wallet = { ...wallet, unread: wallet.unread.late ? { shared: false, late: true } : null };
      },
      say: (words) => told.push(words),
    });
  return {
    flow: page(),
    page,
    told,
    knows,
    /** Another tab signs in as another company. */
    turn(address: string) {
      wallet = { address, name: "Tidewell Pharma", passkey: own.passkey };
    },
    calls,
    signed,
    leave: async () => {
      wallet = null;
    },
  };
}

test("a sign-in closes the dialog, tells the page once and answers whoever opened it", async () => {
  const { flow, told } = desk();
  const answer = flow.open();
  expect(flow.now()).toMatchObject({ open: true, view: { at: "ways" } });
  await flow.press("passkey");
  expect(await answer).toBe(true);
  expect(flow.now().open).toBe(false);
  expect(told).toEqual(["in", "Signed in as North Pier Foods."]);
});

test("closing the dialog with nobody signed in changes nothing on the page", async () => {
  const { flow, told } = desk();
  const answer = flow.open();
  flow.close();
  flow.close();
  expect(await answer).toBe(false);
  expect(told).toEqual([]);
});

test("a company with no name is asked for one, and may skip it", async () => {
  const { flow, told, calls } = desk();
  const answer = flow.open();
  await flow.press("create");
  expect(flow.now().view).toEqual({ at: "name", saving: false });
  // The page is told when the dialog is gone, not under it.
  expect(told).toEqual([]);
  await flow.name("   ");
  expect(flow.now().view).toMatchObject({ at: "name", fault: "Write a name, or skip this." });
  await flow.name(" North Pier Foods ");
  expect(calls).toEqual(["create", "name North Pier Foods"]);
  expect(await answer).toBe(true);
  expect(told).toEqual(["in", "Signed in as North Pier Foods."]);
  const other = desk();
  const skipped = other.flow.open();
  await other.flow.press("create");
  other.flow.settle();
  expect(await skipped).toBe(true);
  expect(other.told).toEqual(["in", "Signed in."]);
});

test("a name that could not be saved keeps the sign-in and says so", async () => {
  const { flow, told } = desk({
    nameCompany: () => Promise.reject(new SignInFault("BUSY", "Steed is not answering.", "", "again")),
  });
  const answer = flow.open();
  await flow.press("create");
  await flow.name("North Pier Foods");
  expect(flow.now().view).toEqual({ at: "name", saving: false, fault: "Steed is not answering." });
  flow.close();
  expect(await answer).toBe(true);
  expect(told[0]).toBe("in");
});

test("while a prompt is open a second press does nothing, and a late sign-in still counts", async () => {
  let land = () => {};
  const steps: SignInStep[] = [];
  const d = desk({
    async continueWithPasskey(tell) {
      d.calls.push("passkey");
      tell?.("enter");
      await new Promise<void>((done) => {
        land = done;
      });
      return d.signed({ name: "North Pier Foods" });
    },
  });
  const { flow } = d;
  const answer = flow.open();
  flow.watch(() => {
    const { view } = flow.now();
    if (view.at === "wait") steps.push(view.step);
  });
  const press = flow.press("passkey");
  await flow.press("passkey");
  await flow.press("create");
  await Bun.sleep(0);
  expect(d.calls).toEqual(["passkey"]);
  expect(steps.at(-1)).toBe("enter");
  flow.back();
  expect(flow.now().view.at).toBe("wait");
  flow.close();
  expect(await answer).toBe(false);
  // Opened again it shows what is still on its way.
  void flow.open();
  expect(flow.now().view.at).toBe("wait");
  flow.close();
  expect(d.told).toEqual([]);
  land();
  await press;
  expect(d.told).toEqual(["in", "Signed in as North Pier Foods."]);
  expect(flow.now()).toMatchObject({ open: false, view: { at: "ways" } });
});

test("a fault stays with its own words, and the way back asks again what can be done", async () => {
  let asked = 0;
  const { flow } = desk({
    async ways() {
      asked++;
      return can;
    },
    continueWithPasskey: () =>
      Promise.reject(
        new SignInFault("CANCELLED", "You closed the passkey prompt.", "Nobody was signed in.", "again"),
      ),
  });
  void flow.open();
  await flow.press("passkey");
  expect(flow.now().view).toEqual({
    at: "fault",
    sorry: {
      head: "You closed the passkey prompt.",
      line: "Nobody was signed in.",
      next: "again",
      deed: "passkey",
      create: true,
    },
  });
  flow.back();
  await Bun.sleep(0);
  expect(flow.now().view).toEqual({ at: "ways" });
  expect(asked).toBe(2);
  // A page that lost its connection cannot load the code behind the button.
  expect(sorryFor(Error("Loading chunk failed"), "varial")).toMatchObject({
    head: "This page did not load fully.",
    next: "again",
  });
  // Whoever has no passkey, or no wallet, has the way to a passkey beside what went wrong.
  const closed = new SignInFault("CANCELLED", "a", "b", "again");
  expect(sorryFor(closed, "passkey").create).toBe(true);
  expect(sorryFor(closed, "create").create).toBeUndefined();
  expect(sorryFor(new SignInFault("NO_WALLET", "a", "b", null), "varial")).toMatchObject({
    install: true,
    create: true,
  });
  expect(sorryFor(new SignInFault("NOT_ON_TESTNET", "a", "b", "again", ADDRESS), "varial")).toEqual({
    ...{ head: "a", line: "b", next: "again", deed: "varial", address: ADDRESS },
  });
});

test("no passkey is made on a day when Steed can make no company", async () => {
  const why: [string, string] = ["Steed made its last new company for today.", "Connect Varial."];
  const { flow, calls } = desk({ ways: async () => ({ ...can, create: false, why }) });
  void flow.open();
  await flow.press("create");
  expect(calls).toEqual([]);
  expect(flow.now().view).toMatchObject({ at: "fault", sorry: { head: why[0], next: "ways" } });
});

const message = { open: true, view: { at: "mine", landed: true } } as const;

test("only an account that no other passkey opens, with its money there, has nothing to read", () => {
  const money = "there" as const;
  expect(toRead({ shared: false, money })).toBeNull();
  expect(toRead({ shared: true, money })).toEqual({ shared: true });
  // Stellar did not say. That is worth reading too.
  expect(toRead({ shared: null, money })).toEqual({ shared: null });
  expect(toRead({ shared: false, money: "late" })).toEqual({ shared: false, late: true });
});

test("what a sign-in has to say stays until Continue, and no other way out marks it as read", async () => {
  for (const change of [{ shared: true }, { shared: null }, { money: "late" }] as const) {
    const d = desk({ continueWithPasskey: async () => d.signed({ name: "N", ...change }) });
    const { flow } = d;
    let answer = flow.open();
    await flow.press("passkey");
    expect(flow.now()).toMatchObject(message);
    expect(d.told).toEqual([]);
    // Escape, Close and a press outside close the dialog. It says the same when it is opened again.
    flow.close();
    expect(await answer).toBe(true);
    expect(d.told).toEqual(["in", "Signed in as N."]);
    for (const at of ["mine", "ways"] as const) {
      answer = flow.open(at);
      expect(flow.now()).toMatchObject(message);
      flow.close();
      await answer;
    }
    answer = flow.open("mine");
    flow.done();
    await answer;
    expect(flow.now().open).toBe(false);
    void flow.open("mine");
    expect(flow.now().view).toEqual({ at: "mine", landed: false });
    expect(d.told).toHaveLength(2);
  }
});

test("a reload or another tab still shows what has to be read, until Continue", async () => {
  for (const change of [{ shared: true }, { shared: null }, { money: "late" }] as const) {
    const d = desk({ createPasskey: async () => d.signed({ name: "N", ...change }) });
    void d.flow.open();
    await d.flow.press("create");
    // The page goes away with the warning on it. The next one knows nothing but the store.
    for (const at of ["mine", "ways"] as const) {
      const next = d.page();
      void next.open(at);
      expect(next.now()).toMatchObject(message);
      next.close();
    }
    d.page().done();
    const after = d.page();
    void after.open("mine");
    expect(after.now().view).toEqual({ at: "mine", landed: false });
  }
});

test("a press that lands just after the dialog has closed can still have been meant for it", async () => {
  const { flow } = desk();
  jest.useFakeTimers({ now: 1_800_000_000_000 });
  try {
    expect(flow.justClosed()).toBe(false);
    void flow.open();
    await flow.press("create");
    expect(flow.justClosed()).toBe(false);
    // Skip, pressed twice.
    flow.settle();
    expect([flow.now().open, flow.justClosed()]).toEqual([false, true]);
    jest.setSystemTime(1_800_000_000_999);
    expect(flow.justClosed()).toBe(true);
    jest.setSystemTime(1_800_000_001_000);
    expect(flow.justClosed()).toBe(false);
  } finally {
    jest.useRealTimers();
  }
});

test("closing the dialog at the name shows what has to be read, and does not skip it", async () => {
  const d = desk({ createPasskey: async () => d.signed({ shared: null }) });
  const { flow } = d;
  const answer = flow.open();
  await flow.press("create");
  expect(flow.now().view.at).toBe("name");
  flow.close();
  expect(flow.now()).toMatchObject(message);
  expect(d.told).toEqual([]);
  flow.done();
  expect(await answer).toBe(true);
  expect(d.told).toEqual(["in", "Signed in."]);
});

test("a sign-in that lands after the dialog was closed opens it again on what has to be read", async () => {
  let land = () => {};
  const d = desk({
    async createPasskey() {
      await new Promise<void>((done) => {
        land = done;
      });
      return d.signed({ shared: true });
    },
  });
  const { flow } = d;
  void flow.open();
  const press = flow.press("create");
  await Bun.sleep(0);
  flow.close();
  expect(flow.now().open).toBe(false);
  land();
  await press;
  expect(flow.now()).toMatchObject(message);
  flow.done();
  expect(flow.now().open).toBe(false);
  expect(d.told).toEqual(["in", "Signed in."]);
});

test("a company that left on the way to another sign-in is on no page any more", async () => {
  // A new company was asked for, so the one that was signed in left. Then the prompt was closed.
  const nine = desk({
    async createPasskey() {
      await nine.leave();
      throw new SignInFault("CANCELLED", "The passkey was not made.", "", "create");
    },
  });
  await nine.flow.press("varial");
  nine.told.length = 0;
  void nine.flow.open();
  await nine.flow.press("create");
  expect(nine.told).toEqual(["out"]);
  // With nobody signed in before, a closed prompt changes nothing.
  await nine.flow.press("create");
  expect(nine.told).toEqual(["out"]);
});

test("a company that leaves for another one is gone from the pages at once, also behind the open dialog", async () => {
  let ask = () => {};
  const nine = desk({
    async createPasskey(tell) {
      await nine.leave();
      tell?.("make");
      await new Promise<void>((done) => {
        ask = done;
      });
      return nine.signed({ name: "Second" });
    },
  });
  await nine.flow.press("varial");
  nine.told.length = 0;
  void nine.flow.open();
  const press = nine.flow.press("create");
  await Bun.sleep(0);
  // The prompt of the new passkey is open, and the dialog can be closed now.
  expect(nine.told).toEqual(["out"]);
  ask();
  await press;
  expect(nine.told).toEqual(["out", "in", "Signed in as Second."]);
});

test("a name that is given later is on the page at once", async () => {
  const d = desk({ connectVarial: async () => d.signed() });
  void d.flow.open();
  await d.flow.press("varial");
  d.flow.settle();
  d.told.length = 0;
  void d.flow.open("mine");
  d.flow.rename();
  await d.flow.name("North Pier Foods");
  expect(d.told).toEqual(["in"]);
  expect(d.flow.now()).toMatchObject({ open: true, view: { at: "mine", landed: false } });
});

test("signing out tells the page, and one that Steed did not confirm says so", async () => {
  const { flow, told, calls } = desk();
  void flow.open();
  await flow.press("passkey");
  told.length = 0;
  void flow.open("out");
  await Bun.sleep(0);
  expect(calls).toEqual(["passkey", "out"]);
  expect(told).toEqual(["out", "Signed out."]);
  expect(flow.now()).toMatchObject({ open: false, last: null });
  const deaf = desk({
    signOut: () => Promise.reject(new SignInFault("STILL_IN", "Steed did not answer.", "", "again")),
  });
  void deaf.flow.open();
  await deaf.flow.press("passkey");
  deaf.told.length = 0;
  void deaf.flow.open("out");
  await Bun.sleep(0);
  expect(deaf.told).toEqual([]);
  expect(deaf.flow.now().view).toMatchObject({ at: "fault", sorry: { deed: "out" } });
  deaf.flow.back();
  expect(deaf.flow.now().view).toEqual({ at: "mine", landed: false });
});

test("the company's own view needs a company, and without one the ways to sign in open", () => {
  const { flow } = desk();
  void flow.open("mine");
  expect(flow.now().view).toEqual({ at: "ways" });
});

test("a dialog that was opened to make a company goes back to that, and the next one starts afresh", async () => {
  const { flow } = desk({
    createPasskey: () => Promise.reject(new SignInFault("CANCELLED", "Closed.", "", "again")),
  });
  void flow.open("new");
  expect(flow.now().view).toEqual({ at: "ways", making: true });
  await flow.press("create");
  expect(flow.now().view.at).toBe("fault");
  flow.back();
  expect(flow.now().view).toEqual({ at: "ways", making: true });
  flow.close();
  void flow.open();
  expect(flow.now().view).toEqual({ at: "ways" });
  flow.close();
  // With a company signed in there is nothing to make, and signing out leads to the plain ways.
  void flow.open("new");
  await flow.press("passkey");
  void flow.open("out");
  await Bun.sleep(0);
  expect(flow.now().view).toEqual({ at: "ways" });
});

test("a sign-in takes the demo's seat out of the address, and keeps everything else", () => {
  const after = (how: "in" | "out", search: string, hash = "") => {
    const urls: string[] = [];
    const replaceState = (_state: unknown, _title: string, to?: unknown) => void urls.push(String(to));
    dropSeat(how, { pathname: "/board", search, hash }, { state: null, replaceState });
    return urls[0] ?? null;
  };
  expect(after("in", "?seat=1")).toBe("/board");
  expect(after("in", "?refused&seat=2", "#h1.x")).toBe("/board?refused#h1.x");
  expect(after("in", "?seat=9")).toBeNull();
  expect(after("out", "?seat=9")).toBe("/board");
  expect(after("in", "")).toBeNull();
});

const ways = (over: Partial<Parameters<typeof WaysView>[0]> = {}, demo?: ReactElement) =>
  createElement(
    WaysView,
    { ways: can, able: true, online: true, onPress: nothing, onAsk: nothing, ...over },
    demo,
  );
const lost = "If you lose this passkey, nobody can open the company again, not even Steed.";

test("the passkey comes before Varial, and the demo is the last line", () => {
  const demo = createElement(Demo, { plays: false, last: null, online: true, onBegin: nothing });
  const page = ways({}, demo);
  expect(controls(page)).toEqual([
    "Continue with a passkey",
    "Create a passkey",
    "Connect Varial",
    "Try the demo",
  ]);
  expect(text(page)).not.toMatch(banned);
  // Somebody who came to make a company finds that button on top, and may still have a passkey already.
  const making = ways({ making: true }, demo);
  expect(controls(making)).toEqual([
    "Create a passkey",
    "I already have a passkey",
    "Connect Varial",
    "Try the demo",
  ]);
  // Wherever a new company can begin, these are read before the device asks.
  for (const view of [page, making])
    for (const words of [
      "There is no password.",
      "Your device asks three times.",
      lost,
      "Your passkey works only at usesteed.vercel.app.",
      "You sign one message. It moves no money.",
    ])
      expect(text(view)).toContain(words);
  // The same stands while Steed is still being asked.
  expect(controls(ways({ ways: null }))).toEqual(controls(ways()));
});

test("a browser without passkeys, a full day and a lost answer each have their own way on", () => {
  const without = ways({ ways: { ...can, passkey: false, create: false } });
  expect(controls(without)).toEqual(["Connect Varial"]);
  expect(text(without)).toContain("This browser cannot use passkeys.");
  expect(controls(ways({ ways: null, able: false }))).toEqual(["Connect Varial"]);
  const why: [string, string] = ["Steed made its last new company for today.", "Connect Varial."];
  // Steed being away as well does not hide why there is no passkey button here.
  expect(text(ways({ able: false, ways: { ...can, passkey: false, create: false, why } }))).toContain(
    "This browser cannot use passkeys.",
  );
  const full = ways({ ways: { ...can, create: false, why } });
  expect(text(full)).toContain(why.join(" "));
  expect(text(full)).not.toContain(lost);
  expect(render(full)).toMatch(/<button[^>]*aria-disabled="true"[^>]*>Create a passkey/);
  expect(controls(full)).toContain("Ask again");
  const unsure = ways({ ways: { ...can, unfinished: true } });
  expect(controls(unsure)).toContain("Check on your new company");
  // A second passkey must not be made while the answer for one is still open.
  expect(controls(unsure)).not.toContain("Create a passkey");
});

test("nothing can be pressed while the browser is offline", () => {
  const demo = createElement(Demo, { plays: false, last: null, online: false, onBegin: nothing });
  const html = render(ways({ online: false }, demo));
  expect(html.match(/<button/g)?.length).toBe(4);
  expect(html.match(/aria-disabled="true"/g)?.length).toBe(4);
});

test("every wait says what is going on, and leaves nothing to press twice", () => {
  const steps: SignInStep[] = [
    ...(["ask", "make", "prove", "approve", "build", "enter", "open", "wallet", "money"] as const),
  ];
  for (const deed of ["passkey", "create", "check", "varial", "backup", "money", "out"] as const)
    for (const step of steps) {
      const [head, line] = waitWords(deed, step);
      expect(`${head} ${line}`).not.toMatch(banned);
      expect(controls(createElement(WaitView, { deed, step }))).toEqual([]);
    }
  const html = render(createElement(WaitView, { deed: "create", step: "build" }));
  expect(html.match(/, done</g)?.length).toBe(2);
  expect(html).toMatch(/aria-current="step"[^>]*>.*?Make the company on Stellar/);
  // Each of the three prompts says which one it is.
  expect(
    (["make", "prove", "enter"] as const).map((s) => /\d of 3/.exec(waitWords("create", s)[1])?.[0]),
  ).toEqual(["1 of 3", "2 of 3", "3 of 3"]);
  const five = ["enter", "make", "prove", "approve", "open"] as const;
  expect(five.map((s) => /\d of 5/.exec(waitWords("backup", s)[1])?.[0])).toEqual([
    "1 of 5",
    "2 of 5",
    "3 of 5",
    "4 of 5",
    "5 of 5",
  ]);
  const backup = render(createElement(WaitView, { deed: "backup", step: "approve" }));
  expect(backup.match(/, done</g)?.length).toBe(3);
});

test("a fault has one button that goes on, and a way back", () => {
  const at = (sorry: object) =>
    controls(
      createElement(FaultView, {
        sorry: { head: "h", line: "l", next: "again", deed: "passkey", ...sorry },
        ...{ online: true, onPress: nothing, onBack: nothing },
      }),
    );
  expect(at({})).toEqual(["Try again", "Other ways to sign in"]);
  expect(at({ next: "enter" })[0]).toBe("Sign in with the passkey");
  expect(at({ next: "create" })[0]).toBe("Create a passkey");
  expect(at({ next: "check" })[0]).toBe("Check again");
  for (const next of ["ways", null]) expect(at({ next })).toEqual(["Other ways to sign in"]);
  expect(at({ deed: "backup" })).toEqual(["Try again", "Back to your company"]);
  // The new passkey is in, and the session is over.
  expect(at({ next: "enter", deed: "backup" })).toEqual([
    "Sign in with the passkey",
    "Other ways to sign in",
  ]);
  expect(at({ next: "fund", deed: "money" })).toEqual(["Try the faucet again", "Back to your company"]);
  expect(at({ create: true })).toEqual(["Try again", "Create a passkey", "Other ways to sign in"]);
  expect(at({ next: null, deed: "varial", create: true, install: true })).toEqual([
    "Get Varial (opens a new tab)",
    "Create a passkey",
    "Other ways to sign in",
  ]);
  expect(at({ deed: "varial", address: ADDRESS })).toEqual([
    "Copy the address",
    "Try again",
    "Other ways to sign in",
  ]);
});

test("the name's field has a label, and says what is wrong with it", () => {
  const html = render(
    createElement(NameView, {
      ...{ address: ADDRESS, saving: false, fault: "Write a name, or skip this." },
      ...{ onName: nothing, onSkip: nothing },
    }),
  );
  const id = /<label for="([^"]+)">Company name/.exec(html)?.[1];
  expect(html).toContain(`<input id="${id}"`);
  expect(html).toContain(`aria-describedby="${id}-hint ${id}-fault"`);
  expect(html).toContain('role="alert"');
  // Its address starts with C, so nobody takes it for a Varial address.
  expect(html).toContain("CAAA…WXYZ");
});

test("the company's own view shows its whole address, and warns of another passkey", () => {
  const view = (unread: Unread | null, over: object = {}, landed = false) =>
    createElement(MineView, {
      own: { ...own, unread, ...over },
      landed,
      ...{ online: true, balance: async () => 1n, others: async () => null, onKnow: nothing },
      ...{ onPress: nothing, onName: nothing, onDone: nothing, onBackup: nothing },
    });
  // In groups of four, as everywhere, and all of it.
  expect(text(view(null))).toContain(ADDRESS.match(/.{4}/g)?.join(" ") ?? "none");
  expect(controls(view(null))).toEqual([
    "Copy the address",
    "Add a passkey on another device",
    "Sign out",
  ]);
  expect(text(view(null))).toContain(TEST_MONEY);
  expect(text(view(null))).toContain("Theme Light Dark System");
  expect(text(view(null, {}, true))).not.toContain("Theme");
  expect(controls(view(null, { name: null }))).toContain("Name your company");
  expect(text(view({ shared: true }))).toContain("Another passkey can open this company too.");
  expect(text(view({ shared: null }))).toContain("could not check whether another passkey");
  expect(controls(view({ shared: false, late: true }, {}, true))).toEqual([
    "Copy the address",
    "Continue",
    "Get test XLM",
    "Sign out",
  ]);
  // Varial shows its own balance, and its account has no other passkey.
  const varial = text(view({ shared: null }, { passkey: undefined }));
  expect(varial).toContain("Signed in with Varial.");
  expect(varial).not.toMatch(/Balance|another passkey|another device/);
});

test("the company's own view says what a sign-out leaves here and what a lost passkey takes", () => {
  const none = { names: {}, written: {}, taken: {}, named: [] as string[] };
  const view = (over: object = {}, book: object = none) =>
    text(
      createElement(MineView, {
        own: { ...own, unread: null, ...over },
        landed: false,
        book: { ...none, ...book },
        ...{ online: true, balance: async () => 1n, others: async () => null, onKnow: nothing },
        ...{ onPress: nothing, onName: nothing, onDone: nothing, onBackup: nothing },
      }),
    );
  const plain = view();
  expect(plain).toContain(STAYS);
  expect(plain).toContain(ALL_PASSKEYS_LOST);
  expect(plain).not.toContain(KEEP_LINK_FIRST);
  expect(plain).not.toContain(OLD_NAME);
  // Varial keeps its own keys, and nothing here is said of them.
  expect(view({ passkey: undefined })).not.toContain(ALL_PASSKEYS_LOST);
  const holds = { [`p${"2".repeat(32)}`]: [{ company: own.address }] };
  expect(view({}, { taken: holds })).toContain(KEEP_LINK_FIRST);
  expect(view({}, { named: [own.address] })).toContain(OLD_NAME);
});

test("where stops sign with made addresses, a backup says what it cannot sign", () => {
  const said = () =>
    text(createElement(BackupView, { online: true, onPress: nothing, onBack: nothing }));
  const on = ON as { stops: boolean };
  const { stops } = on;
  try {
    on.stops = false;
    expect(said()).toContain("The new passkey can do everything that this one can.");
    on.stops = true;
    expect(said()).toContain(BACKUP_OPENS);
    expect(said()).not.toContain("can do everything");
  } finally {
    on.stops = stops;
  }
});

test("a company is told of missing test XLM only when Stellar says that it has none", () => {
  const late = { shared: false, late: true } as const;
  expect(moneyNow(late, 0n)).toEqual({ none: true, offer: true });
  expect(moneyNow(late, 10_000n * 10_000_000n)).toEqual({ none: false, offer: false });
  // Before the answer, and without one, nobody knows. Asking the faucet does no harm.
  for (const unknown of [undefined, null])
    expect(moneyNow(late, unknown)).toEqual({ none: false, offer: true });
  expect(moneyNow(null, 5n)).toEqual({ none: false, offer: true });
  expect(moneyNow(null, undefined)).toEqual({ none: false, offer: false });
});

test("a backup says before the first prompt how many there are, on which device, and what it can do", () => {
  const page = (online: boolean) =>
    createElement(BackupView, { online, ...{ onPress: nothing, onBack: nothing } });
  const words = text(page(true));
  expect(words).toContain(
    "If you lose this passkey, nobody can open the company again, not even Steed.",
  );
  expect(words).toContain("five times");
  expect(words).toContain("another phone, another computer or a security key");
  expect(words).toContain(ON.stops ? BACKUP_OPENS : "can do everything that this one can");
  expect(words).not.toMatch(banned);
  expect(controls(page(true))).toEqual(["Add a passkey on another device", "Not now"]);
  expect(render(page(false))).toContain('aria-disabled="true"');
  const backed = text(createElement(BackedView, { name: "North Pier Foods", onDone: nothing }));
  expect(backed).toContain("This browser goes on with the passkey it had.");
});

test("only the passkeys that Stellar has just listed can be called one's own, and by how many they are", () => {
  const says = (now: Omit<Others, "address"> | null) =>
    createElement(OtherPasskeys, { now: now && { address: ADDRESS, ...now }, onKnow: nothing });
  const one = says({ shared: true, passkeys: ["0:a", "1:b"], news: 1 });
  expect(text(one)).toContain("Another passkey can open this company too.");
  expect(text(one)).toContain("Did you add it? If not, do not send this company any money.");
  expect(controls(one)).toEqual(["Yes, I added it"]);
  // Whoever added one does not take a second one that is not theirs for it.
  const two = says({ shared: true, passkeys: ["0:a", "1:b", "7:c"], news: 2 });
  expect(text(two)).toContain("2 other passkeys can open this company too. Did you add all of them?");
  expect(controls(two)).toEqual(["Yes, I added all of them"]);
  // One that is counted and cannot be shown is warned of, and nobody can call it theirs.
  for (const now of [null, { shared: true }, { shared: null }]) {
    expect(text(says(now))).toContain("Another passkey can open this company too.");
    expect(controls(says(now))).toEqual([]);
  }
  expect(text(says({ shared: true }))).toContain("Steed could not read which one it is.");
});

test("a backup keeps the page as it is, and says at the end that it works", async () => {
  const { flow, told, calls } = desk();
  await flow.press("passkey");
  told.length = 0;
  const closed = flow.open("backup");
  expect(flow.now().view).toEqual({ at: "backup" });
  await flow.press("backup");
  expect(calls).toEqual(["passkey", "backup"]);
  expect(flow.now()).toMatchObject({ open: true, view: { at: "backed" } });
  // Nobody signed in or out, so no page drops what it shows.
  expect(told).toEqual([]);
  flow.close();
  expect(await closed).toBe(false);
  // With the dialog closed over the last prompt, it opens again to say so.
  await flow.press("backup");
  expect(flow.now()).toMatchObject({ open: true, view: { at: "backed" } });
});

test("a backup that did not work leads back to the company, and one that ended the sign-in to the ways in", async () => {
  const stops = async (code: "CANCELLED" | "ADDED", out: boolean) => {
    const page = desk({
      async addBackup() {
        if (out) await page.leave();
        throw new SignInFault(code, "h", "l", out ? "enter" : "again");
      },
    });
    await page.flow.press("passkey");
    page.told.length = 0;
    void page.flow.open("mine");
    await page.flow.press("backup");
    expect(page.flow.now().view).toMatchObject({ at: "fault", sorry: { deed: "backup" } });
    page.flow.back();
    return [page.flow.now().view.at, page.told];
  };
  expect(await stops("CANCELLED", false)).toEqual(["mine", []]);
  expect(await stops("ADDED", true)).toEqual(["ways", ["out"]]);
});

const listed: Others = { address: ADDRESS, shared: true, passkeys: ["0:a", "1:b"], news: 1 };

test("a passkey that the person calls theirs is not asked about again, and lets the page go on", async () => {
  const shared = async () => signed({ name: "North Pier Foods", shared: true });
  const { flow, signed, told, knows } = desk({ continueWithPasskey: () => shared() });
  const closed = flow.open();
  await flow.press("passkey");
  expect(flow.now().view).toEqual({ at: "mine", landed: true });
  // A list that Stellar did not give is nobody's.
  flow.known({ address: ADDRESS, shared: true });
  expect(knows).toEqual([]);
  flow.known(listed);
  // Exactly the ones that were on the screen, for the company they are of.
  expect(knows).toEqual([[ADDRESS, ["0:a", "1:b"]]]);
  expect(flow.now().open).toBe(false);
  expect(await closed).toBe(true);
  expect(told).toEqual(["in", "Signed in as North Pier Foods."]);
});

test("a yes to one company's passkeys leaves its late test money to be read", async () => {
  const late = async () => signed({ name: "North Pier Foods", shared: true, money: "late" });
  const { flow, signed, knows } = desk({ continueWithPasskey: () => late() });
  void flow.open();
  await flow.press("passkey");
  flow.known(listed);
  expect(knows).toHaveLength(1);
  expect(flow.now()).toMatchObject({ open: true, view: { at: "mine", landed: true } });
});

test("a yes to one company's passkeys never counts for another company", async () => {
  const shared = async () => signed({ name: "North Pier Foods", shared: true });
  const { flow, signed, knows, turn } = desk({ continueWithPasskey: () => shared() });
  void flow.open();
  await flow.press("passkey");
  // Another tab signs in as another company while this one shows the first one's passkeys.
  turn(`C${"B".repeat(55)}`);
  flow.known(listed);
  expect(knows).toEqual([]);
  expect(flow.now().open).toBe(true);
});

test("a warning that comes with a backup is read before the dialog closes", async () => {
  for (const shared of [true, null]) {
    const { flow, signed, told } = desk({
      addBackup: async () => signed({ name: "North Pier Foods", shared }),
    });
    await flow.press("passkey");
    told.length = 0;
    const closed = flow.open("backup");
    await flow.press("backup");
    expect(flow.now()).toMatchObject({ open: true, view: { at: "backed" } });
    // The cross and Continue both lead over it.
    flow.close();
    expect(flow.now()).toMatchObject({ open: true, view: { at: "mine", landed: true } });
    flow.done();
    expect(flow.now().open).toBe(false);
    expect(await closed).toBe(false);
    expect(told).toEqual([]);
  }
});

test("the company's own view asks Stellar again, and a warning nobody has read stays", () => {
  /** now: what Stellar says at this moment. Undefined while it is asked. */
  const says = (now: boolean | null | undefined, unread: Unread | null, over: object = {}) => {
    const { warns, unsure } = sharedNow(
      { ...own, unread, ...over },
      now === undefined ? null : { shared: now },
    );
    return warns ? "warns" : unsure ? "unsure" : "quiet";
  };
  // A passkey that was added after the sign-in, or after Continue.
  expect(says(true, null)).toBe("warns");
  expect([says(false, null), says(undefined, null)]).toEqual(["quiet", "quiet"]);
  // Stellar gave no answer. That is not a yes.
  expect(says(null, null)).toBe("unsure");
  expect([says(null, { shared: true }), says(false, { shared: true })]).toEqual(["warns", "warns"]);
  expect([says(null, { shared: null }), says(false, { shared: null })]).toEqual(["unsure", "quiet"]);
  expect(says(true, { shared: true }, { passkey: undefined })).toBe("quiet");
});

test("a balance that Stellar did not say is never shown as zero", () => {
  const said = (stroops: bigint | null | undefined) =>
    render(createElement("p", null, createElement(BalanceWords, { stroops })));
  expect(said(undefined)).toContain("Reading it from Stellar.");
  expect(said(null)).toContain("Stellar did not answer, so the balance is not shown.");
  expect(said(99_876_500_000n)).toContain("9,987.65 XLM");
  // Words before the amount stand there only with an amount after them.
  const led = (stroops: bigint | undefined) =>
    render(
      createElement("p", null, createElement(BalanceWords, { stroops, lead: "Your company holds" })),
    );
  expect(led(undefined)).toBe("<p>Reading the balance from Stellar.</p>");
  expect(led(10_000_000n)).toBe("<p>Your company holds <b>1 XLM</b></p>");
});

test("the dialog's headline follows what it shows", () => {
  expect(headOf({ at: "ways" }, null)).toBe("Sign in");
  expect(headOf({ at: "ways", making: true }, null)).toBe("Create your company");
  expect(headOf({ at: "mine", landed: false }, own)).toBe("North Pier Foods");
  expect(headOf({ at: "mine", landed: false }, { ...own, name: null })).toBe("CAAA…WXYZ");
  expect(headOf({ at: "wait", deed: "varial", step: "wallet" }, null)).toBe("Look at Varial.");
  expect(headOf({ at: "backup" }, own)).toBe("Add a backup passkey");
  expect(headOf({ at: "backed" }, own)).toBe("Your backup works.");
});

test("a way out is a link, and the sign-in is a button on the same page", () => {
  const out = (to: string) => render(createElement(WayOut, { to }, "Go"));
  expect(out("/board")).toContain('<a href="/board">Go</a>');
  expect(out("#sign-in")).toContain('<button type="button" aria-haspopup="dialog">Go</button>');
});

test("the demo's line carries on as the demo's shipper before it starts again", () => {
  const line = (last: string | null) =>
    createElement(Demo, { plays: true, last, online: true, onBegin: nothing });
  expect(controls(line("a b"))).toEqual(["Carry on with Order 204", "start it again"]);
  // With no seat in them the shipment would open as the acting company, which has no such shipment.
  expect(render(line("a b"))).toContain('href="/shipments/a%20b?seat=1"');
  expect(render(line(null))).toContain('href="/board?seat=1"');
});
