// Companies with a passkey through the real pages, in Chromium with the browser's own virtual authenticator, on the real
// build and on Stellar Testnet: the sign-in over the page, a whole trip on two devices, and money taken back. The money
// is read from Stellar and never from the page.
import assert from "node:assert/strict";
import { type BrowserContext, type CDPSession, chromium } from "@playwright/test";
import { balanceOf } from "../../../apps/web/lib/ship/testnet";
import { throwawaySponsor, withSite } from "./serve";

const usage =
  "Usage: bun --no-env-file scripts/quality/ship/passkey-browser.ts --testnet [--shots <folder>]";
const started = Date.now();
const say = (words: string) =>
  console.info(`${((Date.now() - started) / 1000).toFixed(1).padStart(6)} s  ${words}`);

/** One person with one device: a page, and an authenticator that says yes to every prompt. */
async function person(context: BrowserContext) {
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const cdp: CDPSession = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  let prompts = 0;
  cdp.on("WebAuthn.credentialAsserted", () => void prompts++);
  cdp.on("WebAuthn.credentialAdded", () => void prompts++);
  return {
    page,
    errors,
    prompts: () => prompts,
    verified: (isUserVerified: boolean) =>
      cdp.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified }),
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
const dialog = ({ page }: Person) => page.getByRole("dialog");
const press = (p: Person, name: string | RegExp) =>
  dialog(p).getByRole("button", { name }).first().click();
const opener = ({ page }: Person) => page.getByRole("button", { name: "Sign in", exact: true }).first();

/** Makes a company in the open dialog, and presses what the words lead to when Testnet is busy. */
async function create(p: Person, name?: string) {
  await press(p, /^Create a passkey/);
  const asks = dialog(p).getByLabel("Company name");
  for (let left = 6; ; left--) {
    const words = dialog(p).getByRole("button", {
      name: /^(Try again|Check again|Sign in with the passkey|Create a passkey)/,
    });
    await asks.or(words).first().waitFor({ timeout: 90_000 });
    if (await asks.isVisible()) break;
    assert(left, await dialog(p).innerText());
    say(`the dialog says: ${(await dialog(p).innerText()).replace(/\s+/g, " ").slice(0, 160)}`);
    await p.page.waitForTimeout(4000);
    await words.first().click();
  }
  if (name) await asks.fill(name);
  await press(p, name ? "Save the name" : "Skip");
  await dialog(p).waitFor({ state: "hidden" });
  return (await p.wallet()) as string;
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

const XLM = 10_000_000n;
const money = async (address: string) => (await balanceOf(address)) ?? 0n;
/** Waits until Stellar shows a company's balance move by exactly this. */
async function moves(address: string, before: bigint, by: bigint) {
  for (let left = 60; (await money(address)) - before !== by * XLM; left--) {
    assert(left, `The balance moved by ${(await money(address)) - before} stroops and not by ${by} XLM`);
    await Bun.sleep(1000);
  }
}

const on = ({ page }: Person, name: string | RegExp) => page.getByRole("button", { name }).first();
/**
 * One trip agreed through the pages, up to the lock. a ships, hands the box over and gets it. b carries it, on another
 * device. Both make their company with a passkey on the way.
 */
async function agree(a: Person, b: Person, origin: string) {
  await a.page.goto(`${origin}/orders/new`);
  await opener(a).click();
  const shipper = await create(a, "Alder Vale");
  const field = (label: string) => a.page.getByLabel(label, { exact: true });
  await field("Order number").fill("7");
  await field("What").fill("Vaccine vials");
  await field("How many").fill("12");
  await field("Unit").fill("vials");
  await field("Deliver to").fill("Harbour clinic");
  await field("Town").fill("Eastport");
  await field("Needed by").fill(new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 16));
  await on(a, "Plan the trips").click();
  await a.page.waitForURL(/\/shipments\/[^/]+\/plan$/);
  const plan = a.page.url();
  say("an order written by a company with a passkey");
  const links: string[] = [];
  for (const n of [0, 1, 2]) {
    const place = a.page.locator("ol.route > li").nth(n);
    await place
      .getByLabel("Company", { exact: true })
      .fill(["Alder Vale", "Night Boats", "Harbour clinic"][n] as string);
    await place.getByRole("button", { name: "Make an invitation link" }).click();
    links.push(await place.getByLabel("Invitation link").inputValue());
  }
  for (const n of [0, 2]) {
    await a.page.goto(links[n] as string);
    await on(a, /^Accept as/).click();
    await a.page.getByRole("link", { name: "Go to your arrivals" }).click();
    await a.page.waitForURL(/\/arrivals$/);
  }
  await b.page.goto(links[1] as string);
  await on(b, /^Sign in/).click();
  const carrier = await create(b, "Night Boats");
  const accepted = b.page.getByRole("link", { name: "Go to your work" });
  const accept = on(b, /^Accept as/);
  await accepted.or(accept).first().waitFor();
  if (await accept.isVisible()) await accept.click();
  await accepted.waitFor();
  say(`${carrier} accepted the trip of ${shipper}`);

  await a.page.goto(plan);
  return { plan, shipper, carrier };
}

