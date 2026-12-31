// Signing in through the real pages, in Chromium with the browser's own virtual authenticator, on the real build and on
// Stellar Testnet: the dialog over the page, what stays on a page after a sign-out, every way on where a sign-in stops,
// an invitation, a whole trip on two devices as a company with a passkey and with a wallet, a carrier that lost all its
// browser had, money taken back, a whole order of six companies in six browser profiles, and the earlier demos' own
// sign-in. The money is read from Stellar and never from the page. At the end everything that any of these browsers sent
// and everything that the server kept is searched for the words and the keys of the orders, and each link is
// opened once more with the server switched off.
import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import {
  type BrowserContext,
  type CDPSession,
  chromium,
  type Locator,
  type Page,
  webkit,
} from "@playwright/test";
import type { Outcome } from "@steed/sdk/private-wire";
import { keySigner } from "@steed/sdk/waybill";
import { hash, Keypair, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { ON } from "../../../apps/web/lib/ship/private/on";
import {
  ACCEPTED,
  AGAIN,
  acceptFault,
  beforeLock,
  beforePickup,
  CLOSED,
  KEEP_LINK_FIRST,
  madeWords,
  NOT_CHECKED,
  ONE_APPROVAL,
  oneKey,
  PASSKEY_REMOVED,
  RESULT,
  SHARE,
  STAYS,
  signsHere,
  USUAL_PUBLIC,
  WITH_USUAL,
  whyUsual,
} from "../../../apps/web/lib/ship/private/words";
import { balanceOf } from "../../../apps/web/lib/ship/testnet";
import { TESTNET } from "../../../packages/accounts/src/protocol";
import { found } from "../../../packages/shipments/test/shapes";
import { listOf, onStellar, raw } from "./ledger";
import { openResult, RESULT_ASKED } from "./result";
import { copied, covered, unsaid } from "./says";
import { type Site, throwawaySponsor, withSite } from "./serve";

const usage =
  "Usage: bun --no-env-file scripts/quality/ship/passkey-browser.ts --testnet [--shots <folder>] [--only home,back | --only company]";
const started = Date.now();
const say = (words: string) =>
  console.info(`${((Date.now() - started) / 1000).toFixed(1).padStart(6)} s  ${words}`);

/**
 * What a page asks of the Varial extension, answered by a stand-in with this key. It speaks the extension's own messages,
 * so the page runs the SDK it always runs. The key stays in this process.
 */
async function varial(
  context: BrowserContext,
  key: Keypair,
  prompted: () => void,
  answered: () => Promise<void>,
) {
  type Asked = { type: string; blob?: string; entryXdr?: string; transactionXdr?: string };
  await context.exposeFunction("steedStandIn", async (asked: Asked) => {
    if (asked.type.startsWith("SUBMIT_")) await answered();
    const signerAddress = key.publicKey();
    const signed = (raw: Uint8Array) => {
      prompted();
      return Buffer.from(raw).toString("base64");
    };
    if (asked.type === "SUBMIT_BLOB")
      return { signedBlob: signed(key.signMessage(asked.blob as string)), signerAddress };
    if (asked.type === "SUBMIT_AUTH_ENTRY")
      return {
        signedAuthEntry: signed(key.sign(hash(Buffer.from(asked.entryXdr as string, "base64")))),
        signerAddress,
      };
    if (asked.type === "SUBMIT_TRANSACTION") {
      const tx = TransactionBuilder.fromXdr(asked.transactionXdr as string, TESTNET.networkPassphrase);
      tx.sign(key);
      prompted();
      return { signedTransaction: tx.toXdr(), signerAddress };
    }
    return {
      publicKey: signerAddress,
      isAllowed: true,
      isConnected: true,
      networkDetails: { network: "TESTNET", networkPassphrase: TESTNET.networkPassphrase },
    };
  });
  await context.addInitScript(() => {
    Object.assign(window, { freighter: true });
    const { steedStandIn } = window as never as { steedStandIn(asked: unknown): Promise<object> };
    window.addEventListener("message", async ({ data }) => {
      if (data?.source !== "FREIGHTER_EXTERNAL_MSG_REQUEST") return;
      const answer = await steedStandIn(data);
      const source = "FREIGHTER_EXTERNAL_MSG_RESPONSE";
      window.postMessage({ source, messagedId: data.messageId, ...answer }, location.origin);
    });
  });
}

/** What people typed into their orders and what their browsers keep for themselves. Steed's server may get none of it. */
const theirs = new Map<string, string>();
const word = (what: string, text: string) => {
  theirs.set(what, text);
  return text;
};
/** Everything that a browser sent, to whomever: the way, the address, the headers and the body. */
const sent: string[] = [];
/** The orders that a server said yes to. */
const made = new Set<string>();
/** Each full link that was copied, with what its trips came to on Stellar. */
const shares = new Map<string, string[]>();
/**
 * The keys that this browser has now: of its orders, its places, its companies and its loggers. The locked copy of an
 * address made for an order is no such key: the server keeps it too, and only the device's answer opens it.
 */
/** Each result link that was copied, with what it says while Steed answers. */
const results = new Map<string, Outcome>();
/** The keys that this browser has now: of its orders, its places, its companies and its loggers. */
async function secrets(page: Page) {
  if (!page.url().startsWith("http")) return;
  const all = await page.evaluate(() => [localStorage, sessionStorage].map((kept) => ({ ...kept })));
  const look = (value: unknown, at: string): void => {
    if (typeof value === "string") {
      // A waybill's id is public, and so is a hash.
      const secret =
        /(^|\.)(key|(?<!kept\.)box|seat|secret|feeKey|loggers\.[^.]+|links\..+|steed\.invitation)$/;
      if (/^[[{]/.test(value)) look(JSON.parse(value), at);
      else if (secret.test(at)) {
        const bare = value.replace(/^.*#/, "").replace(/@.*$/, "");
        word(`${at} (${bare.slice(-4)})`, bare);
      }
    } else if (value && typeof value === "object")
      for (const [key, one] of Object.entries(value)) look(one, at ? `${at}.${key}` : key);
  };
  for (const kept of all) look(kept, "");
}

/** A passkey of a virtual device, as the browser's own tools hand it over. */
type Credential = {
  credentialId: string;
  isResidentCredential: boolean;
  rpId?: string;
  privateKey: string;
  userHandle?: string;
  signCount: number;
};
/**
 * One person with one device: a page, and an authenticator or a wallet that says yes to every prompt. hasPrf: whether
 * the device can give a page the secret answer that locks an address made for an order. Most can today.
 */
async function person(context: BrowserContext, key?: Keypair, hasPrf = true) {
  let prompts = 0;
  // A prompt that the person has not answered yet. The page waits, as it does for a real device or a real wallet.
  let answer = Promise.resolve();
  if (key)
    await varial(
      context,
      key,
      () => void prompts++,
      () => answer,
    );
  await context.exposeFunction("steedAnswered", () => answer);
  await context.addInitScript(() => {
    const { get } = CredentialsContainer.prototype;
    CredentialsContainer.prototype.get = async function (options) {
      await (window as never as { steedAnswered(): Promise<void> }).steedAnswered();
      return get.call(this, options);
    };
  });
  context.on("request", (request) => {
    const body = request.postDataBuffer();
    sent.push(
      `${request.method()} ${request.url()}`,
      JSON.stringify(request.headers()),
      ...(body ? [body.toString("utf8"), body.toString("latin1")] : []),
    );
  });
  context.on("response", (response) => {
    const request = response.request();
    if (request.method() !== "POST" || !request.url().endsWith("/api/v1/private/orders")) return;
    if (response.ok()) made.add(request.postDataJSON().ref);
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const cdp: CDPSession = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const device = async (transport: "internal" | "usb") =>
    (
      await cdp.send("WebAuthn.addVirtualAuthenticator", {
        options: {
          protocol: "ctap2",
          transport,
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
          automaticPresenceSimulation: true,
          hasPrf,
        },
      })
    ).authenticatorId;
  const first = await device("internal");
  let plugged: string | undefined;
  /** From now on only this one of the two devices is touched, whichever a page asks. */
  const touch = async (second: boolean) => {
    for (const [authenticatorId, enabled] of [
      [first, !second],
      [plugged as string, second],
    ] as const)
      await cdp.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId, enabled });
  };
  cdp.on("WebAuthn.credentialAsserted", () => void prompts++);
  cdp.on("WebAuthn.credentialAdded", () => void prompts++);
  return {
    page,
    errors,
    key,
    prompts: () => prompts,
    /** From now on a prompt stays open, until what this returns is called. */
    leavesPromptsOpen() {
      let go = () => {};
      answer = new Promise((done) => {
        go = done;
      });
      return () => go();
    },
    /** What the device calls its passkeys. */
    called: async () => {
      const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId: first });
      return credentials.map((one) => (one as { userName?: string }).userName);
    },
    verified: (isUserVerified: boolean) =>
      cdp.send("WebAuthn.setUserVerified", { authenticatorId: first, isUserVerified }),
    forget: () => cdp.send("WebAuthn.clearCredentials", { authenticatorId: first }),
    /**
     * Plugs in a second device for the five prompts of a backup. Only the device that a prompt is meant for is touched,
     * and the old passkey is asked first and fourth. Answers a way to read what the second one holds. turns: whether each
     * prompt from now on is for the second device, where they come in another order.
     */
    async other(turns = [false, true, true, false, true, false]) {
      const id = await device("usb");
      plugged = id;
      const [now = false, ...next] = turns;
      await touch(now);
      const turn = () => {
        const second = next.shift();
        if (second !== undefined) void touch(second);
      };
      cdp.on("WebAuthn.credentialAsserted", turn);
      cdp.on("WebAuthn.credentialAdded", turn);
      return async () => {
        const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId: id });
        assert.equal(credentials.length, 1, "The second device does not hold one passkey");
        return credentials[0]!;
      };
    },
    touch,
    /**
     * The first device answers once, for no page of Steed. Chromium's virtual device checks its person no more after a
     * few questions in a row that nobody touched it for, and one answer lets it begin again.
     */
    async wakes() {
      const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId: first });
      await touch(false);
      await page.evaluate(async (id) => {
        await navigator.credentials.get({
          publicKey: {
            challenge: crypto.getRandomValues(new Uint8Array(32)),
            userVerification: "required",
            allowCredentials: [
              { type: "public-key", id: Uint8Array.from(atob(id), (c) => c.charCodeAt(0)) },
            ],
          },
        });
      }, credentials[0]!.credentialId);
      await touch(true);
    },
    /** This device holds that passkey from now on. */
    takes: (credential: Credential) =>
      cdp.send("WebAuthn.addCredential", { authenticatorId: first, credential }),
    /** The transactions this browser kept a note of, for its receipts. */
    hashes: () =>
      page.evaluate(() => {
        const { receipts = {} } = JSON.parse(localStorage.getItem("steed.ship.1") ?? "{}");
        return Object.values(receipts as Record<string, { hashes: string[] }>).flatMap((r) => r.hashes);
      }),
    /** The invitation this tab keeps for a reload. */
    invitation: () => page.evaluate(() => sessionStorage.getItem("steed.invitation")),
    /** The readings that this browser made up for a box: how many, and how many of them with the box open. */
    readings: () =>
      page.evaluate(() => {
        const { runs = {} } = JSON.parse(localStorage.getItem("steed.ship.1") ?? "{}");
        const all = Object.values(runs as Record<string, { readings: { opened: boolean }[] }>);
        const readings = all.flatMap((run) => run.readings);
        return { made: readings.length, opened: readings.filter((one) => one.opened).length };
      }),
    wallet: () =>
      page.evaluate(() => {
        const { wallet } = JSON.parse(localStorage.getItem("steed.ship.1") ?? "{}");
        return wallet?.address as string | undefined;
      }),
  };
}
type Person = Awaited<ReturnType<typeof person>>;
let folder: string | undefined;
/** A picture of the page as it stands, on a computer and on a phone. */
async function shot({ page }: Person, name: string) {
  if (!folder) return;
  const was = page.viewportSize();
  for (const [width, height] of [
    [1280, 800],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(350);
    await page.screenshot({ path: `${folder}/${name}-${width}.png` });
  }
  if (was) await page.setViewportSize(was);
}
const dialog = ({ page }: Person) => page.getByRole("dialog");
const press = (p: Person, name: string | RegExp) =>
  dialog(p).getByRole("button", { name }).first().click();
const opener = ({ page }: Person) => page.getByRole("button", { name: "Sign in", exact: true }).first();

/** The company in the header. A press opens what it says of itself. */
const chip = ({ page }: Person) => page.locator("header.top .chip button.seat").first();
/** Signs out from whatever page is open, and says when the dialog is gone. */
async function signOut(p: Person) {
  await chip(p).click();
  await p.page.getByRole("button", { name: "Sign out" }).first().click();
  await dialog(p).waitFor({ state: "hidden" });
}

let free = 3;
const waiting: (() => void)[] = [];
/** Steed makes three accounts at a time, for everybody together. So the people here wait for each other. */
async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (free) free--;
  else await new Promise<void>((go) => waiting.push(go));
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else free++;
  }
}

/** Opens a company in the open dialog, up to its name, and gives it one. */
async function create(p: Person, name?: string) {
  const asks = dialog(p).getByLabel("Company name");
  if (name) word(`the company ${name}`, name);
  if (p.key) await press(p, /^Connect Varial/);
  else await inTurn(() => make(p));
  await asks.waitFor();
  if (name) await asks.fill(name);
  await press(p, name ? "Save the name" : "Skip");
  await read(p);
  return (await p.wallet()) as string;
}
/**
 * After a sign-in the dialog closes by itself, unless there is something to read first: the faucet was late, or Stellar
 * did not say who else opens the company. The person then asks for the money again and presses Continue.
 */
