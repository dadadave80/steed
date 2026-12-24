import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium, expect, type Page, webkit } from "@playwright/test";
import { accountMenu, button, dismiss, inspectFlight, layout, panel } from "./controls";
import { type Desk, root, web, withDesk } from "./host";
import { flight, guestReturn, isolation, payments, receipts } from "./journeys";
import { publicPages } from "./public";
import { proofLab } from "./public-lab";
import { walletRegression } from "./wallet";

async function unsupported(page: Page) {
  // A read-only capability fixture. No registration, wallet connection or signing.
  await page.route("/api/v1/network", async (route) => {
    const response = await route.fetch({ maxRedirects: 0 });
    const data = await response.json();
    assert.equal(data.network, "local");
    await route.fulfill({
      response,
      json: { ...data, network: "testnet", passkeys: true, wallet: true },
    });
  });
  await page.goto("/app");
  await expect(page.getByText("Testnet", { exact: true })).toBeVisible();
  await accountMenu(page).click();
  const drawer = panel(page, "Account access");
  await expect(drawer).toContainText("Passkeys are unavailable in this browser");
  await expect(button(drawer, "Sign in with a passkey")).toBeDisabled();
  await expect(button(drawer, "Continue as guest")).toBeEnabled();
  await dismiss(page);
}

async function absentLedger(page: Page, attempts: () => number) {
  const checks = page.getByRole("region", { name: "Settlement checks" });
  await page
    .getByLabel("Receipt JSON", { exact: true })
    .setInputFiles(resolve(web, "lib/samples/payments.json"));
  await expect(button(checks, "Verify independently")).toBeDisabled();
  await expect(checks).toContainText("Mismatch");
  await page.getByRole("radio", { name: "Saved Testnet examples" }).check();
  const optIn = page.getByRole("checkbox", { name: /^Check Testnet too/ });
  await expect(optIn).not.toBeChecked();
  await button(checks, "Verify independently").click();
  await expect(checks).toContainText("Proof valid · ledger not checked", { timeout: 45000 });
  assert.equal(attempts(), 0, "RPC requested before consent");
  await optIn.check();
  await button(checks, "Verify independently").click();
  await expect(checks).toContainText("Proof valid · ledger unavailable", { timeout: 45000 });
  assert(attempts() > 0, "Expected a blocked RPC request");
  await expect(checks).not.toContainText("ledger confirmed");
}

function launch(touchOnly: boolean) {
  return touchOnly
    ? webkit.launch({ headless: true })
    : chromium.launch({
        headless: true,
        args: [
          "--disable-background-networking",
          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        ],
      });
}

async function exercise(desk: Desk, touchOnly = false) {
  const browser = await launch(touchOnly);
  let external = 0;
  let rpc = 0;
  let pageErrors = 0;
  async function profile(touch = false) {
    const context = await browser.newContext({
      baseURL: desk.origin,
      viewport: { width: 1440, height: 900 },
      hasTouch: touch,
      isMobile: touch,
      reducedMotion: "reduce",
      serviceWorkers: "block",
      locale: "en-US",
      timezoneId: "UTC",
    });
    await context.route("**/*", (route) => {
      const origin = new URL(route.request().url()).origin;
      if (origin === desk.origin) return route.continue();
      if (origin === "https://soroban-testnet.stellar.org") rpc++;
      else external++;
      return route.abort("internetdisconnected");
    });
    await context.addInitScript(() => {
      Object.defineProperty(window, "WebGL2RenderingContext", { value: undefined });
      Object.defineProperty(window, "PublicKeyCredential", { value: undefined });
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => {
      console.error("Page exception", error.name, new URL(page.url()).pathname.split("/")[1]);
      pageErrors++;
    });
    return page;
  }
  try {
    await walletRegression(browser);
    const small = await profile(true);
    await layout(small, desk);
    await unsupported(small);
    assert.equal(desk.writes.length, 0);
    await small.context().close();
    const mobile = await profile(true);
    await guestReturn(mobile, desk);
    await mobile.context().close();
    assert.equal(external + rpc + pageErrors, 0, "Unexpected mobile request or page exception");
    console.info(
      "Touch, guest re-entry, responsive controls, unsupported passkeys and WebGL fallback passed.",
    );
    const examples = await profile(touchOnly);
    if (touchOnly) await examples.setViewportSize({ width: 360, height: 800 });
    const beforeExamples = desk.writes.length;
    await proofLab(examples);
    console.info("Browser lab, downloaded proofs and changed outcomes passed for both policies.");
    await publicPages(examples, touchOnly);
    await examples.context().close();
    assert.equal(desk.writes.length, beforeExamples, "Exploring examples caused a write");
    assert.equal(external + rpc + pageErrors, 0, "Unexpected public request or page exception");
    console.info("Ten budget steps, outage handling and four historical refund checks passed.");
    if (touchOnly) return;
    const dispatch = await profile();
    await inspectFlight(dispatch, desk);
    await flight(dispatch, desk);
    console.info("Flight playback, deviation, browser proof and 75 XLM local payout passed.");
    const batch = await payments(dispatch, desk);
    await dispatch.context().close();
    console.info("Synthetic planner fallback, limit denial, repair and incremental payout passed.");
    const other = await profile();
    await isolation(other, desk, batch);
    await other.context().close();
    const publicReader = await profile();
    const before = desk.writes.length;
    await receipts(publicReader, batch);
    await absentLedger(publicReader, () => rpc);
    assert.equal(desk.writes.length, before, "Reading or importing receipts caused a write");
    assert.equal(external, 0, "Unexpected external request was blocked");
    assert.equal(pageErrors, 0, "Uncaught page exception");
    console.info("Workspace isolation, expiry, public history and offline imports passed.");
  } finally {
    await browser.close();
  }
}

try {
  assert.equal(Bun.version, (await Bun.file(resolve(root, ".bun-version")).text()).trim());
  const args = Bun.argv.slice(2);
  if (!args.length) await withDesk(exercise);
  else if (args.length === 1 && args[0] === "--webkit") await withDesk((desk) => exercise(desk, true));
  else if (args.length === 1 && args[0] === "--check") {
    await (await import("./check")).check();
  } else if (
    args[0] === "--wallet" &&
    (args.length === 1 || (args.length === 2 && args[1] === "--webkit"))
  ) {
    const browser = await launch(args[1] === "--webkit");
    try {
      await walletRegression(browser);
    } finally {
      await browser.close();
    }
  } else throw Error("Usage: bun run test:browser [--check|--webkit|--wallet [--webkit]]");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
// The independent snarkjs verifier retains a worker pool after browser and host cleanup.
process.exit(process.exitCode ?? 0);
