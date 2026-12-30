// Signing in through the real pages, in Chromium with the browser's own virtual authenticator, on the real build and on
// Stellar Testnet: the dialog over the page, what stays on a page after a sign-out, a whole trip on two devices as a
// company with a passkey and with a wallet, money taken back, and the earlier demos' own sign-in. The money is read from
// Stellar and never from the page.
import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { type BrowserContext, type CDPSession, chromium, webkit } from "@playwright/test";
import { hash, Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { askFaucet, balanceOf } from "../../../apps/web/lib/ship/testnet";
import { TESTNET } from "../../../packages/accounts/src/protocol";
import { unsaid } from "./says";
import { throwawaySponsor, withSite } from "./serve";

const usage =
  "Usage: bun --no-env-file scripts/quality/ship/passkey-browser.ts --testnet [--shots <folder>] [--only home,back]";
const started = Date.now();
const say = (words: string) =>
  console.info(`${((Date.now() - started) / 1000).toFixed(1).padStart(6)} s  ${words}`);

/**
 * What a page asks of the Varial extension, answered by a stand-in with this key. It speaks the extension's own messages,
 * so the page runs the SDK it always runs. The key stays in this process.
 */
async function varial(context: BrowserContext, key: Keypair, prompted: () => void) {
  type Asked = { type: string; blob?: string; entryXdr?: string; transactionXdr?: string };
  await context.exposeFunction("steedStandIn", (asked: Asked) => {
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

/** A passkey of a virtual device, as the browser's own tools hand it over. */
type Credential = {
  credentialId: string;
  isResidentCredential: boolean;
  rpId?: string;
  privateKey: string;
  userHandle?: string;
  signCount: number;
};
/** One person with one device: a page, and an authenticator or a wallet that says yes to every prompt. */
async function person(context: BrowserContext, key?: Keypair) {
  let prompts = 0;
  if (key) await varial(context, key, () => void prompts++);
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
        },
      })
    ).authenticatorId;
  const first = await device("internal");
  cdp.on("WebAuthn.credentialAsserted", () => void prompts++);
  cdp.on("WebAuthn.credentialAdded", () => void prompts++);
  return {
    page,
    errors,
    key,
    prompts: () => prompts,
    verified: (isUserVerified: boolean) =>
      cdp.send("WebAuthn.setUserVerified", { authenticatorId: first, isUserVerified }),
    forget: () => cdp.send("WebAuthn.clearCredentials", { authenticatorId: first }),
    /**
     * Plugs in a second device for the five prompts of a backup. Only the device that a prompt is meant for is touched,
     * and the old passkey is asked first and fourth. Answers a way to read what the second one holds.
     */
    async other() {
      const id = await device("usb");
      const touch = async (second: boolean) => {
        for (const [authenticatorId, enabled] of [
          [first, !second],
          [id, second],
        ] as const)
          await cdp.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId, enabled });
      };
      await touch(false);
      const next = [true, true, false, true, false];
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
    /** This device holds that passkey from now on. */
    takes: (credential: Credential) =>
      cdp.send("WebAuthn.addCredential", { authenticatorId: first, credential }),
    /** The transactions this browser kept a note of, for its receipts. */
    hashes: () =>
      page.evaluate(() => {
        const { receipts = {} } = JSON.parse(localStorage.getItem("steed.ship.1") ?? "{}");
        return Object.values(receipts as Record<string, { hashes: string[] }>).flatMap((r) => r.hashes);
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
  if (p.key) await press(p, /^Connect Varial/);
  else await inTurn(() => make(p));
  await asks.waitFor();
  if (name) await asks.fill(name);
  await press(p, name ? "Save the name" : "Skip");
  await dialog(p).waitFor({ state: "hidden" });
  return (await p.wallet()) as string;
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
  await page.getByRole("link", { name: /board/i }).first().waitFor();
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
    ["/work", "Your work"],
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
      .getByText(/Sign in to see|Sign in to/)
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

const on = ({ page }: Person, name: string | RegExp) => page.getByRole("button", { name }).first();
/**
 * An order agreed through the pages, up to the lock. a ships and is every stop. b carries every trip, on another
 * device. Both make their company with a passkey on the way.
 */
async function agree(a: Person, b: Person, origin: string, pictures: string, trips = 1) {
  await a.page.goto(`${origin}/orders/new`);
  await opener(a).click();
  const shipper = await create(a, "Alder Vale");
  const field = (label: string) => a.page.getByLabel(label, { exact: true });
  await field("Order number").fill("7");
  await field("What").fill("Vaccine vials");
  await field("How many").fill("12");
  await field("Unit").fill("vials");
  await field("Deliver to").fill("Harbour clinic");
  await field("Town or place").fill("Eastport");
  await field("Needed by, in UTC").fill(
    new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 16),
  );
  await on(a, "Next: the route").click();
  await field("Stop 1, company").fill("Alder Vale");
  await field("Stop 1, town or place").fill("Westport");
  for (let n = 2; n <= trips; n++) {
    await on(a, "Add a stop before the last").click();
    await field(`Stop ${n}, company`).fill(`Depot ${n}`);
    await field(`Stop ${n}, town or place`).fill("Midport");
  }
  await on(a, "Next: the companies").click();
  await a.page.waitForURL(/\/shipments\/[^/]+\/plan$/);
  const plan = a.page.url();
  say("an order written by a company with a passkey");
  const links: string[] = [];
  // A stop, its trip, and so on to the last stop.
  const places = Array.from({ length: 2 * trips + 1 }, (_, n) => n);
  for (const n of places) {
    const place = a.page.locator("ol.route > li").nth(n);
    await place.getByLabel("Company", { exact: true }).fill(n % 2 ? "Night Boats" : `Stop ${n / 2 + 1}`);
    await place.getByRole("button", { name: "Make an invitation link" }).click();
    links.push(await place.getByLabel("Invitation link").inputValue());
  }
  // Both in one tab: only what stands after the # changes, and the second one is an invitation of its own.
  for (const n of places.filter((n) => n % 2 === 0)) {
    await a.page.goto(links[n] as string);
    await on(a, /^Accept as/).click();
    await a.page.getByRole("link", { name: "Go to your arrivals" }).waitFor();
  }
  await a.page.getByRole("link", { name: "Go to your arrivals" }).click();
  await a.page.waitForURL(/\/arrivals$/);
  await b.page.goto(links[1] as string);
  await on(b, "Sign in to accept").waitFor();
  await shot(b, `${pictures}-invitation-signed-out`);
  await on(b, "Sign in to accept").click();
  const carrier = await create(b, "Night Boats");
  const accepted = b.page.getByRole("link", { name: "Go to your work" });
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
  for (const n of places.filter((n) => n % 2 && n > 1)) {
    await b.page.goto(links[n] as string);
    await accept.click();
    await accepted.waitFor();
  }
  say(`${carrier} accepted ${trips === 1 ? "the trip" : `${trips} trips`} of ${shipper}`);

  await a.page.goto(plan);
  return { plan, shipper, carrier };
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
async function approve(p: Person, amount: string) {
  const yes = dialog(p).getByRole("button", { name: `Approve ${amount}` });
  await yes.waitFor();
  const words = p.key
    ? `Check it here before you sign: ${amount} for Night Boats`
    : `Your device does not show the amount. It is here: ${amount} for Night Boats`;
  assert.deepEqual(await unsaid(p.page, [words]), []);
  await yes.click();
}
/** A passkey's prompt shows no amount, so the page says it over the button, in both themes. A key in a wallet has none. */
async function tells(who: Person, amount: string) {
  if (who.key) return;
  const words = `Your device does not show the amount. It is here: ${amount} for Night Boats.`;
  assert.deepEqual(await unsaid(who.page, [words]), []);
}

/** The whole trip, and then a stranger who reads the shipment's link. */
async function trip(a: Person, b: Person, stranger: Person, origin: string) {
  const pictures = a.key ? "20-wallet" : "10-passkey";
  const { plan, shipper, carrier } = await agree(a, b, origin, pictures);
  const start = await money(shipper);
  let before = start;
  let asked = a.prompts();
  await on(a, /^Lock 80 XLM/).click();
  await noBackup(a);
  await approve(a, "80 XLM");
  await moves(shipper, before, -80n);
  assert.equal(a.prompts() - asked, 1);
  say("80 XLM locked with one prompt");
  await shot(a, `${pictures}-locked`);

  const screen = plan.replace(/plan$/, "trips/1");
  await a.page.goto(screen);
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
  await on(b, "Finish the pickup").click();
  await moves(carrier, before, 10n);
  assert.equal(b.prompts() - asked, 1);
  say("the pickup is signed on two devices, and the carrier has 10 XLM");
  await shot(b, `${pictures}-picked-up`);

  await b.page.waitForTimeout(16_000);
  await a.page.goto(`${screen}/sign`);
  asked = a.prompts();
  await a.page.getByLabel("How many did you count?").fill("12");
  await tells(a, "50 XLM");
  await shot(a, `${pictures}-sign`);
  await on(a, /^Sign for /).click();
  await moves(carrier, before, 60n);
  say("the box is signed for, and the carrier has 60 XLM");
  await b.page.goto(screen);
  // A real carrier is asked for its proof. The demo's lies are no part of its trip.
  await on(b, "File the proof").waitFor();
  assert.equal(await b.page.getByRole("region", { name: "The cheat" }).count(), 0);
  await on(b, "File the proof").click();
  await moves(carrier, before, 80n);
  await b.page.getByRole("button", { name: "Open the shipment page" }).first().waitFor();
  say(
    `the proof is on Stellar, and the carrier has 80 XLM. The receiver was asked ${a.prompts() - asked} times`,
  );
  await shot(b, `${pictures}-proven`);
  // The shipper paid for the trip and got nothing back.
  assert.equal((await money(shipper)) - start, -80n * XLM);
  await a.page.goto(plan.replace(/\/plan$/, ""));
  const share = await a.page.getByLabel(/link/i).inputValue();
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
  await shot(stranger, `${pictures}-shared-page`);
  for (const one of [a, b]) say(`sent by one device: ${(await one.hashes()).join(" ")}`);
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
  await a.page.goto(plan);
  await on(a, "Replace this trip").click();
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
  const { plan, shipper } = await agree(a, b, origin, "60-backup");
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
  await dialog(c).getByText("Another passkey can open this company too.").waitFor({ timeout: 60_000 });
  await shot(c, "63-the-other-passkey");
  await press(c, "Yes, I added it");
  await dialog(c).waitFor({ state: "hidden" });
  assert.equal(await c.wallet(), shipper);
  await c.page.getByText("This order was written in another browser.").first().waitFor();
  const before = c.prompts();
  await on(c, "Take this trip's money back").click();
  await shot(c, "64-the-backup-takes-it-back");
  await press(c, "Take back 80 XLM");
  await moves(shipper, start, 0n);
  assert.equal(c.prompts() - before, 1);
  say(`the backup alone signed in and took 80 XLM back: ${(await c.hashes()).join(" ")}`);
}

type Maker = (key?: Keypair) => Promise<Person>;
const parts: Record<string, (someone: Maker, origin: string) => Promise<void>> = {
  dialog: async (someone, origin) => signIn(await someone(), origin),
  closes: (_, origin) => closes(origin),
  home: async (someone, origin) => home(await someone(), origin),
  warned: async (someone, origin) => warned(await someone(), origin),
  earlier: async (someone, origin) => earlier(await someone(), origin),
  passkey: async (someone, origin) => trip(await someone(), await someone(), await someone(), origin),
  async wallet(someone, origin) {
    const key = Keypair.random();
    await askFaucet(key.publicKey());
    await trip(await someone(key), await someone(), await someone(), origin);
  },
  back: async (someone, origin) => back(await someone(), await someone(), origin),
  three: async (someone, origin) => three(await someone(), await someone(), origin),
  backup: async (someone, origin) => backup(await someone(), await someone(), await someone(), origin),
};

const { values } = parseArgs({
  options: {
    testnet: { type: "boolean" },
    shots: { type: "string" },
    only: { type: "string", default: Object.keys(parts).join() },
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
    async ({ origin }) => {
      const people: [string, Person][] = [];
      const ends = await Promise.allSettled(
        chosen.map((name) =>
          parts[name]?.(async (key) => {
            const one = await person(await chrome.newContext(), key);
            people.push([name, one]);
            return one;
          }, origin),
        ),
      );
      let broken = false;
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