async function read(p: Person) {
  const go = dialog(p).getByRole("button", { name: "Continue", exact: true });
  for (let left = 300; (await dialog(p).isVisible()) && !(await go.isVisible()); left--) {
    assert(left, await dialog(p).innerText());
    await p.page.waitForTimeout(100);
  }
  if (!(await dialog(p).isVisible())) return;
  const words = (await dialog(p).innerText()).replace(/\s+/g, " ");
  assert(!words.includes("can open this company too"), words);
  say(`the dialog has something to read: ${words.slice(0, 200)}`);
  const more = dialog(p).getByRole("button", { name: /^(Get test XLM|Try the faucet again)$/ });
  for (let left = 10; await more.isVisible(); left--) {
    assert(left, await dialog(p).innerText());
    await more.click();
    await go.or(more).first().waitFor({ timeout: 60_000 });
  }
  await go.click();
  await dialog(p).waitFor({ state: "hidden" });
}
/**
 * Makes a passkey and its company, and presses what the words lead to when Testnet is busy. A transaction that got lost
 * runs out after 45 seconds, and only then the dialog says to create the company again.
 */
async function make(p: Person) {
  const asks = dialog(p).getByLabel("Company name");
  await press(p, /^Create a passkey/);
  for (let left = 25; ; left--) {
    const words = dialog(p).getByRole("button", {
      name: /^(Try again|Check again|Sign in with the passkey|Create a passkey)/,
    });
    await asks.or(words).first().waitFor({ timeout: 90_000 });
    if (await asks.isVisible()) return;
    const head = (await dialog(p).innerText()).replace(/\s+/g, " ").slice(0, 100);
    assert(left, head);
    say(`the dialog says: ${head}`);
    await p.page.waitForTimeout(4000);
    const next = await words.first().innerText();
    // The virtual device has room for three passkeys, and one that opens nothing keeps its place. When Steed was busy
    // the next press uses the same passkey, so it stays.
    if (/^(Try again|Create)/.test(next) && !head.includes("Steed is busy")) await p.forget();
    await words.first().click();
  }
}

async function signIn(p: Person, origin: string) {
  const { page } = p;
  await page.goto(`${origin}/board`);
  const address = page.url();
  await opener(p).click();
  await dialog(p).waitFor();
  assert(
    await dialog(p).evaluate((box) => box.contains(document.activeElement)),
    "The focus is in the dialog",
  );
  await page.keyboard.press("Escape");
  await dialog(p).waitFor({ state: "hidden" });
  assert(await opener(p).evaluate((button) => button === document.activeElement), "The focus is back");
  assert.equal(page.url(), address);
  say("sign-in opened over the page and Escape gave the focus back");

  await opener(p).click();
  const company = await create(p);
  assert.match(company, /^C[A-Z2-7]{55}$/);
  assert.equal(page.url(), address);
  assert.equal(await balanceOf(company), 100_000_000_000n);
  say(`a new company with ${p.prompts()} prompts, 10,000 XLM: ${company}`);

  let before = p.prompts();
  await page.reload();
  await page.getByText(company.slice(-4)).first().waitFor();
  assert.equal(await opener(p).count(), 0);
  assert.equal(p.prompts(), before);
  say("still signed in after a reload, with no prompt");

  // The browser forgets everything. The passkey alone comes back to the same company.
  await page.evaluate(() => localStorage.clear());
  await page.context().clearCookies();
  await page.reload();
  await p.verified(false);
  await opener(p).click();
  await press(p, /^Continue with a passkey/);
  await dialog(p).getByText("The passkey prompt was closed.").waitFor({ timeout: 90_000 });
  assert.equal(await p.wallet(), undefined);
  say("a device that did not check its person signed nobody in");
  await p.verified(true);
  before = p.prompts();
  await press(p, "Try again");
  const asks = dialog(p).getByLabel("Company name");
  await asks.waitFor({ timeout: 60_000 });
  await press(p, "Skip");
  await dialog(p).waitFor({ state: "hidden" });
  assert.equal(await p.wallet(), company);
  assert.equal(p.prompts() - before, 1);
  assert.equal(page.url(), address);
  say("a cleared browser came back to the same company with one prompt");
}

/**
 * A company is made on a device that gives secret answers, and on one that does not. The passkey that the page made then
 * says itself which it is: the first one answers a question the same way each time, and the other one gives nothing.
 */
async function answers(gives: Person, plain: Person, origin: string) {
  for (const p of [gives, plain]) {
    await p.page.goto(`${origin}/board`);
    await opener(p).click();
    const company = await create(p, "Harbor Street Clinic");
    assert.match(company, /^C[A-Z2-7]{55}$/);
    assert.equal(await balanceOf(company), 100_000_000_000n);
    const given = await p.page.evaluate(async () => {
      const ask = async (fill: number) => {
        const got = await navigator.credentials.get({
          publicKey: {
            challenge: crypto.getRandomValues(new Uint8Array(32)),
            userVerification: "required",
            extensions: { prf: { eval: { first: new Uint8Array(32).fill(fill) } } },
          },
        });
        if (!(got instanceof PublicKeyCredential)) throw Error("The device gave no passkey.");
        const first = got.getClientExtensionResults().prf?.results?.first;
        return first instanceof ArrayBuffer ? [...new Uint8Array(first)].join() : null;
      };
      return [await ask(1), await ask(1), await ask(2)];
    });
    const [one, again, other] = given;
    if (p === gives) {
      assert.equal(one?.split(",").length, 32, "The passkey gives 32 bytes");
      assert.equal(one, again);
      assert.notEqual(one, other);
    } else assert.deepEqual(given, [null, null, null]);
    say(
      p === gives
        ? `${company} is on a device that gives secret answers: the same one each time, another for another order`
        : `${company} is on a device that gives none, and was made all the same`,
    );
  }
}

/** Every way out of the dialog leaves the page and its address as they were, and gives the focus back to the button. */
async function closes(origin: string) {
  for (const engine of [webkit, chromium]) {
    const browser = await engine.launch();
    try {
      for (const [path, button] of [
        ["/", "header.top"],
        ["/board", "main"],
      ] as const) {
        const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
        await page.goto(`${origin}${path}`);
        const opens = page.locator(button).getByRole("button", { name: "Sign in", exact: true }).first();
        const box = page.getByRole("dialog");
        for (const way of ["Escape", "Close", "outside"]) {
          await opens.click();
          await box.waitFor();
          await page.waitForTimeout(300);
          if (way === "Escape") await page.keyboard.press("Escape");
          else if (way === "Close") await box.getByRole("button", { name: "Close" }).click();
          else await page.mouse.click(8, 200);
          await box.waitFor({ state: "hidden" });
          await page.waitForTimeout(200);
          const back = await opens.evaluate((one) => one === document.activeElement);
          assert(back, `${engine.name()} ${path}: ${way} did not give the focus back`);
          assert.equal(page.url(), `${origin}${path}`);
        }
        await page.close();
      }
    } finally {
      await browser.close();
    }
  }
  say("Escape, Close and a press outside gave the focus back, in WebKit and in Chromium");
}

/** From Home: a company is made, and comes back after a reload and after a sign-out, always on the same page. */
async function home(p: Person, origin: string) {
  const { page } = p;
  await page.goto(origin);
  const address = page.url();
  await shot(p, "01-home-signed-out");
  await opener(p).click();
  await dialog(p).waitFor();
  await dialog(p)
    .getByRole("button", { name: /^Create a passkey/ })
    .waitFor();
  assert.deepEqual(
    (await dialog(p).getByRole("button").allInnerTexts()).filter((name) => /passkey|Varial/.test(name)),
    ["Continue with a passkey", "Create a passkey", "Connect Varial"],
  );
  await shot(p, "02-the-ways-to-sign-in");
  const company = await create(p, "North Pier Foods");
  assert.equal(page.url(), address);
  await chip(p).getByText("North Pier Foods").waitFor();
  await page.getByRole("link", { name: "Write an order" }).first().waitFor();
  await page.getByRole("link", { name: "Open Shipping" }).waitFor();
  assert.deepEqual(await p.called(), ["North Pier Foods"]);
  await shot(p, "04-home-signed-in");
  await page.reload();
  await chip(p).getByText("North Pier Foods").waitFor();
  await chip(p).click();
  await dialog(p).getByText(company).waitFor();
  await dialog(p).getByText("10,000 XLM").or(dialog(p).getByText("10000 XLM")).first().waitFor();
  await shot(p, "05-your-company");
  await page.keyboard.press("Escape");
  await signOut(p);
  await opener(p).waitFor();
  assert.equal(page.url(), address);
  assert.equal(await p.wallet(), undefined);
  const before = p.prompts();
  await opener(p).click();
  await press(p, /^Continue with a passkey/);
  // The company has its name already, so the dialog closes by itself.
  await dialog(p).waitFor({ state: "hidden", timeout: 60_000 });
  await chip(p).getByText("North Pier Foods").waitFor();
  assert.deepEqual([await p.wallet(), p.prompts() - before], [company, 1]);
  assert.equal(page.url(), address);
  say("Home: made, named, reloaded, signed out and in again with the same passkey, on one address");
  await leaves(p, origin);
}

/** After a sign-out nothing of the company stays, before anything else has answered, in this tab and in another one. */
async function leaves(p: Person, origin: string) {
  const { page } = p;
  const session = "**/api/v1/session";
  const main = (one = page) => one.locator("main").innerText();
  const back = async () => {
    await opener(p).click();
    await press(p, /^Continue with a passkey/);
    await dialog(p).waitFor({ state: "hidden", timeout: 60_000 });
  };
  for (const [path, there] of [
    ["/board", "Write an order"],
    ["/work", "Carrying"],
    ["/orders/new", "What are you sending?"],
  ] as const) {
    await page.goto(`${origin}${path}`);
    await chip(p).getByText("North Pier Foods").waitFor();
    await page.locator("main").getByText(there).first().waitFor();
    if (path === "/orders/new") await page.getByLabel("Order number").fill("SECRET-7");
    let held = 0;
    const waits: (() => void)[] = [];
    await page.route(session, async (route) => {
      // The dialog's own calls go through. What the page asks after the sign-out has to wait.
      if (await p.wallet()) return route.continue();
      held++;
      await new Promise<void>((go) => waits.push(go));
      await route.continue();
    });
    await signOut(p);
    await opener(p).waitFor();
    assert(!(await main()).includes(there), `${path} went on as the last company: ${await main()}`);
    assert(held, `${path} did not ask who is signed in now`);
    for (const go of waits) go();
    await page.unrouteAll({ behavior: "wait" });
    await page
      .getByText(/^Sign in to (see your shipments|see the trips you carry|write an order)\.$/)
      .first()
      .waitFor();
    await shot(p, `06-signed-out${path.replaceAll("/", "-")}`);
    await back();
    await page.locator("main").getByText(there).first().waitFor();
    assert.equal(page.url(), `${origin}${path}`);
    if (path === "/orders/new") assert.equal(await page.getByLabel("Order number").inputValue(), "");
  }
  say("a sign-out took the company off the board, the work list and a half-written order at once");

  const other = await page.context().newPage();
  await other.goto(`${origin}/board`);
  await other.locator("header.top .chip").getByText("North Pier Foods").waitFor();
  await signOut(p);
  await other.getByRole("button", { name: "Sign in", exact: true }).first().waitFor();
  assert(!(await main(other)).includes("Write an order"));
  await other.close();
  say("and off another tab");
}

/** The faucet is silent, so there is something to read. Only Continue says that it was read. */
async function warned(p: Person, origin: string) {
  const { page } = p;
  const faucet = "https://friendbot.stellar.org/**";
  await page.route(faucet, (route) => route.abort());
  await page.goto(`${origin}/board`);
  await opener(p).click();
  await inTurn(() => make(p));
  const go = dialog(p).getByRole("button", { name: "Continue", exact: true });
  await shot(p, "03-the-name");
  await page.keyboard.press("Escape");
  await go.waitFor();
  assert(await dialog(p).evaluate((box) => box.matches(":modal")), "Escape skipped what has to be read");
  await shot(p, "07-something-to-read");
  await page.keyboard.press("Escape");
  await dialog(p).waitFor({ state: "hidden" });
  await chip(p).click();
  await page
    .getByRole("button", { name: /^Address/ })
    .first()
    .click();
  await go.click();
  await dialog(p).waitFor({ state: "hidden" });
  await chip(p).click();
  await page
    .getByRole("button", { name: /^Address/ })
    .first()
    .click();
  await dialog(p).getByRole("button", { name: "Sign out" }).waitFor();
  assert.equal(await go.count(), 0);
  await page.unroute(faucet);
  await press(p, "Get test XLM");
  await dialog(p)
    .getByText(/10,?000 XLM/)
    .first()
    .waitFor();
  say("what a sign-in had to say stayed until Continue was pressed, and then the faucet paid");
}