/** The whole trip, and then a stranger who reads the shipment's link. */
async function trip(a: Person, b: Person, stranger: Person, origin: string) {
  const { plan, shipper, carrier } = await agree(a, b, origin);
  let before = await money(shipper);
  let asked = a.prompts();
  await on(a, /^Lock 80 XLM/).click();
  await moves(shipper, before, -80n);
  assert.equal(a.prompts() - asked, 1);
  say("80 XLM locked with one prompt");

  const screen = plan.replace(/plan$/, "trips/1");
  await a.page.goto(screen);
  await on(a, "Sign my half").click();
  const link = await a.page.getByLabel("The link with your half of the pickup").inputValue();
  before = await money(carrier);
  asked = b.prompts();
  await b.page.goto(link);
  await on(b, "Finish the pickup").click();
  await moves(carrier, before, 10n);
  assert.equal(b.prompts() - asked, 1);
  say("the pickup is signed on two devices, and the carrier has 10 XLM");

  await b.page.waitForTimeout(16_000);
  await a.page.goto(`${screen}/sign`);
  asked = a.prompts();
  await a.page.getByLabel("How many did you count?").fill("12");
  await on(a, /^Sign for /).click();
  await moves(carrier, before, 60n);
  say("the box is signed for, and the carrier has 60 XLM");
  await b.page.goto(screen);
  await on(b, /proof/).click();
  await moves(carrier, before, 80n);
  say(
    `the proof is on Stellar, and the carrier has 80 XLM. The receiver was asked ${a.prompts() - asked} times`,
  );
  await a.page.goto(plan.replace(/\/plan$/, ""));
  const share = await a.page.getByLabel(/link/i).inputValue();
  await stranger.page.goto(share);
  await stranger.page.getByText("A passkey signed this. It owns the company's account today.").waitFor();
  await stranger.page
    .getByText(/with a passkey/)
    .first()
    .waitFor();
  assert.equal(await stranger.wallet(), undefined);
  say("a stranger's page checked the receiver's count against its account on Stellar");
  for (const one of [a, b]) say(`sent by one device: ${(await one.hashes()).join(" ")}`);
}

/** The faucet is silent when the small account that pays the fees needs it. Then the money is locked and taken back. */
async function back(a: Person, b: Person, origin: string) {
  const { plan, shipper } = await agree(a, b, origin);
  const start = await money(shipper);
  const faucet = "https://friendbot.stellar.org/**";
  await a.page.route(faucet, (route) => route.abort());
  await on(a, /^Lock 80 XLM/).click();
  await a.page.getByText(/The small account that pays network fees is empty/).waitFor();
  assert.deepEqual([await money(shipper), a.prompts()], [start, 3]);
  say("with no faucet the lock says why, and nothing was signed or sent");
  await a.page.unroute(faucet);
  await on(a, /^Lock 80 XLM/).click();
  await moves(shipper, start, -80n);
  await a.page.goto(plan);
  await on(a, "Replace this trip").click();
  await a.page
    .locator("ol.route li.ride")
    .getByRole("button", { name: /80 XLM/ })
    .click();
  await moves(shipper, start, 0n);
  assert.equal(a.prompts(), 5);
  say(`80 XLM locked and taken back, with one prompt each: ${(await a.hashes()).join(" ")}`);
}

const [flag, shots, folder] = process.argv.slice(2);
if (flag !== "--testnet" || (shots && (shots !== "--shots" || !folder))) {
  console.error(usage);
  process.exit(2);
}
const chrome = await chromium.launch();
try {
  await withSite(
    true,
    async ({ origin }) => {
      const people = await Promise.all(
        Array.from({ length: 6 }, async () => person(await chrome.newContext())),
      );
      const [p, a, b, stranger, c, d] = people as [Person, Person, Person, Person, Person, Person];
      const ends = await Promise.allSettled([
        signIn(p, origin),
        trip(a, b, stranger, origin),
        back(c, d, origin),
      ]);
      for (const [n, { page, errors }] of people.entries()) {
        if (folder) await page.screenshot({ path: `${folder}/person-${n + 1}.png` });
        if (errors.length) console.error(`Person ${n + 1} saw`, errors);
      }
      const broken = ends.flatMap((end) => (end.status === "rejected" ? [end.reason] : []));
      for (const error of broken) console.error(error);
      assert(!broken.length && people.every((one) => !one.errors.length), "Something did not hold");
    },
    await throwawaySponsor(),
  );
} finally {
  await chrome.close();
}