/** Stellar says that two passkeys open the company. The warning stays, over a reload and in another tab, until Continue. */
async function shared(p: Person, origin: string) {
  const { page } = p;
  await page.context().route("https://soroban-testnet.stellar.org/**", async (route) => {
    const tx = /"transaction":"([^"]+)"/.exec(route.request().postData() ?? "")?.[1];
    if (!tx || !Buffer.from(tx, "base64").includes("get_context_rules_count")) return route.continue();
    const response = await route.fetch();
    const json = await response.json();
    if (json.result?.results?.[0]) json.result.results[0].xdr = xdr.ScVal.scvU32(2).toXdr("base64");
    await route.fulfill({ response, json });
  });
  await page.goto(`${origin}/board`);
  await opener(p).click();
  await inTurn(() => make(p));
  await dialog(p).getByLabel("Company name").fill("North Pier Foods");
  await press(p, "Save the name");
  const warning = (one = page) =>
    one.getByRole("dialog").getByText("Another passkey can open this company too.");
  await warning().waitFor();
  await page.reload();
  await warning().waitFor();
  const other = await page.context().newPage();
  await other.goto(`${origin}/work`);
  await warning(other).waitFor();
  await other.close();
  await shot(p, "08-another-passkey-after-a-reload");
  await press(p, "Continue");
  await dialog(p).waitFor({ state: "hidden" });
  await page.reload();
  await chip(p).getByText("North Pier Foods").waitFor();
  await page.waitForTimeout(2500);
  assert.equal(await dialog(p).count(), 0);
  await chip(p).click();
  await page
    .getByRole("button", { name: /^Address/ })
    .first()
    .click();
  await warning().waitFor();
  assert.equal(await dialog(p).getByRole("button", { name: "Continue", exact: true }).count(), 0);
  say("a warning about another passkey came back after a reload and in another tab, until Continue");
}

/** Where a sign-in or an order stops, the page has the way on beside the words, and keeps what was typed. */
async function stops(p: Person, origin: string) {
  const { page } = p;
  const names = async () =>
    (await dialog(p).locator(".does").locator("button, a").allInnerTexts()).map((name) =>
      name.replace(/\s+/g, " ").trim(),
    );
  for (const [path, words, here] of [
    ["/docs", "Docs", "Docs"],
    ["/verify", "Check a link", "Check a link"],
  ] as const) {
    await page.goto(`${origin}${path}`);
    const menu = page.getByRole("navigation", { name: "Main" });
    await menu.getByRole("link", { name: words }).waitFor();
    assert.equal(await menu.locator("[aria-current]").innerText(), here);
    await opener(p).click();
    await dialog(p).getByRole("heading", { name: "Sign in" }).waitFor();
    assert.equal(page.url(), `${origin}${path}`);
    await page.keyboard.press("Escape");
    await dialog(p).waitFor({ state: "hidden" });
  }
  await page.goto(`${origin}/orders/new`);
  await page.locator("main").getByText("Sign in to write an order.").waitFor();
  await page.locator("main").getByRole("button", { name: "Sign in", exact: true }).click();
  await press(p, "Connect Varial");
  await dialog(p).getByRole("heading", { name: "No Varial was found in this browser." }).waitFor();
  assert.deepEqual(await names(), [
    "Get Varial (opens a new tab)",
    "Create a passkey",
    "Other ways to sign in",
  ]);
  assert.equal(
    await dialog(p)
      .getByRole("link", { name: /^Get Varial/ })
      .getAttribute("href"),
    "https://varialwallet.com/",
  );
  await shot(p, "09-no-varial");
  await press(p, "Other ways to sign in");
  await page.context().setOffline(true);
  const offline = "You are offline. Nothing is sent while you are.";
  await dialog(p).getByText(offline).first().waitFor();
  // One is for the eye and one is read aloud.
  assert.equal(await dialog(p).getByText(offline).count(), 2);
  assert.equal((await dialog(p).ariaSnapshot()).split(offline).length - 1, 1);
  await shot(p, "09-offline");
  await page.context().setOffline(false);
  // This device has no passkey yet, so the prompt can only be closed.
  await press(p, /^Continue with a passkey/);
  await dialog(p).getByRole("heading", { name: "The passkey prompt was closed." }).waitFor();
  assert.deepEqual(await names(), ["Try again", "Create a passkey", "Other ways to sign in"]);
  await shot(p, "09-prompt-closed");
  const company = await create(p, "North Pier Foods");
  assert.deepEqual(await p.called(), ["North Pier Foods"]);
  say(
    "no wallet, no network and a closed prompt each had a way on, and the passkey has the company's name",
  );

  const field = (label: string) => page.getByLabel(label, { exact: true });
  const wrong = () => page.locator("main form [aria-invalid=true]").count();
  await page.getByRole("heading", { name: "What are you sending?" }).waitFor();
  await on(p, "Next: the route").click();
  await page.waitForFunction(
    () => document.querySelectorAll("main form [aria-invalid=true]").length > 1,
  );
  const before = await wrong();
  await field("Order number").fill("9");
  assert.equal(await wrong(), before - 1);
  await goods(p);
  await field("Order number").fill("9");
  assert.equal(await wrong(), 0);
  await route(p);
  await page.context().clearCookies();
  await on(p, "Next: the companies").click();
  const again = page.locator("main").getByRole("button", { name: "Sign in", exact: true });
  await again.waitFor();
  await shot(p, "09-signed-out-while-writing");
  await again.click();
  await press(p, /^Continue with a passkey/);
  await dialog(p).waitFor({ state: "hidden", timeout: 60_000 });
  assert.equal(await p.wallet(), company);
  assert.equal(await field("Stop 1, town or place").inputValue(), "Westport");
  await page.waitForTimeout(1500);
  await on(p, "Next: the companies").click();
  await page.waitForURL(/\/shipments\/[^/]+\/plan$/);
  say("a sign-in that ran out while an order was written cost no word of it");
}

/** The passkey sign-in of the earlier demos, which has a dialog and a session of its own. */
async function earlier(p: Person, origin: string) {
  const { page } = p;
  await page.goto(`${origin}/app`);
  const account = page.getByRole("button", { name: /^Account/ }).first();
  await account.click();
  const address = dialog(p)
    .getByText(/^C[A-Z2-7]{55}$/)
    .first();
  await inTurn(async () => {
    await dialog(p).getByRole("button", { name: "Create a passkey" }).click();
    await address.waitFor({ timeout: 90_000 });
  });
  const made = await address.innerText();
  await dialog(p)
    .getByRole("button", { name: /Sign out|Disconnect/ })
    .first()
    .click();
  await dialog(p).waitFor({ state: "hidden" });
  await account.click();
  await dialog(p).getByRole("button", { name: "Sign in with a passkey" }).click();
  await address.waitFor({ timeout: 60_000 });
  assert.equal(await address.innerText(), made);
  say(`the earlier demos made an account, signed out and in again: ${made}`);

  // A second passkey can take the first one off. What that does not undo is said before the approval.
  const choose = async (name: string | RegExp, accepts: string) => {
    await dialog(p).getByRole("button", { name }).click();
    await dialog(p).getByLabel(accepts).check();
  };
  // The new device makes its passkey and tries it, the old one approves, and then only the new one is asked.
  await p.other([true, true, false, true, true, true]);
  await choose("Add backup passkey", "I understand the new key has full owner access.");
  assert(!(await dialog(p).innerText()).includes(PASSKEY_REMOVED));
  await inTurn(async () => {
    await dialog(p).getByRole("button", { name: "Enroll and test passkey" }).click();
    await dialog(p).getByText("Backup verified. You are now using it.").waitFor({ timeout: 90_000 });
  });
  for (const [change, accepts] of [
    ["Replace", "I understand the new key has full owner access."],
    ["Revoke", "I have another verified passkey for this account."],
  ] as const) {
    await choose(new RegExp(`^${change} .+ passkey 0$`), accepts);
    assert.deepEqual(await unsaid(page, [PASSKEY_REMOVED]), []);
    await shot(p, `08-${change.toLowerCase()}-a-passkey`);
    if (change === "Replace") await dialog(p).getByRole("button", { name: "Cancel" }).click();
  }
  // The device that is left approves it, and signs in again.
  const asked = p.prompts();
  await dialog(p).getByRole("button", { name: "Revoke this passkey" }).click();
  await dialog(p).getByText("Passkey revoked.").waitFor({ timeout: 90_000 });
  assert.equal(await dialog(p).locator(".owner-row").count(), 1);
  say(`a passkey was removed with ${p.prompts() - asked} prompts, after its page said what stays`);
}

const XLM = 10_000_000n;
/** What an account that starts with G paid in fees so far. A company with a passkey pays none itself. */
async function fees(address: string) {
  if (!address.startsWith("G")) return 0n;
  const list = `https://horizon-testnet.stellar.org/accounts/${address}/transactions?limit=200&include_failed=true`;
  const { _embedded } = (await (await fetch(list)).json()) as {
    _embedded: { records: { fee_account: string; fee_charged: string }[] };
  };
  return _embedded.records
    .filter((tx) => tx.fee_account === address)
    .reduce((sum, tx) => sum + BigInt(tx.fee_charged), 0n);
}
/** A company's XLM on Stellar, with the network fees that it paid put back, so that only the trip's money is left. */
const money = async (address: string) => ((await balanceOf(address)) ?? 0n) + (await fees(address));
/** Waits until Stellar shows a company's balance move by exactly this. */
async function moves(address: string, before: bigint, by: bigint) {
  for (let left = 60; (await money(address)) - before !== by * XLM; left--) {
    assert(left, `The balance moved by ${(await money(address)) - before} stroops and not by ${by} XLM`);
    await Bun.sleep(1000);
  }
}

const LOGGER_RUNS = "The simulated logger runs until the stop signs, also when this page is closed.";
const on = ({ page }: Person, name: string | RegExp) => page.getByRole("button", { name }).first();
/** Fills in the first step of an order: what is sent, and to whom. */
async function goods({ page }: Person) {
  const field = (label: string) => page.getByLabel(label, { exact: true });
  await field("Order number").fill(word("the order number", "HC-7713"));
  await field("What").fill(word("the goods", "Vaccine vials"));
  await field("How many").fill("12");
  await field("Unit").fill(word("the unit", "ampoules"));
  await field("Deliver to").fill(word("the receiver", "Harbour clinic"));
  await field("Town or place").fill(word("its town", "Eastport"));
  await page.getByRole("button", { name: "Add a note" }).click();
  await page.getByLabel(/^Note\./).fill(word("the note", "Keep the lid closed"));
  await field("Needed by, in UTC").fill(
    new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 16),
  );
}
/** Goes to the second step, and fills in the way there. */
async function route(p: Person, trips = 1) {
  const field = (label: string) => p.page.getByLabel(label, { exact: true });
  await on(p, "Next: the route").click();
  await field("Stop 1, company").fill(word("the first stop", "Alder Vale"));
  await field("Stop 1, town or place").fill(word("where it starts", "Westport"));
  for (let n = 2; n <= trips; n++) {
    await on(p, "Add a stop before the last").click();
    await field(`Stop ${n}, company`).fill(word(`stop ${n}`, `Depot ${n}`));
    await field(`Stop ${n}, town or place`).fill(word("the towns between", "Midport"));
  }
}
/** Makes the shipper's company and writes its order, up to the plan. */
async function orders(a: Person, origin: string, trips = 1) {
  await a.page.goto(`${origin}/orders/new`);
  await opener(a).click();
  const shipper = await create(a, "Alder Vale");
  await goods(a);
  await route(a, trips);
  await on(a, "Next: the companies").click();
  await a.page.waitForURL(/\/shipments\/[^/]+\/plan$/);
  say("an order written by the person's own company");
  return { plan: a.page.url(), shipper };
}
/** The places on the plan: a stop, its trip, and so on to the last stop, counted from 0. */
const places = (a: Person) =>
  a.page.getByRole("list", { name: "Stops and trips, in order" }).locator(":scope > li");
/** Makes the invitation link of a place on the plan. A stop already has its name, and a carrier gets this one. */
async function invites(a: Person, n: number, carrier = "Night Boats") {
  const place = places(a).nth(n);
  if (n % 2) await place.getByLabel("Carrier's name", { exact: true }).fill(word(carrier, carrier));
  await place.getByRole("button", { name: /^Make link/ }).click();
  const link = await copied(place.getByRole("button", { name: "Copy link" }));
  assert.match(link, /\/invite#[\w.-]+$/, "An invitation carries its token and nothing else");
  word(`an invitation ${link.slice(-6)}`, link.replace(/^.*#/, ""));
  return link;
}
/** Gives trips of the plan their own times, in minutes from the lock. */
async function times(a: Person, trips: [trip: number, minutes: Record<string, number>][]) {
  await on(a, "Change the stops, the prices or the deadlines").click();
  for (const [n, minutes] of trips) {
    const ride = a.page.locator(`#trip-${n}`);
    const change = ride.getByRole("button", { name: "Change the price or the deadlines" });
    await change.click();
    for (const [label, many] of Object.entries(minutes)) {
      await ride.getByLabel(label, { exact: true }).fill(String(many));
      await ride.getByLabel(`${label}, minutes, hours or days`).selectOption("minutes");
    }
    await ride.getByRole("button", { name: `Save trip ${n}` }).click();
    await change.waitFor();
  }
}
/** The shipper says of every stop that it is them. */
async function takes(a: Person, trips = 1) {
  const ours = places(a).getByRole("button", { name: /^This is us/ });
  await ours.first().waitFor();
  await shot(a, "40-this-is-us");
  for (let left = trips; left >= 0; left--) {
    await ours.first().click();
    for (let n = 0; (await ours.count()) !== left; n++) {
      assert(n < 100, "The stop was not taken");
      await a.page.waitForTimeout(100);
    }
  }
}

/** One press accepts an invitation, and never one that was meant for something else. It goes with the person. */
async function invited(a: Person, b: Person, origin: string) {
  const { plan } = await orders(a, origin);
  await takes(a);
  const link = await invites(a, 1);
  say("the shipper took both stops itself");
  const { page } = b;
  const accept = on(b, "Accept as Night Boats");
  const accepted = page.getByRole("link", { name: "Go to Carrying" });
  const none = page.getByText("No invitation is open here.");
  const headline = () => page.waitForFunction(() => document.activeElement?.matches("main h1"));
  await page.goto(link);
  await on(b, "Sign in to accept").waitFor();
  assert(!page.url().includes("#"), "The invitation stayed in the address");
  await on(b, "Sign in to accept").click();
  await inTurn(() => make(b));
  await dialog(b).getByLabel("Company name").fill("Night Boats");
  // Enter saves the name and is held down.
  for (let n = 0; n < 40; n++) {
    await page.keyboard.down("Enter");
    await page.waitForTimeout(50);
  }
  await page.keyboard.up("Enter");
  await accept.waitFor();
  assert.equal(await accepted.count(), 0, "Enter held down accepted");
  await headline();
  await page.reload();
  await accept.waitFor();
  assert(await b.invitation(), "A reload lost the invitation");
  await signOut(b);
  await none.waitFor();
  assert.equal(await b.invitation(), null);
  await page.reload();
  await none.waitFor();
  await shot(b, "41-invitation-after-a-sign-out");
  say(
    "a name saved with Enter accepted nothing, a reload kept the invitation, and a sign-out took it away",
  );

  await page.goto(link);
  await on(b, "Sign in to accept").click();
  await press(b, /^Continue with a passkey/);
  // The second click of a double press lands where the dialog was.
  await accept.click({ timeout: 60_000 });
  await page.waitForTimeout(2500);
  assert.equal(await accepted.count(), 0, "A press right after the dialog accepted");
  assert.equal(await dialog(b).count(), 0);
  await accept.click();
  await accepted.waitFor();
  await headline();
  assert.equal(await b.invitation(), null);
  await shot(b, "42-accepted");
  await page.reload();
  await none.waitFor();
  await page.goto(link);
  await page.getByRole("heading", { name: "This invitation was accepted." }).waitFor();
  await a.page.goto(plan);
  await a.page
    .getByRole("button", { name: /^Lock 80 XLM/ })
    .first()
    .waitFor();
  say("one clear press accepted, and an invitation that is used says so");
}

/**
 * An order agreed through the pages, up to the lock. a ships and is every stop. b carries every trip, on another
 * device. Both make their company on the way.
 */
async function agree(
  a: Person,
  b: Person,
  origin: string,
  pictures: string,
  trips = 1,
  change?: () => Promise<void>,
) {
  const { plan, shipper } = await orders(a, origin, trips);
  await change?.();
  const all = Array.from({ length: 2 * trips + 1 }, (_, n) => n);
  const links: string[] = [];
  for (const n of all) links.push(await invites(a, n));
  // Both in one tab: only what stands after the # changes, and the second one is an invitation of its own.
  for (const n of all.filter((n) => n % 2 === 0)) {
    await a.page.goto(links[n] as string);
    await on(a, /^Accept as/).click();
    await a.page.getByRole("link", { name: "Go to Receiving" }).waitFor();
  }
  await a.page.getByRole("link", { name: "Go to Receiving" }).click();
  await a.page.waitForURL(/\/arrivals$/);
  await b.page.goto(links[1] as string);
  await on(b, "Sign in to accept").waitFor();
  await shot(b, `${pictures}-invitation-signed-out`);
  await on(b, "Sign in to accept").click();
  const carrier = await create(b, "Night Boats");
  const accepted = b.page.getByRole("link", { name: "Go to Carrying" });
  const accept = on(b, "Accept as Night Boats");
  await accept.waitFor();
  await b.page.locator("main").getByText(carrier).waitFor();
  // Signing in is no yes to the invitation.
  await b.page.waitForTimeout(2500);
  assert.equal(await accepted.count(), 0);
  await a.page.goto(plan);
  await a.page.getByText("Harbour clinic").first().waitFor();
  assert(!(await a.page.locator("main").innerText()).includes(carrier.slice(-4)), "Signing in accepted");
  await shot(b, `${pictures}-invitation-signed-in`);
  await accept.click();
  await accepted.waitFor();
  for (const n of all.filter((n) => n % 2 && n > 1)) {
    await b.page.goto(links[n] as string);
    await accept.click();
    await accepted.waitFor();
  }
  say(`${carrier} accepted ${trips === 1 ? "the trip" : `${trips} trips`} of ${shipper}`);

  await a.page.goto(plan);
  return { plan, shipper, carrier, invitation: links[1] as string };
}

/**
 * The key of a trip's logger is in the carrier's own locked page from the lock on. Nobody hands a link over, the plan and
 * the trip offer none, and the carrier's screen misses no key.
 */
async function hands(a: Person, at: string, n: number, carrier: Person, name: string) {
  await carrier.page.goto(at.replace(/(plan|trips\/\d+)$/, `trips/${n}`));
  await on(carrier, "Sign my half").waitFor();
  assert.equal(
    await carrier.page.getByText("This browser has no key for this trip's logger.").count(),
    0,
  );
  await a.page.goto(at);
  await a.page.locator(at.endsWith("/plan") ? `#trip-${n}` : "main").waitFor();
  await a.page.getByText(name).first().waitFor();
  assert.equal(await a.page.getByRole("button", { name: /^Copy the logger link/ }).count(), 0);
}

/** The window that asks once for a backup, before the first lock of a company with a passkey. Its answer here is no. */
async function noBackup(p: Person) {
  if (p.key) return;
  const words = [
    "If you lose this passkey, nobody can open the company again, not even Steed.",
    "Whatever comes back of it goes to this company, where nobody could reach it.",
    "Your devices ask five times. It moves no money.",
  ];
  await dialog(p).getByText("Add a backup first?").waitFor();
  assert.deepEqual(await unsaid(p.page, words), []);
  await shot(p, "40-backup-first");
  await press(p, "Lock without a backup");
}
/** The window that shows one trip before the device asks for it. A passkey shows no amount, so the window does. */
async function approve(p: Person, amount: string, to = "Night Boats") {
  const yes = dialog(p).getByRole("button", { name: `Approve ${amount}` });
  await yes.waitFor();
  const words = p.key
    ? `Check it here before you sign: ${amount} for ${to}`
    : `Your device does not show the amount. It is here: ${amount} for ${to}`;
  assert.deepEqual(await unsaid(p.page, [words]), []);
  await yes.click();
}
/** A passkey's prompt shows no amount, so the page says it over the button, in both themes. A key in a wallet has none. */
async function tells(who: Person, amount: string) {
  if (who.key) return;
  const words = `Your device does not show the amount. It is here: ${amount} for Night Boats.`;
  assert.deepEqual(await unsaid(who.page, [words]), []);
}

/** Says how the box is, and how many are in it. Until then the page of a real stop has nothing to sign. */
async function counts(who: Person, how: "Intact" | "Opened", many: string) {
  await who.page.getByText("First say how the box is.").first().waitFor();
  assert.equal(await on(who, /^Sign for /).getAttribute("aria-disabled"), "true");
  await who.page.getByText(how, { exact: true }).click();
  await who.page.getByLabel("How many did you count?").fill(many);
}

/**
 * The carrier's browser loses everything it kept, after the lock. The passkey still opens the company. The order's page
 * is closed to it, until the company opens the link of its invitation again.
 */
async function clears(b: Person, screen: string, invitation: string) {
  const { page } = b;
  const { head, member } = CLOSED;
  const main = page.locator("main");
  await page.goto(screen);
  await on(b, "Sign my half").waitFor();
  await secrets(page);
  // The menu says what a sign-out leaves here, and what has to be copied first.
  await chip(b).click();
  await page.getByRole("button", { name: "Sign out" }).first().click();
  await dialog(b).getByText(STAYS).waitFor();
  // The window slides in.
  await page.waitForTimeout(500);
  assert.deepEqual(await unsaid(page, [STAYS, KEEP_LINK_FIRST]), []);
  await shot(b, "15-what-a-sign-out-leaves");
  await dialog(b).getByRole("button", { name: "Sign out" }).click();
  await dialog(b).waitFor({ state: "hidden" });
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.context().clearCookies();
  await page.goto(screen);
  await opener(b).click();
  await press(b, /^Continue with a passkey/);
  await dialog(b).getByLabel("Company name").waitFor({ timeout: 60_000 });
  await dialog(b).getByLabel("Company name").fill("Night Boats");
  await press(b, "Save the name");
  await dialog(b).waitFor({ state: "hidden" });
  await main.getByText(head).waitFor();
  await main.getByText(member).waitFor();
  assert.equal(await on(b, "Sign my half").count(), 0);
  await shot(b, "16-the-order-is-closed-here");
  await page.goto(invitation);
  await main.getByText(ACCEPTED[0]).waitFor();
  await shot(b, "17-accepted-before");
  await on(b, "Open it as Night Boats").click();
  await page.waitForURL(/\/shipments\/[^/]+\?seat=/);
  await main.getByText("Order HC-7713. Your trip has not started.").waitFor();
  say("a carrier whose browser forgot everything is back in its order with its passkey and its link");
}

/** The whole trip, and then a stranger who reads the shipment's link. cleared: the carrier's browser forgets it all. */
async function trip(a: Person, b: Person, stranger: Person, origin: string, cleared = false) {
  const pictures = a.key ? "20-wallet" : cleared ? "15-cleared" : "10-passkey";
  const { plan, shipper, carrier, invitation } = await agree(a, b, origin, pictures);
  const start = await money(shipper);
  let before = start;
  let asked = a.prompts();
  // While the prompt is open the page says what is asked, and nothing of the ledger.
  const answers = a.leavesPromptsOpen();
  await on(a, /^Lock 80 XLM/).click();
  await noBackup(a);
  await approve(a, "80 XLM");
  const asks = `Your ${a.key ? "wallet" : "device"} asks now: lock 80 XLM for Night Boats.`;
  await dialog(a).getByText(asks).waitFor();
  assert(!/next Stellar ledger/.test(await a.page.locator("main").innerText()));
  await shot(a, `${pictures}-the-prompt-is-open`);
  answers();
  await moves(shipper, before, -80n);
  assert.equal(a.prompts() - asked, 1);
  say("80 XLM locked with one prompt");
  await shot(a, `${pictures}-locked`);

  const screen = plan.replace(/plan$/, "trips/1");
  if (cleared) await clears(b, screen, invitation);
  await hands(a, screen, 1, b, "Night Boats");
  await on(b, "Sign my half").waitFor();
  await on(a, "Sign my half").waitFor();
  await tells(a, "10 XLM");
  const stop = "Nobody can stop this trip after the pickup. If the box is not signed for by";
  assert.deepEqual(await unsaid(a.page, [stop]), []);
  await shot(a, `${pictures}-half`);
  await on(a, "Sign my half").click();
  const link = await a.page.getByLabel("The link with your half of the pickup").inputValue();
  before = await money(carrier);
  asked = b.prompts();
  await b.page.goto(link);
  await on(b, "Finish the pickup").waitFor();
  await tells(b, "10 XLM");
  await shot(b, `${pictures}-finish`);
  // Somebody who taps on at the same place, on a phone, while the page changes under the finger.
  const was = b.page.viewportSize();
  await b.page.setViewportSize({ width: 390, height: 844 });
  await on(b, "Finish the pickup").scrollIntoViewIfNeeded();
  const spot = await on(b, "Finish the pickup").boundingBox();
  assert(spot);
  let tapping = true;
  const taps = (async () => {
    for (; tapping; await b.page.waitForTimeout(250))
      await b.page.mouse.click(spot.x + spot.width / 2, spot.y + spot.height / 2);
  })();
  await moves(carrier, before, 10n);
  await b.page.waitForTimeout(6000);
  tapping = false;
  await taps;
  assert.equal(b.page.url(), link.split("#")[0]);
  const { made, opened } = await b.readings();
  assert(made > 0 && opened === 0, "Taps for the pickup opened the box");
  if (was) await b.page.setViewportSize(was);
  assert.equal(b.prompts() - asked, 1);
  say("the pickup is signed on two devices, and the carrier has 10 XLM");
  await shot(b, `${pictures}-picked-up`);

  await b.page.waitForTimeout(16_000);
  // The server's copy of the trip has not changed since the pickup. The seconds have, and they are gone at 15.
  assert.equal(
    await b.page.getByText(/ of 15 s/).count(),
    0,
    "The seconds until the delivery stand still",
  );
  await a.page.goto(plan.replace(/\/plan$/, ""));
  await a.page.getByText("Next: Alder Vale signs for the box").first().waitFor();
  await a.page.goto(`${screen}/sign`);
  await a.page.getByText("You are Alder Vale, the receiver.").waitFor();
  asked = a.prompts();
  await counts(a, "Intact", "12");
  await tells(a, "50 XLM");
  await shot(a, `${pictures}-sign`);
  await on(a, /^Sign for /).click();
  await moves(carrier, before, 60n);
  // The count is a second signature. A page that closes before it is asked for has none.
  await on(a, "Go to Receiving").waitFor();
  assert.equal(a.prompts() - asked, 2);
  say("the box is signed for with a count, and the carrier has 60 XLM");
  // The box is the carrier's. The shipper's browser holds the logger's key and still makes up no reading of it.
  await a.page.goto(screen);
  await a.page
    .getByText(/Night Boats/)
    .first()
    .waitFor();
  await a.page.waitForTimeout(4000);
  assert.equal(await a.page.getByRole("button", { name: /File the proof|Open the box/ }).count(), 0);
  assert.equal((await a.readings()).made, 0, "The shipper's browser made up readings");
  await shot(a, `${pictures}-the-shipper-waits-for-the-proof`);
  await b.page.goto(screen);
  // A real carrier is asked for its proof. The demo's lies are no part of its trip.
  await on(b, "File the proof").waitFor();
  assert.equal(await b.page.getByRole("region", { name: "The cheat" }).count(), 0);
  await on(b, "File the proof").click();
  await moves(carrier, before, 80n);
  await b.page.getByRole("button", { name: "Open the shipment page" }).first().waitFor();
  say("the proof is on Stellar, and the carrier has 80 XLM");
  await shot(b, `${pictures}-proven`);
  // The shipper paid for the trip and got nothing back.
  assert.equal((await money(shipper)) - start, -80n * XLM);
  await a.page.goto(plan.replace(/\/plan$/, ""));
  const share = await a.page.getByLabel("Full link").inputValue();
  shares.set(share, ["Proven sealed and cold"]);
  // The person's order is over. The next step is the next order, and the link is for the customer.
  await a.page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await on(a, SHARE.full.press).click();
  // With a link for the customer, the full one is only under Share, and its own button says that it copied.
  await a.page
    .getByText(ON.result ? "Copied" : "The link is copied.", { exact: true })
    .first()
    .waitFor();
  assert.equal(await a.page.evaluate(() => navigator.clipboard.readText()), share);
  const result = ON.result ? await customer(a, b, stranger, pictures) : null;
  if (result) results.set(result, "proven");
  assert(!/different box/.test(await a.page.locator("main").innerText()));
  await shot(a, `${pictures}-the-order-is-over`);
  await on(a, "Write the next order").click();
  await a.page.waitForURL(/\/orders\/new$/);
  // The page for anyone still knows who reads it.
  await a.page.goto(share);
  await chip(a).getByText("Alder Vale").waitFor();
  await stranger.page.goto(share);
  if (!a.key) {
    const owns = "A passkey signed this. It owns the company's account today.";
    await stranger.page.getByText(owns).waitFor();
    await stranger.page
      .getByText(/with a passkey/)
      .first()
      .waitFor();
    say("a stranger's page checked the receiver's count against its account on Stellar");
  } else await stranger.page.getByText("Proven sealed and cold.").first().waitFor();
  assert.equal(await stranger.wallet(), undefined);
  assert(!/played every company/.test(await stranger.page.locator("main").innerText()));
  await shot(stranger, `${pictures}-shared-page`);
  for (const one of [a, b]) say(`sent by one device: ${(await one.hashes()).join(" ")}`);
}

/**
 * The link for the customer: made with one press, copied with the browser's own clipboard, and opened by somebody who has
 * nothing else, over the real server.
 */
async function customer(a: Person, b: Person, reader: Person, pictures: string): Promise<string> {
  const written: string[] = [];
  a.page.on("request", (request) => {
    if (request.method() === "POST" && /\/private\/orders\/p[0-9a-f]{32}\/result$/.test(request.url()))
      written.push(request.postDataJSON().digest);
  });
  await on(a, SHARE.result.way).click();
  const field = a.page.getByLabel(SHARE.result.label, { exact: true });
  await field.waitFor();
  const link = await field.inputValue();
  await a.page.getByText("The link is copied.").first().waitFor();
  assert.equal(await a.page.evaluate(() => navigator.clipboard.readText()), link);
  word("the result link", link.split("#r1.")[1] ?? "");
  // Steed may have lost the page behind it, so every press writes it anew, in both places. The link stays the same.
  await on(a, SHARE.result.way).click();
  await a.page.getByRole("button", { name: SHARE.result.press, exact: true }).click();
  for (let left = 50; written.length < 3; left--) {
    assert(left, `Three presses wrote the result ${written.length} times`);
    await a.page.waitForTimeout(100);
  }
  assert.equal(new Set(written).size, 1);
  assert.equal(await field.inputValue(), link);
  // While Steed is silent the page says so, and the press after that shows the result.
  await reader.page.route(RESULT_ASKED, (route) => route.abort());
  await reader.page.goto(link);
  await reader.page.getByText(RESULT.silent[0], { exact: true }).waitFor();
  assert.deepEqual(await unsaid(reader.page, RESULT.silent), []);
  await shot(reader, `${pictures}-result-steed-is-silent`);
  await reader.page.unroute(RESULT_ASKED);
  await on(reader, "Try again").click();
  await reader.page.getByRole("heading", { level: 1, name: RESULT.head.proven, exact: true }).waitFor();
  // The button went with the answer. The focus is on the result then, and not lost.
  await reader.page.waitForFunction(
    (words) => document.activeElement?.textContent === words,
    RESULT.head.proven,
    { timeout: 3000 },
  );
  await reader.page.goto(new URL("/", link).href);
  const never = new Map<string, string>([
    ["HC-7713", "the order number"],
    ["Keep the lid closed", "the note"],
    ["Night Boats", "the carrier"],
    ["Westport", "where it starts"],
    ...(await Promise.all([a, b].map((one) => one.wallet()))).flatMap((one) =>
      one ? [[one, "a company's address"] as const] : [],
    ),
  ]);
  assert.equal(never.size, 6);
  const answered = await openResult(reader.page, link, "proven", never);
  assert(answered >= 3, "Steed was not asked");
  await shot(reader, `${pictures}-result`);
  say(`the result link opened, and Steed's ${answered} answers had a locked box and one word`);
  return link;
}

/** The faucet is silent when the small account that pays the fees needs it. Then the money is locked and taken back. */
async function back(a: Person, b: Person, origin: string) {
  const { plan, shipper } = await agree(a, b, origin, "30-back");
  const start = await money(shipper);
  const faucet = "https://friendbot.stellar.org/**";
  await a.page.route(faucet, (route) => route.abort());
  await on(a, /^Lock 80 XLM/).click();
  await noBackup(a);
  await approve(a, "80 XLM");
  await a.page.getByText(/The small account that pays network fees is empty/).waitFor();
  assert.deepEqual([await money(shipper), a.prompts()], [start, 3]);
  say("with no faucet the lock says why, and nothing was signed or sent");
  await a.page.unroute(faucet);
  await on(a, /^Lock 80 XLM/).click();
  // The backup is asked for once, so the trip itself is next.
  await approve(a, "80 XLM");
  await moves(shipper, start, -80n);
  await hands(a, plan, 1, b, "Night Boats");
  await on(a, "Take back 80 XLM").click();
  const words = "Your device does not show the amount. It is here: 80 XLM, back to you.";
  await dialog(a).getByText(words).waitFor();
  assert.deepEqual(await unsaid(a.page, [words]), []);
  await shot(a, "30-take-back");
  assert.equal(a.prompts(), 4);
  await press(a, "Take back 80 XLM");
  await moves(shipper, start, 0n);
  assert.equal(a.prompts(), 5);
  say(`80 XLM locked and taken back, with one prompt each: ${(await a.hashes()).join(" ")}`);
}

/**
 * Three trips and one prompt for each. A page that goes away, a window that is closed and a device that says no each
 * leave what was not approved unlocked, and only that is asked for again.
 */
async function three(a: Person, b: Person, origin: string) {
  const { plan, shipper } = await agree(a, b, origin, "50-three", 3);
  const start = await money(shipper);
  const asked = a.prompts();
  const says = (words: string | RegExp) => a.page.locator("main").getByText(words).first().waitFor();
  await on(a, /^Lock 240 XLM/).click();
  await noBackup(a);
  await dialog(a).getByRole("button", { name: "Approve 80 XLM" }).waitFor();
  await a.page.goto(`${origin}/board`);
  await a.page.waitForTimeout(3000);
  assert.deepEqual([await money(shipper), a.prompts()], [start, asked]);
  say("a page that went away during the approval signed nothing");

  await a.page.goto(plan);
  await on(a, /^Lock 240 XLM/).click();
  await dialog(a).getByText("Trip 1 of 3.").waitFor();
  await shot(a, "51-approve-1");
  await approve(a, "80 XLM");
  await dialog(a).getByText("Trip 2 of 3.").waitFor({ timeout: 60_000 });
  await shot(a, "52-approve-2");
  await press(a, "Close");
  await says("80 XLM is locked in 1 waybill. You closed the approval. Trips 2 and 3 were not locked.");
  await moves(shipper, start, -80n);
  assert.equal(a.prompts() - asked, 1);
  await shot(a, "53-one-of-three");
  say("the second window closed: trip 1 is locked, trips 2 and 3 are not, and the page says so");

  await a.verified(false);
  await on(a, "Lock trips 2 and 3, 160 XLM").click();
  await dialog(a).getByText("Trip 2 of 3.").waitFor();
  await approve(a, "80 XLM");
  // The browser gives a device that says nothing its time.
  const closed = a.page
    .getByRole("alert")
    .getByText("The signing prompt was closed. Nothing was signed.");
  await closed.waitFor({ timeout: 90_000 });
  await shot(a, "54-the-device-said-no");
  await a.verified(true);
  await moves(shipper, start, -80n);
  say("a device that did not check its person locked nothing");

  const before = a.prompts();
  await on(a, "Lock trips 2 and 3, 160 XLM").click();
  for (const n of [2, 3]) {
    await dialog(a).getByText(`Trip ${n} of 3.`).waitFor({ timeout: 60_000 });
    await approve(a, "80 XLM");
  }
  await moves(shipper, start, -240n);
  assert.equal(a.prompts() - before, 2);
  await shot(a, "55-three-locked");
  say(`three trips, three prompts: ${(await a.hashes()).join(" ")}`);
}

/** The first lock asks for a backup, and here the answer is yes. Then the first device is gone, and the backup is enough. */
async function backup(a: Person, b: Person, c: Person, origin: string) {
  // A pickup that is late after four minutes, so that the money can be taken back while this runs.
  const { plan, shipper } = await agree(a, b, origin, "60-backup", 1, () =>
    times(a, [[1, { "Pick up within": 4 }]]),
  );
  const start = await money(shipper);
  await on(a, /^Lock 80 XLM/).click();
  await dialog(a).getByText("Add a backup first?").waitFor();
  await press(a, "Add a passkey on another device");
  await dialog(a).getByText("You are asked five times.").waitFor();
  await shot(a, "61-add-a-backup");
  const asked = a.prompts();
  const other = await a.other();
  await press(a, "Add a passkey on another device");
  await dialog(a).getByText("Your backup works.").waitFor({ timeout: 120_000 });
  assert.equal(a.prompts() - asked, 5);
  assert.equal(await money(shipper), start);
  await shot(a, "62-the-backup-works");
  say("a backup on another device: five prompts, and no money moved");
  await press(a, "Continue");
  await dialog(a).waitFor({ state: "hidden" });

  await on(a, /^Lock 80 XLM/).click();
  await approve(a, "80 XLM");
  await moves(shipper, start, -80n);
  assert.equal(a.prompts() - asked, 6);
  say("then the lock asks for the trip and not for a backup again");

  await c.takes(await other());
  await c.page.goto(plan);
  await opener(c).click();
  await press(c, /^Continue with a passkey/);
  // Steed keeps no name of a company, so a new device asks for it.
  await dialog(c).getByLabel("Company name").waitFor({ timeout: 60_000 });
  await press(c, "Skip");
  await dialog(c).getByText("Another passkey can open this company too.").waitFor({ timeout: 60_000 });
  await shot(c, "63-the-other-passkey");
  await press(c, "Yes, I added it");
  await dialog(c).waitFor({ state: "hidden" });
  assert.equal(await c.wallet(), shipper);
  // Its words cannot be opened here. Its money can still be asked for, once the pickup is late.
  await c.page.goto(plan.replace(/\/plan$/, ""));
  await c.page.getByText("Trip 1.").first().waitFor();
  const before = c.prompts();
  await shot(c, "64-a-closed-order");
  await on(c, "Take back 80 XLM").click({ timeout: 300_000 });
  await moves(shipper, start, 0n);
  // The contract gives late money back to the shipper, whoever asks. So the device is asked for nothing.
  assert.equal(c.prompts() - before, 0);
  say(`the backup alone signed in and took 80 XLM back: ${(await c.hashes()).join(" ")}`);
}

/** Reaches a control with the Tab key alone, sees that the focus is there, and presses Enter. */
async function enter({ page }: Person, target: Locator, key = "Enter") {
  await target.waitFor();
  for (let left = 120; !(await target.evaluate((one) => one === document.activeElement)); left--) {
    assert(left, `The Tab key does not reach ${target}`);
    await page.keyboard.press("Tab");
    assert.equal(await covered(page), null, "The focus is hidden under another part");
  }
  assert(await target.evaluate((one) => one.matches(":focus-visible")), "The focus cannot be seen");
  await page.keyboard.press(key);
}

/**
 * One order of three trips by six companies, each with a passkey in a browser profile of its own. Night Boats opens the
 * box of trip 1 and proves it. Pier Nine's box is refused by the depot, and its second try has no proof. Nobody signs
 * for trip 3 in time, and Kestrel takes the box over. Every deadline is a real one, so it takes a quarter of an hour.
 */
async function company(someone: Maker, origin: string) {
  const [phone, dark] = [{ width: 390, height: 844 }, "dark"] as const;
  const a = await someone();
  const { plan, shipper } = await orders(a, origin, 3);
  const base = plan.replace(/\/plan$/, "");
  const screen = (n: number) => `${base}/trips/${n}`;
  const ride = (n: number) => a.page.locator(`#trip-${n}`);

  await times(a, [
    [1, { "Pick up within": 4, "Deliver within": 5, "Time to prove": 1 }],
    [2, { "Pick up within": 5, "Deliver within": 6, "Time to prove": 1 }],
    [3, { "Pick up within": 11, "Deliver within": 12, "Time to prove": 1 }],
  ]);
  await places(a)
    .first()
    .getByRole("button", { name: /^This is us/ })
    .click();

  const seats = [
    ["Night Boats", [1, 5], { viewport: phone, colorScheme: dark }],
    ["Pier Nine", [2], { colorScheme: dark }],
    ["Kestrel Freight", [3], { viewport: phone }],
    ["Bayline Depot", [4], { viewport: phone, colorScheme: dark }],
    ["Harbour Clinic", [6], {}],
  ] as const;
  const links = new Map<number, string>();
  for (const [name, theirs] of seats) for (const n of theirs) links.set(n, await invites(a, n, name));
  await shot(a, "70-every-company-has-a-link");
  const people = new Map<string, Person>();
  const addresses = new Map<string, string>();
  for (const [name, places, look] of seats) {
    const p = await someone(undefined, look);
    people.set(name, p);
    const accepted = p.page.getByRole("link", { name: /^Go to (Carrying|Receiving)$/ });
    for (const [at, n] of places.entries()) {
      await p.page.goto(links.get(n) as string);
      const accept = on(p, `Accept as ${name}`);
      if (name === "Harbour Clinic") {
        // The clinic never touches a mouse.
        await enter(p, on(p, "Sign in to accept"));
        await enter(p, dialog(p).getByRole("button", { name: /^Create a passkey/ }));
        await enter(p, dialog(p).getByLabel("Company name"), "End");
        await p.page.keyboard.type(name);
        await p.page.keyboard.press("Enter");
        await dialog(p).waitFor({ state: "hidden" });
        await accept.waitFor();
        await p.page.waitForTimeout(1500);
        await enter(p, accept);
      } else {
        if (!at) {
          await on(p, "Sign in to accept").click();
          await create(p, name);
        }
        await accept.waitFor();
        await p.page.waitForTimeout(1500);
        await accept.click();
      }
      await accepted.waitFor();
    }
    addresses.set(name, (await p.wallet()) as string);
    say(`${name} accepted in a browser of its own: ${addresses.get(name)}`);
  }
  const who = (name: string) => people.get(name) as Person;
  const start = new Map<string, bigint>();
  for (const address of [shipper, ...addresses.values()]) start.set(address, await money(address));
  const has = (name: string, by: bigint) => {
    const address = name === "Alder Vale" ? shipper : (addresses.get(name) as string);
    return moves(address, start.get(address) as bigint, by);
  };

  const lock = async (button: string, trips: [amount: string, to: string][]) => {
    await a.page.goto(plan);
    await on(a, button).click();
    if (button === "Lock 240 XLM") await noBackup(a);
    for (const [amount, to] of trips) {
      await dialog(a).getByText(`${amount} for ${to}`).first().waitFor({ timeout: 60_000 });
      await approve(a, amount, to);
    }
    await dialog(a).waitFor({ state: "hidden", timeout: 60_000 });
  };
  /** One company signs its half and sends the link, and the other finishes the pickup on its own device. */
  const pickup = async (n: number, giver: Person, carrier: Person) => {
    const name = carrier === boats ? "Night Boats" : "Kestrel Freight";
    await hands(a, plan, n, carrier, name);
    await giver.page.goto(screen(n));
    await on(giver, "Sign my half").click();
    const link = await giver.page.getByLabel("The link with your half of the pickup").inputValue();
    await carrier.page.goto(link);
    await on(carrier, "Finish the pickup").click();
    await carrier.page.locator("main").getByText(LOGGER_RUNS).waitFor();
  };
  /** Waits until the page itself says that the money can come back, and takes it. */
  const returns = async (n: number, amount: string) => {
    await a.page.goto(plan);
    await ride(n)
      .getByRole("button", { name: `Return ${amount}` })
      .click({ timeout: 900_000 });
  };

  await lock("Lock 240 XLM", [
    ["80 XLM", "Night Boats"],
    ["80 XLM", "Kestrel Freight"],
    ["80 XLM", "Night Boats"],
  ]);
  await has("Alder Vale", -240n);
  await shot(a, "71-three-trips-locked");
  say("240 XLM locked for two carriers");

  const [boats, pier, kestrel, depot, clinic] = seats.map(([name]) => who(name)) as [
    Person,
    Person,
    Person,
    Person,
    Person,
  ];
  await pickup(1, a, boats);
  await has("Night Boats", 10n);
  await on(boats, "or open the box").click();
  await boats.page.locator("main").getByText("Open the box?").waitFor();
  await shot(boats, "72-open-the-box");
  // The page takes a second press within 0.7 seconds for a double tap, and does not open the box for it.
  await boats.page.waitForTimeout(800);
  await on(boats, "or open it and lose 20 XLM").click();
  await boats.page.locator("main").getByText("Seal opened").first().waitFor();
  await on(boats, "Close the box").click();
  assert((await boats.readings()).opened > 0);
  await pier.page.goto(`${origin}/arrivals`);
  await pier.page.getByRole("link", { name: "Sign for the box" }).first().click({ timeout: 60_000 });
  await counts(pier, "Opened", "12");
  await pier.page.getByLabel("Note", { exact: true }).fill(word("the note of a count", "Tape was cut"));
  await shot(pier, "73-the-seal-is-broken");
  await on(pier, /^Sign for 12 .+, opened$/).click();
  await has("Night Boats", 60n);
  await on(boats, "File the proof").click({ timeout: 60_000 });
  await has("Alder Vale", -220n);
  await has("Night Boats", 60n);
  await boats.page.getByText("Proven opened or out of range").first().waitFor();
  await shot(boats, "74-proven-opened");
  say("trip 1: the box was opened, the carrier proved it, kept 60 XLM and lost the 20 XLM");

  await on(pier, "Go to Receiving").waitFor();
  await pickup(2, pier, kestrel);
  await has("Kestrel Freight", 10n);
  await kestrel.page.waitForTimeout(16_000);
  await depot.page.goto(`${screen(2)}/sign`);
  await depot.page.getByRole("link", { name: "Refuse the box" }).click();
  await depot.page.waitForURL(/\/report/);
  assert(await depot.page.getByLabel("Refused").isChecked());
  await depot.page
    .getByLabel("Note", { exact: true })
    .fill(word("the note of a refusal", "Corner was crushed"));
  await shot(depot, "75-the-depot-refuses");
  await on(depot, "Sign the report").click();
  await depot.page.getByText("You refused the box.").first().waitFor();
  await has("Kestrel Freight", 10n);
  say("trip 2: the depot refused the box with a signed report, and no money moved");
  await returns(2, "70 XLM");
  await has("Alder Vale", -150n);
  await ride(2).getByText("Who has the box now?").waitFor();
  await shot(a, "76-who-has-the-box");
  await ride(2).getByLabel("Time to prove", { exact: true }).fill("1");
  await ride(2).getByRole("button", { name: "Save trip 2" }).click();
  await on(a, "Lock trip 2 again, 80 XLM").waitFor();
  await lock("Lock trip 2 again, 80 XLM", [["80 XLM", "Kestrel Freight"]]);
  await has("Alder Vale", -230n);
  await pickup(2, a, kestrel);
  await has("Kestrel Freight", 20n);
  await kestrel.page.waitForTimeout(16_000);
  await depot.page.goto(`${screen(2)}/sign`);
  await counts(depot, "Intact", "12");
  await on(depot, /^Sign for /).click();
  await has("Kestrel Freight", 70n);
  await on(depot, "Go to Receiving").waitFor();
  say("trip 2: 70 XLM came back, the same carrier tried again, and the depot signed");

  await pickup(3, depot, boats);
  await has("Night Boats", 70n);
  await returns(2, "20 XLM");
  await has("Alder Vale", -210n);
  await has("Kestrel Freight", 70n);
  say("trip 2: no proof was filed in its minute, and the 20 XLM came back");

  await returns(3, "70 XLM");
  await has("Alder Vale", -140n);
  await ride(3).getByLabel("Another carrier takes it from Night Boats").check();
  await ride(3).getByLabel("Another company, by invitation").check();
  await ride(3).getByLabel("Company", { exact: true }).fill("Kestrel Freight");
  await shot(a, "77-another-carrier");
  await ride(3).getByRole("button", { name: "Save trip 3" }).click();
  const invitation = await copied(ride(3).getByRole("button", { name: "Copy link" }));
  assert.match(invitation, /\/invite#[\w.-]+$/);
  await kestrel.page.goto(invitation);
  await on(kestrel, "Accept as Kestrel Freight").click();
  await kestrel.page.getByRole("link", { name: "Go to Carrying" }).waitFor();
  await a.page.goto(plan);
  await on(a, "Lock trip 3 again, 80 XLM").waitFor();
  await lock("Lock trip 3 again, 80 XLM", [["80 XLM", "Kestrel Freight"]]);
  await has("Alder Vale", -220n);
  await pickup(3, boats, kestrel);
  await has("Kestrel Freight", 80n);
  await kestrel.page.waitForTimeout(16_000);
  await clinic.page.goto(`${screen(3)}/sign`);
  await enter(clinic, clinic.page.getByLabel("Intact"), "Space");
  await enter(clinic, clinic.page.getByLabel("How many did you count?"), "ControlOrMeta+a");
  await clinic.page.keyboard.type("12");
  await shot(clinic, "78-the-clinic-signs");
  await enter(clinic, on(clinic, /^Sign for /));
  await has("Kestrel Freight", 130n);
  await on(clinic, "Go to Receiving").waitFor();
  await on(kestrel, "File the proof").click({ timeout: 60_000 });
  await has("Kestrel Freight", 150n);
  say("trip 3: nobody signed in time, 70 XLM came back, and a new carrier proved it sealed and cold");

  // The shipper paid what the two carriers have, and the contract holds nothing of this order.
  await has("Alder Vale", -220n);
  await has("Night Boats", 70n);
  await has("Kestrel Freight", 150n);
  for (const name of ["Pier Nine", "Bayline Depot", "Harbour Clinic"]) await has(name, 0n);
  await a.page.goto(base);
  await shot(a, "79-the-order-is-over");
  const share = await a.page.getByLabel("Full link").inputValue();
  shares.set(share, ["Proven opened or out of range", "No proof filed", "Proven sealed and cold"]);
  const stranger = await someone(undefined, { viewport: phone });
  await stranger.page.goto(share);
  for (const words of [
    "Proven opened or out of range",
    "No proof filed",
    "Proven sealed and cold",
    "Refused",
    "Tape was cut",
    "Corner was crushed",
    // A stop signs its counts with its passkey, or with the address that it made for the order.
    ...(ON.stops
      ? ["Pier Nine", "Bayline Depot", "Harbour Clinic"].map((name) =>
          beforePickup.ok(short(addresses.get(name)), name),
        )
      : ["A passkey signed this. It owns the company's account today."]),
  ])
    await stranger.page.getByText(words).first().waitFor();
  // A stop has the name that the order gives it, although others handed the box over at the second tries.
  assert.deepEqual(await stranger.page.locator(".doc-stop b").allInnerTexts(), [
    "Alder Vale",
    "Depot 2",
    "Depot 3",
    "Harbour clinic",
  ]);
  assert.equal(await stranger.wallet(), undefined);
  await shot(stranger, "79-shared-page");
  for (const [name, p] of [["Alder Vale", a] as const, ...people])
    say(`${name} sent: ${(await p.hashes()).join(" ") || "nothing of its own"}`);
}

/** What a company is on Stellar when no order hides it: its address, its small fee account and its passkey. */
const traces = ({ page }: Person) =>
  page.evaluate(() => {
    const { wallet, feeKey, companies } = JSON.parse(localStorage.getItem("steed.ship.1") ?? "{}");
    return { ...wallet, feeKey, secret: wallet ? undefined : companies?.[0]?.secret } as {
      address?: string;
      passkey?: { credentialId: string; publicKey: string };
      feeKey?: string;
      secret?: string;
    };
  });
/** An address as a page writes it beside a name. */
const short = (address = "") => `${address.slice(0, 4)}…${address.slice(-4)}`;
/** The address that this browser's company signs with in an order. */
const signs = ({ page }: Person, ref: string) =>
  page.evaluate((ref) => {
    const { taken = {} } = JSON.parse(localStorage.getItem("steed.ship.private.1") ?? "{}");
    return taken[ref]?.at(-1)?.address as string | undefined;
  }, ref);

/**
 * One order of four trips by seven browser profiles, where the stops accept in each way there is. Pier Nine has a
 * passkey and stands at both ends, the second time in a browser that has forgotten everything. Corner Yard has no more
 * than a key of its browser. Both sign with an address made for the order. The device of Bayline Depot cannot make one
 * and Quay Stores has a wallet, so these two accept with their usual address, after the page has said so.
 *
 * At the end every transaction of the order is read back from Stellar and searched for what the two companies with a
 * made address are elsewhere.
 */
async function hidden(someone: Maker, origin: string) {
  const [phone, dark] = [{ width: 390, height: 844 }, "dark"] as const;
  const a = await someone();
  const { plan, shipper } = await orders(a, origin, 4);
  const base = plan.replace(/\/plan$/, "");
  const ref = base.split("/").at(-1) as string;
  const screen = (n: number) => `${base}/trips/${n}`;
  // The last trip's proof is never filed, and its minute is a real one.
  await times(a, [[4, { "Time to prove": 1 }]]);
  const links: string[] = [];
  for (let n = 0; n < 9; n++) links.push(await invites(a, n));
  const [boats, pier, corner, depot, quay, stranger] = [
    await plain(someone),
    await someone(undefined, { viewport: phone }),
    await someone(undefined, { viewport: phone, colorScheme: dark }),
    await someone(undefined, {}, false),
    await someone(Keypair.random(), { colorScheme: dark }),
    await someone(undefined, { viewport: phone }),
  ];

  const opens = (p: Person, stop: number) => p.page.goto(links[2 * stop] as string);
  /** Signed in at the invitation, with its words read. */
  const enters = async (p: Person, stop: number, name: string) => {
    await opens(p, stop);
    await on(p, "Sign in to accept").click();
    await create(p, name);
    await on(p, `Accept as ${name}`).waitFor();
    // The page takes no press right after the dialog.
    await p.page.waitForTimeout(1500);
  };
  const accepted = (p: Person) =>
    p.page.getByRole("link", { name: /^Go to your (work|arrivals)$/ }).waitFor();

  await enters(pier, 0, "Pier Nine");
  assert.deepEqual(await unsaid(pier.page, [madeWords("passkey"), oneKey("passkey")]), []);
  await on(pier, WITH_USUAL).waitFor();
  assert.deepEqual(await unsaid(pier.page, [USUAL_PUBLIC]), []);
  await shot(pier, "80-an-address-for-this-order");
  let asked = pier.prompts();
  await on(pier, "Accept as Pier Nine").click();
  await accepted(pier);
  assert.equal(pier.prompts() - asked, 1);
  await secrets(pier.page);
  const pierSigns = await signs(pier, ref);
  assert.match(pierSigns ?? "", /^G[A-Z2-7]{55}$/);
  say(`Pier Nine accepted the first stop with one prompt, as ${pierSigns}`);

  await opens(corner, 1);
  await on(corner, "Or accept with a key made in this browser").waitFor();
  assert.deepEqual(await unsaid(corner.page, [madeWords("browser"), oneKey("browser")]), []);
  await shot(corner, "81-with-a-key-of-this-browser");
  await on(corner, "Or accept with a key made in this browser").click();
  await accepted(corner);
  assert.equal(corner.prompts(), 0);
  const cornerSigns = await signs(corner, ref);
  assert.match(cornerSigns ?? "", /^G[A-Z2-7]{55}$/);
  say(`a company with a key of its browser accepted the second stop, as ${cornerSigns}`);

  await enters(depot, 2, "Bayline Depot");
  await on(depot, "Accept as Bayline Depot").click();
  await depot.page.getByText(acceptFault.unable[0]).waitFor();
  assert.deepEqual(await unsaid(depot.page, [...acceptFault.unable, USUAL_PUBLIC]), []);
  await shot(depot, "82-this-device-cannot");
  assert.equal(await signs(depot, ref), undefined);
  await on(depot, WITH_USUAL).click();
  await accepted(depot);
  assert.equal(await signs(depot, ref), await depot.wallet());
  say("a passkey without the answer that is needed: the page said so, and the usual address accepted");

  await enters(quay, 3, "Quay Stores");
  assert.deepEqual(await unsaid(quay.page, [whyUsual.wallet]), []);
  assert.equal(await on(quay, WITH_USUAL).count(), 0);
  await shot(quay, "83-a-wallet");
  await on(quay, "Accept as Quay Stores").click();
  await accepted(quay);
  assert.equal(await signs(quay, ref), await quay.wallet());
  say("a wallet: the page said why it is the usual address, before the press");

  // The same company at the last stop. Its browser has forgotten the order and the address, and its passkey has not.
  await pier.page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await pier.page.context().clearCookies();
  await opens(pier, 4);
  await on(pier, "Sign in to accept").click();
  await press(pier, /^Continue with a passkey/);
  await dialog(pier).getByLabel("Company name").waitFor({ timeout: 60_000 });
  await dialog(pier).getByLabel("Company name").fill("Pier Nine");
  await press(pier, "Save the name");
  await dialog(pier).waitFor({ state: "hidden" });
  await on(pier, "Accept as Pier Nine").waitFor();
  await pier.page.waitForTimeout(1500);
  assert.equal(await on(pier, WITH_USUAL).count(), 0, "One company has one address in an order");
  assert.deepEqual(await unsaid(pier.page, [madeWords("passkey", true)]), []);
  await shot(pier, "84-the-same-company-again");
  asked = pier.prompts();
  await on(pier, "Accept as Pier Nine").click();
  await accepted(pier);
  assert.equal(pier.prompts() - asked, 1);
  assert.equal(await signs(pier, ref), pierSigns);
  // Its first place opens again with its first link.
  await opens(pier, 0);
  await on(pier, "Open it as Pier Nine").click();
  await pier.page.waitForURL(/\/shipments\/[^/]+\?seat=/);
  say("the same company at the last stop, from a cleared browser: the same address, with one prompt");

  await boats.page.goto(links[1] as string);
  await on(boats, "Sign in to accept").click();
  await create(boats, "Night Boats");
  await on(boats, "Accept as Night Boats").waitFor();
  await boats.page.waitForTimeout(1500);
  for (const n of [1, 3, 5, 7]) {
    await boats.page.goto(links[n] as string);
    await on(boats, "Accept as Night Boats").click();
    await accepted(boats);
  }
  const carrier = (await boats.wallet()) as string;

  // The shipper reads whose each address is. Then every trip is locked, and Stellar has said who the companies are.
  await a.page.goto(plan);
  const start = [await money(shipper), await money(carrier)] as const;
  await a.page.locator("summary", { hasText: "Change a company or the route" }).click();
  for (const [stop, signer] of [
    [0, pierSigns],
    [1, cornerSigns],
    [4, pierSigns],
  ] as const)
    await places(a)
      .nth(2 * stop)
      .getByText(signsHere(short(signer)))
      .waitFor();
  assert.equal(await a.page.getByText(NOT_CHECKED).count(), 0);
  await shot(a, "85-who-signs-with-what");
  await a.page.goto(plan);
  await on(a, /^Lock 320 XLM/).click();
  await noBackup(a);
  for (const n of [1, 2, 3, 4]) {
    await dialog(a).getByText(`Trip ${n} of 4.`).waitFor({ timeout: 60_000 });
    if (n === 1) {
      const whose = beforePickup.ok(short(await pier.wallet()), "Pier Nine");
      assert.deepEqual(await unsaid(a.page, [whose]), []);
      await shot(a, "85-whose-address-is-approved");
    }
    await approve(a, "80 XLM");
  }
  await moves(shipper, start[0], -320n);
  say("four trips are locked, to two made addresses and two usual ones");

  /** The stop signs its half and sends the link, and the carrier finishes the pickup on its own device. */
  const pickup = async (n: number, giver: Person) => {
    await hands(a, plan, n, boats, "Night Boats");
    await giver.page.goto(screen(n));
    await on(giver, "Sign my half").click();
    const link = await giver.page.getByLabel("The link with your half of the pickup").inputValue();
    await boats.page.goto(link);
    await on(boats, "Finish the pickup").waitFor();
    if (n === 1) await shot(boats, "86-the-carrier-knows-the-company");
    await on(boats, "Finish the pickup").click();
    await boats.page.locator("main").getByText(LOGGER_RUNS).waitFor();
  };
  const signsFor = async (n: number, stop: Person, how: "Intact" | "Opened", many: string) => {
    await stop.page.goto(`${screen(n)}/sign`);
    await counts(stop, how, many);
    if (stop === pier) assert.deepEqual(await unsaid(stop.page, [ONE_APPROVAL]), []);
    await shot(stop, `87-signing-for-trip-${n}`);
    await on(stop, /^Sign for /).click({ timeout: 60_000 });
    await on(stop, "Go to your arrivals").waitFor({ timeout: 60_000 });
  };
  /** The prompts of one press: a made address is opened once, whatever it signs. A key of a browser asks for nothing. */
  const prompts = async (stop: Person, many: number, work: () => Promise<void>) => {
    const before = stop.prompts();
    await work();
    assert.equal(stop.prompts() - before, many);
  };
  await prompts(pier, 1, () => pickup(1, pier));
  await boats.page.waitForTimeout(16_000);
  await prompts(corner, 0, () => signsFor(1, corner, "Intact", "12"));
  await boats.page.goto(screen(1));
  await on(boats, "File the proof").click({ timeout: 60_000 });
  await moves(carrier, start[1], 80n);
  await pickup(2, corner);
  await boats.page.waitForTimeout(16_000);
  await prompts(depot, 2, () => signsFor(2, depot, "Intact", "12"));
  await boats.page.goto(screen(2));
  await on(boats, "File the proof").click({ timeout: 60_000 });
  await moves(carrier, start[1], 160n);
  await pickup(3, depot);
  await boats.page.waitForTimeout(16_000);
  await prompts(quay, 2, () => signsFor(3, quay, "Intact", "11"));
  await boats.page.goto(screen(3));
  await on(boats, "File the proof").click({ timeout: 60_000 });
  await moves(carrier, start[1], 240n);
  await pickup(4, quay);
  await boats.page.waitForTimeout(16_000);
  await prompts(pier, 1, () => signsFor(4, pier, "Intact", "10"));
  await moves(carrier, start[1], 300n);
  say(
    "every pickup, delivery and count is signed: one prompt a press with a made address and a passkey",
  );
  // Nobody proves the last trip. Its receiver may send the bonus back too, and pays for the call with the made address.
  await pier.page.goto(screen(4));
  await prompts(pier, 1, async () => {
    await on(pier, "Return the 20 XLM").click({ timeout: 120_000 });
    await moves(shipper, start[0], -300n);
  });
  await shot(pier, "88-the-bonus-went-back");
  await a.page.goto(base);
  const share = await a.page.getByLabel("Full link").inputValue();
  shares.set(share, ["Proven sealed and cold", "No proof filed"]);
  await shot(a, "88-the-order-is-over");

  // A stranger with the full link reads whose each made address is, in the company's own word and with Stellar's.
  await stranger.page.goto(share);
  const usual = await Promise.all(
    [pier, corner].map(async (p) => {
      const { secret, address = secret && keySigner(secret).address, ...known } = await traces(p);
      assert(address, "This browser does not say which company it is");
      return { ...known, address };
    }),
  );
  assert(pierSigns && cornerSigns);
  for (const [n, name] of ["Pier Nine", null].entries()) {
    await stranger.page
      .getByText(beforePickup.ok(short(usual[n]?.address), name))
      .first()
      .waitFor();
  }
  await shot(stranger, "89-whose-address-it-is");

  // Now all that Stellar has of the order.
  const hashes = new Set<string>();
  for (const p of [a, boats, pier, corner, depot, quay])
    for (const one of await p.hashes()) hashes.add(one);
  const payers = new Map<string, string>();
  for (const address of [pierSigns, cornerSigns]) {
    const list = await listOf(address);
    assert(list?.length, "A made address is not on Stellar");
    for (const { hash, by } of list) payers.set(hash, by);
  }
  for (const hash of payers.keys()) hashes.add(hash);
  const all = new Map<string, Buffer>();
  for (const hash of hashes) all.set(hash, await onStellar(hash));
  const elsewhere = usual.flatMap(({ address, feeKey, passkey }): [string, Buffer][] => [
    [address, raw(address)],
    ...(feeKey ? [["a fee account", raw(keySigner(feeKey).address)] as [string, Buffer]] : []),
    ...(passkey
      ? ([
          ["a passkey", Buffer.from(passkey.publicKey, "base64url").subarray(1)],
          ["a passkey's id", Buffer.from(passkey.credentialId, "base64url")],
        ] as [string, Buffer][])
      : []),
  ]);
  for (const [hash, bytes] of all)
    for (const [what, wanted] of elsewhere)
      assert(!bytes.includes(wanted), `${what} stands in the transaction ${hash}`);
  const holds = (address: string) =>
    [...all.values()].filter((one) => one.includes(raw(address))).length;
  // The search finds what is there: everybody who signed with a usual address, and each made one.
  const [fours, twos] = [
    [shipper, carrier, await depot.wallet(), await quay.wallet()],
    [pierSigns, cornerSigns],
  ];
  for (const address of [...fours, ...twos])
    assert(address && holds(address) > 1, `${address} is not where it has to be`);
  const by = new Set(payers.values());
  for (const { address } of usual) assert(!by.has(address), "A usual address paid for a call");
  for (const { address, feeKey } of usual)
    for (const one of [address, ...(feeKey ? [keySigner(feeKey).address] : [])])
      for (const { hash, envelope } of one.startsWith("G") ? ((await listOf(one)) ?? []) : [])
        for (const signer of twos)
          assert(!envelope.includes(raw(signer)), `${one} met a made address in ${hash}`);
  say(
    `${all.size} transactions of the order are read back from Stellar: ${[...all.keys()].join(" ")}. None holds the ` +
      `usual address, the fee account, the passkey or its id of ${usual.map(({ address }) => address).join(" and ")}`,
  );
  for (const address of [...fours, ...twos])
    say(`${address} stands in ${holds(address as string)} of them`);
}

/**
 * Pier Nine stands between two trips, with an address made for the order. The first trip is locked. Then it removes the
 * passkey that accepted, in the account window of the earlier demos, and goes on with its backup. From then on nobody
 * can check whose the address is: the shipper locks nothing more and the carrier takes no box, until Pier Nine signs
 * once more with the passkey that it uses now. What opens the address itself is still the first passkey.
 */
async function removed(someone: Maker, origin: string) {
  const a = await someone();
  const { plan, shipper } = await orders(a, origin, 2);
  const base = plan.replace(/\/plan$/, "");
  const ref = base.split("/").at(-1) as string;
  const links: string[] = [];
  for (const n of [1, 2, 3]) links.push(await invites(a, n));
  for (const n of [0, 4]) {
    const ours = places(a)
      .nth(n)
      .getByRole("button", { name: /^This is us/ });
    await ours.click();
    await ours.waitFor({ state: "detached" });
  }
  const [pier, boats] = [
    await someone(undefined, { viewport: { width: 390, height: 844 } }),
    await plain(someone),
  ];
  const accepts = async (p: Person, name: string, link: string) => {
    await p.page.goto(link);
    const accept = on(p, `Accept as ${name}`);
    if (!(await p.wallet())) {
      await on(p, "Sign in to accept").click();
      await create(p, name);
      await accept.waitFor();
      // The page takes no press right after the dialog.
      await p.page.waitForTimeout(1500);
    }
    await accept.click();
    await p.page.getByRole("link", { name: /^Go to your (work|arrivals)$/ }).waitFor();
  };
  await accepts(pier, "Pier Nine", links[1] as string);
  for (const n of [0, 2]) await accepts(boats, "Night Boats", links[n] as string);
  const [usual, signer] = [await pier.wallet(), await signs(pier, ref)];
  assert(usual && signer && usual !== signer);
  const carrier = (await boats.wallet()) as string;
  const start = [await money(shipper), await money(carrier)] as const;

  await a.page.goto(plan);
  await on(a, /^Lock 160 XLM/).click();
  await noBackup(a);
  await approve(a, "80 XLM");
  await dialog(a).getByText("Trip 2 of 2.").waitFor({ timeout: 60_000 });
  await press(a, "Close");
  await moves(shipper, start[0], -80n);
  say(`trip 1 is locked, and ${signer} of Pier Nine receives it`);

  // The second passkey, on another device. Then the first one is taken off the company.
  await chip(pier).click();
  await pier.page
    .getByRole("button", { name: /^Address/ })
    .first()
    .click();
  await press(pier, "Add a passkey on another device");
  await dialog(pier).getByText("You are asked five times.").waitFor();
  await pier.other();
  await press(pier, "Add a passkey on another device");
  await dialog(pier).getByText("Your backup works.").waitFor({ timeout: 120_000 });
  await press(pier, "Continue");
  await dialog(pier).waitFor({ state: "hidden" });
  // A company with an order kept here reads first what a sign-out leaves behind.
  await chip(pier).click();
  await pier.page.getByRole("button", { name: "Sign out" }).first().click();
  await dialog(pier).getByText("Orders you opened stay readable in this browser").waitFor();
  await press(pier, "Sign out");
  await dialog(pier).waitFor({ state: "hidden" });
  await pier.touch(true);
  await pier.page.goto(`${origin}/app`);
  await pier.page
    .getByRole("button", { name: /^Account/ })
    .first()
    .click();
  await dialog(pier).getByRole("button", { name: "Sign in with a passkey" }).click();
  await dialog(pier).getByText(usual).first().waitFor({ timeout: 60_000 });
  await dialog(pier)
    .getByRole("button", { name: /^Revoke .*passkey 0$/ })
    .click();
  await dialog(pier).getByRole("checkbox").check();
  await dialog(pier).getByRole("button", { name: "Revoke this passkey" }).click();
  await dialog(pier).getByText("Passkey revoked.").waitFor({ timeout: 90_000 });
  say(`the passkey that accepted no longer opens ${usual}`);
  await pier.wakes();
  await pier.page.goto(base);
  await opener(pier).click();
  await press(pier, /^Continue with a passkey/);
  await dialog(pier).waitFor({ state: "hidden", timeout: 60_000 });
  assert.equal(await pier.wallet(), usual);

  // The shipper and the carrier are both told why, and neither signs.
  const [lockSays, boxSays] = [beforeLock.again("Pier Nine"), beforePickup.again("Pier Nine")];
  await a.page.goto(plan);
  let asked = a.prompts();
  await on(a, /^Lock trip 2, 80 XLM/).click();
  await a.page.getByText(lockSays[0]).first().waitFor();
  assert.deepEqual(await unsaid(a.page, [...lockSays]), []);
  await shot(a, "95-no-lock-for-an-address-nobody-can-check");
  await boats.page.goto(`${base}/trips/1`);
  await boats.page.getByText(boxSays[0]).first().waitFor();
  assert.deepEqual(await unsaid(boats.page, [...boxSays]), []);
  assert.equal(await on(boats, "Sign my half").count(), 0);
  await shot(boats, "96-no-box-for-it-either");
  assert.equal(a.prompts(), asked);
  assert.deepEqual([(await money(shipper)) - start[0], await money(carrier)], [-80n * XLM, start[1]]);
  say("the lock of trip 2 and the pickup of trip 1 both stop, and nobody was asked to sign");

  await pier.page.goto(base);
  await on(pier, AGAIN.press).waitFor();
  assert.deepEqual(await unsaid(pier.page, [AGAIN.why]), []);
  await shot(pier, "97-sign-for-the-address-again");
  asked = pier.prompts();
  await on(pier, AGAIN.press).click();
  await pier.page.getByText(AGAIN.why).waitFor({ state: "detached" });
  assert.equal(pier.prompts() - asked, 1);
  say("Pier Nine signed once more with the passkey that it has now");

  await a.page.goto(plan);
  await on(a, /^Lock trip 2, 80 XLM/).click();
  await approve(a, "80 XLM");
  await moves(shipper, start[0], -160n);
  assert.equal(await signs(pier, ref), signer);
  await a.page.goto(`${base}/trips/1`);
  await on(a, "Sign my half").click();
  const half = await a.page.getByLabel("The link with your half of the pickup").inputValue();
  await boats.page.goto(half);
  await on(boats, "Finish the pickup").click();
  await moves(carrier, start[1], 10n);
  say("the lock goes on, and so does the pickup");
  // The key of the address is locked with the first passkey. That one is still on its device.
  await pier.touch(false);
  await boats.page.waitForTimeout(16_000);
  await pier.page.goto(`${base}/trips/1/sign`);
  await counts(pier, "Intact", "12");
  asked = pier.prompts();
  await on(pier, /^Sign for /).click({ timeout: 60_000 });
  await on(pier, "Go to your arrivals").waitFor({ timeout: 60_000 });
  assert.equal(pier.prompts() - asked, 1);
  await moves(carrier, start[1], 60n);
  const list = await listOf(signer);
  assert(list?.length);
  for (const { hash } of list)
    assert(!(await onStellar(hash)).includes(raw(usual)), `The usual address stands in ${hash}`);
  say(`the first passkey still opens the address of this order: ${(await pier.hashes()).join(" ")}`);
}

/** Nothing that people typed and no key of theirs left a browser or stands in the database of the server. */
async function searched(people: Person[], server: NonNullable<Site["server"]>) {
  for (const { page } of people) await secrets(page);
  const went = [...new Set(sent)].join("\n");
  const { rows, text } = await server.kept();
  const asked = [...new Set(went.match(/\bp[0-9a-f]{32}\b/g))];
  const orders = asked.filter((ref) => made.has(ref));
  const companies = [
    ...new Set((await Promise.all(people.map((p) => p.wallet()))).flatMap((a) => a ?? [])),
  ];
  // The search looks in the right place: what the server may know is there.
  for (const known of [...orders, ...companies]) {
    assert(went.includes(known), `Nobody sent ${known}`);
    if (orders.includes(known)) assert(text.includes(known), `The database does not have ${known}`);
  }
  // A sign-in that had run out saved nothing, and the page sent the order again under another id.
  for (const ref of asked)
    if (!made.has(ref)) assert(!text.includes(ref), `A refused order was kept: ${ref}`);
  const keys = [...theirs].filter(([what]) => /\.(key|box|seat) \(/.test(what));
  assert(orders.length && keys.length >= 3 * orders.length, "Not every key was collected");
  const named = (list: [string, string][]) => list.map(([what]) => what);
  assert.deepEqual(named(found(theirs, went)), [], "It left a browser");
  assert.deepEqual(named(found(theirs, text)), [], "It is in the database");
  // None of these orders is one that the server can read.
  const older = /^steed_ship_(company|shipment|trip|invite|report|log)$/;
  for (const [table, count] of Object.entries(rows))
    if (older.test(table)) assert.equal(count, 0, table);
  const wrote = [...new Set(sent)].filter((line) =>
    /^(?!GET)[A-Z]+ [^ ]+\/api\/v1\/(shipments|company|invites)\b/.test(line),
  );
  assert.deepEqual(wrote, []);
  assert((rows.steed_private_order ?? 0) > 0);
  const size = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} million characters`;
  say(
    `${theirs.size} words and keys of ${orders.length} orders are in none of ${sent.length} parts of requests (${size(went.length)}) and nowhere in the database (${size(text.length)})`,
  );
  const full = Object.entries(rows).filter(([, count]) => count);
  say(`the database holds: ${full.map(([table, count]) => `${table} ${count}`).join(", ")}`);
}

/** The server is off. A stranger's page still checks every trip of a full link on Stellar, and has no word of its order. */
async function alone(someone: Maker, off: () => Promise<void>) {
  await off();
  for (const [n, [share, outcomes]] of [...shares].entries()) {
    const stranger = await someone(undefined, {
      viewport: { width: 390, height: 844 },
      colorScheme: n % 2 ? "light" : "dark",
    });
    await stranger.page.goto(share);
    const main = stranger.page.locator("main");
    await main
      .getByText("Steed is not answering. The trips, the money and the proofs below still check.")
      .waitFor({ timeout: 90_000 });
    for (const outcome of outcomes) await main.getByText(outcome).first().waitFor();
    const words = await main.innerText();
    const known = [...theirs].filter(([, one]) => words.includes(one)).map(([what]) => what);
    assert.deepEqual(known, [], "The page has a word of the order from somewhere");
    await shot(stranger, `90-steed-is-off-${n + 1}`);
    say(`with Steed off a stranger's page says of the trips: ${outcomes.join(", ")}`);
  }
}

/** The server is off. The page of a result link has nothing to say then, and it does not say what it said before. */
async function unanswered(someone: Maker) {
  for (const [link, outcome] of results) {
    const { page } = await someone();
    await page.goto(link);
    await page.getByText(RESULT.silent[0], { exact: true }).waitFor({ timeout: 90_000 });
    assert(!(await page.locator("main").innerText()).includes(RESULT.head[outcome]));
    say("with Steed off the result link says only that Steed is not answering");
  }
}

type Look = Parameters<typeof chrome.newContext>[0];
type Maker = (key?: Keypair, look?: Look, hasPrf?: boolean) => Promise<Person>;
/**
 * A person whose device gives no secret answers. The parts that turn its check of the person off and on again need this
 * one: Chromium's virtual device with secret answers stays locked after that, on a page without any of this code too.
 */
const plain = (someone: Maker) => someone(undefined, undefined, false);
const parts: Record<string, (someone: Maker, origin: string) => Promise<void>> = {
  dialog: async (someone, origin) => signIn(await plain(someone), origin),
  closes: (_, origin) => closes(origin),
  answers: async (someone, origin) => answers(await someone(), await plain(someone), origin),
  home: async (someone, origin) => home(await someone(), origin),
  warned: async (someone, origin) => warned(await someone(), origin),
  shared: async (someone, origin) => shared(await someone(), origin),
  stops: async (someone, origin) => stops(await someone(), origin),
  invited: async (someone, origin) => invited(await someone(), await someone(), origin),
  earlier: async (someone, origin) => earlier(await someone(), origin),
  passkey: async (someone, origin) => trip(await someone(), await someone(), await someone(), origin),
  cleared: async (someone, origin) =>
    trip(await someone(), await someone(), await someone(), origin, true),
  async wallet(someone, origin) {
    // The wallet is new on Testnet, so the sign-in gets it its test XLM.
    await trip(await someone(Keypair.random()), await someone(), await someone(), origin);
  },
  back: async (someone, origin) => back(await someone(), await someone(), origin),
  three: async (someone, origin) => three(await plain(someone), await someone(), origin),
  backup: async (someone, origin) => backup(await someone(), await someone(), await someone(), origin),
  company,
  // The parts of the addresses made for one order. A build without them offers none.
  ...(ON.stops ? { hidden, removed } : {}),
};
/** The order of six companies waits for real deadlines, so it is asked for by name. */
const usual = Object.keys(parts).filter((name) => name !== "company");

const { values } = parseArgs({
  options: {
    testnet: { type: "boolean" },
    shots: { type: "string" },
    only: { type: "string", default: usual.join() },
  },
});
folder = values.shots;
const chosen = values.only.split(",");
if (!values.testnet || chosen.some((name) => !parts[name])) {
  console.error(usage);
  process.exit(2);
}
const chrome = await chromium.launch();
try {
  await withSite(
    true,
    async ({ origin, server }) => {
      const people: [string, Person][] = [];
      const maker =
        (name: string): Maker =>
        async (key, look, hasPrf) => {
          const one = await person(await chrome.newContext(look), key, hasPrf);
          people.push([name, one]);
          return one;
        };
      const ends = await Promise.allSettled(chosen.map((name) => parts[name]?.(maker(name), origin)));
      let broken = false;
      if (server && shares.size)
        try {
          await searched(
            people.map(([, one]) => one),
            server,
          );
          await alone(maker("alone"), server.off);
          await unanswered(maker("unanswered"));
        } catch (reason) {
          broken = true;
          console.error("What Steed may know did not hold:", reason);
        }
      for (const [n, end] of ends.entries()) {
        if (end.status === "fulfilled") continue;
        broken = true;
        console.error(`${chosen[n]} did not hold:`, end.reason);
      }
      for (const [n, [name, { page, errors }]] of people.entries()) {
        if (folder && broken) await page.screenshot({ path: `${folder}/99-${name}-${n + 1}.png` });
        if (errors.length) console.error(`A page of ${name} saw`, errors);
        broken ||= errors.length > 0;
      }
      assert(!broken, "Something did not hold");
    },
    await throwawaySponsor(),
  );
} finally {
  await chrome.close();
}
