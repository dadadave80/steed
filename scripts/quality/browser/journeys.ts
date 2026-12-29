import assert from "node:assert/strict";
import { expect, type Page } from "@playwright/test";
import type { PublicSession, Run } from "@steed/api/client";
import type { DeskState } from "@steed/engine/desk";
import { parseArchive } from "@steed/sdk/check";
import { money } from "../cases";
import { accountMenu, button, dismiss, fits, invoice, link, panel } from "./controls";
import type { Desk } from "./host";

const privateId = (page: Page) => {
  const id = new URL(page.url()).pathname.split("/")[2];
  assert(id && /^[a-zA-Z0-9_-]+$/.test(id));
  return id;
};

async function state(page: Page) {
  const read = await page.request.get(`/api/v1/runs/${privateId(page)}`, { maxRedirects: 0 });
  assert.equal(read.status(), 200);
  assert.match(read.headers()["cache-control"] ?? "", /no-store/);
  const run: Run<DeskState> = await read.json();
  assert(run.state);
  return run.state;
}

async function workspace(page: Page) {
  const session = await page.request.get("/api/v1/session", { maxRedirects: 0 });
  const value: PublicSession | null = await session.json();
  assert(value && value.principalId === null);
  return value.workspaceId;
}

const starts = (desk: Desk) => desk.writes.filter((path) => path === "/api/v1/runs").length;
const proofTimeout = { timeout: 120_000 };

export async function guestReturn(page: Page, desk: Desk) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/app");
  await expect(page.getByText("Local rehearsal", { exact: true })).toBeVisible();
  const account = accountMenu(page);
  const access = panel(page, "Account access");
  const choose = button(access, "Continue as guest");
  const review = button(page, "Review mandate");
  const fund = button(panel(page, "Review payment mandate"), "Fund and run agent");
  await account.tap();
  await choose.tap();
  await page.waitForURL("**/app");
  await expect(button(page, "Account and access, Guest")).toBeVisible();
  const previous = await workspace(page);
  await account.tap();
  await button(access, "End guest session").tap();
  await expect(access).toHaveCount(0);
  // Preserve client state between screens. A full reload would discard the stale notice.
  await link(page, "Run payment agent").tap();
  await review.tap();
  await fund.tap();
  await expect(access).toBeVisible();
  await expect(choose).toBeEnabled();
  assert.equal(starts(desk), 0);
  await choose.tap();
  await expect(access).toHaveCount(0);
  await expect(page).toHaveURL(`${desk.origin}/payments`);
  await expect(review).toBeEnabled();
  await expect(fund).toHaveCount(0);
  await expect(page.getByText(/Signed out\. Sign in or choose guest access/i)).toHaveCount(0);
  assert((await workspace(page)) !== previous, "Guest re-entry restored the signed-out workspace");
  await review.tap();
  await expect(fund).toBeEnabled();
  await dismiss(page);
  assert.equal(starts(desk), 0, "Choosing a guest workspace resubmitted the interrupted agreement");
}

export async function flight(page: Page, desk: Desk) {
  await button(page, "Review and dispatch").click();
  const terms = panel(page, "Review flight terms");
  await expect(button(terms, "Stay inside")).toHaveAttribute("aria-pressed", "true");
  await button(terms, "Fund and dispatch").click();
  await button(page, "Introduce deviation").click();
  await expect(page.getByText("Deviation scheduled")).toBeVisible();
  await desk.finish(18);
  await expect(button(page, "Point 11 outside corridor")).toBeVisible();
  await button(page, "Prove and settle 75 XLM").click();
  const receipt = link(page, "Open public receipt (opens a new tab)");
  await expect(receipt).toBeVisible(proofTimeout);
  const s = await state(page);
  money(s, 75, 0);
  assert.equal(s.fees.held, "250000000");
  await page.reload();
  // The case has to stay open to collect the refund.
  const tab = page.waitForEvent("popup");
  await receipt.click();
  await expect(button(await tab, "Download JSON")).toBeEnabled();
  await expect(page.getByText(/^Refund in/)).toBeVisible();
  assert.equal(starts(desk), 1);
}

async function startPayments(page: Page) {
  await page.goto("/payments");
  await button(page, "Review mandate").click();
  await button(panel(page, "Review payment mandate"), "Fund and run agent").click();
  await expect(page.getByRole("heading", { name: /^Payment run / })).toBeVisible();
}

export async function payments(page: Page, desk: Desk) {
  await startPayments(page);
  await desk.finish(1);
  await expect(button(page, "Prove and settle fees")).toBeVisible();
  await invoice(page);
  await expect(button(page, "Review missing payment")).toHaveCount(0);
  await button(page, "Deterministic fallback").click();
  const trace = panel(page, "Agent activity");
  await expect(trace).toContainText("Live AI planner");
  await expect(trace).toContainText("Deterministic fallback");
  await expect(trace.getByText("Payment 01 completed within the 10 XLM limit.")).toHaveCount(1);
  await dismiss(page);
  const initial = await state(page);
  money(initial, 0, 3);
  await button(page, "Try exceeding the mandate").click();
  await expect(panel(page, "Spending limit check").getByRole("status")).toContainText(
    "Blocked before signing",
  );
  const denied = await state(page);
  assert(denied.payment?.denied);
  assert.deepEqual(denied.history, initial.history, "The denial created a new contract effect");
  await dismiss(page);
  await button(page, "Prove and settle fees").click();
  const repair = button(page, "Review missing payment");
  await expect(repair).toBeEnabled(proofTimeout);
  const partial = await state(page);
  money(partial, 3, 3);
  assert.equal(partial.fees.held, "10000000");
  await repair.click();
  const proposal = panel(page, "Complete payment 04");
  await expect(proposal).toContainText("Additional fee after proof");
  await button(proposal, "Complete payment").click();
  await button(page, "Prove and release 1 XLM").click();
  await expect(page.getByText("All stipends paid")).toBeVisible(proofTimeout);
  const paid = await state(page);
  money(paid, 4, 4);
  assert.equal(paid.receipts.length, 2);
  const [first, head] = paid.receipts;
  assert(first && head && first.publicId === partial.receipts[0]?.publicId && head.revision === 2);
  assert.equal(head.delta, "10000000");
  const id = privateId(page);
  const team = await workspace(page);
  await link(page, "Open public receipt").click();
  await expect(button(page, "Download JSON")).toBeEnabled();
  assert.equal(new URL(page.url()).pathname, `/r/${head.publicId}`);
  await page.goBack();
  await expect(page.getByText("All stipends paid")).toBeVisible();
  await page.reload();
  await expect(page.getByText("All stipends paid")).toBeVisible();
  assert.equal(starts(desk), 2);
  await page.goto("/receipts");
  await button(page, "Payments").click();
  await link(page, "Compare selected").click();
  await expect(page.getByRole("heading", { name: "One more match" })).toBeVisible();
  const compare = page.getByRole("table", { name: "Payment settlement comparison" });
  await expect(compare.getByRole("row", { name: "Fee paid 3 XLM 4 XLM" })).toBeVisible();
  return { id, team, first: first.publicId, head: head.publicId };
}

type Batch = Awaited<ReturnType<typeof payments>>;

export async function isolation(page: Page, desk: Desk, batch: Batch) {
  await startPayments(page);
  const second = privateId(page);
  assert(second !== batch.id && (await workspace(page)) !== batch.team, "Guests shared one workspace");
  const denied = await page.request.get(`/api/v1/runs/${batch.id}`, { maxRedirects: 0 });
  assert.equal(denied.status(), 404);
  const response = await denied.json();
  assert.equal(response.error.code, "NOT_FOUND");
  assert(!JSON.stringify(response).includes(batch.team));
  await page.goto(`/payments/${batch.id}`);
  await expect(page.getByRole("heading", { name: "Case unavailable" })).toBeVisible();
  await page.goto("/payments");
  await expect(button(page, "Account and access, Guest")).toBeVisible();
  await button(page, "Review mandate").click();
  desk.expire();
  await button(page, "Fund and run agent").click();
  await expect(panel(page, "Account access")).toContainText("Your session ended or changed.");
  assert.equal(starts(desk), 3, "Expired access funded another agreement");
  await dismiss(page);
  await page.goto(`/payments/${second}`);
  await expect(page.getByRole("heading", { name: "Case unavailable" })).toBeVisible();
  await page.goto(`/r/${batch.head}`);
  await expect(button(page, "Download JSON")).toBeEnabled();
}

export async function receipts(page: Page, batch: Batch) {
  await page.goto(`/r/${batch.first}`);
  await expect(page.getByText(/This is a historical receipt/)).toBeVisible();
  await link(page, "See revision 2").click();
  const prior = page.getByRole("link", { name: /^Revision 1\b/ });
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await fits(prior);
  }
  const checks = page.getByRole("region", { name: "Settlement checks" });
  await expect(checks).toContainText("Matches release");
  // A public receipt checks itself. The reader can still ask for a second check.
  await expect(checks).toContainText("Proof valid · local rehearsal", proofTimeout);
  const verifier = page.waitForRequest("**/proofs/worker.js");
  await button(checks, "Verify again").click();
  await verifier;
  await expect(checks).toContainText("Proof valid · local rehearsal", proofTimeout);
  await expect(checks).toContainText("Balanced");
  const download = page.waitForEvent("download");
  await button(page, "Download JSON").click();
  const file = await download;
  const archive = await Bun.file(await file.path()).json();
  const { receipt, history } = parseArchive(archive);
  assert.equal(receipt.publicId, batch.head);
  assert.equal(history[0]?.publicId, batch.first);
  const visible = JSON.stringify(archive) + (await page.content()) + (await page.title());
  for (const value of [batch.team, batch.id])
    assert(!visible.includes(value), "Private identifier in public receipt");
  assert.equal((await page.context().cookies()).filter((c) => c.name.startsWith("steed")).length, 0);

  await page.route("**/api/v1/public/receipts/**", (route) => route.fulfill({ status: 503, json: {} }));
  await page.reload();
  await expect(page.getByRole("heading", { name: "Receipt unavailable" })).toBeVisible();
  await link(page, "Verify a file").click();
  const upload = page.getByLabel("Receipt JSON", { exact: true });
  await upload.setInputFiles(await file.path());
  await button(checks, "Verify independently").click();
  await expect(checks).toContainText("Proof valid · local rehearsal", proofTimeout);
  await button(page, "Check another receipt").click();
  await expect(button(page, "Open JSON file")).toBeFocused();
  archive.receipt.fees.paid = "50000000";
  await upload.setInputFiles({
    name: "altered.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(archive)),
  });
  await expect(page.getByRole("main").getByRole("alert")).toContainText("Invalid Steed receipt");
  await expect(button(page, "Open JSON file")).toHaveAccessibleDescription(/Invalid Steed receipt/);
  await expect(button(page, "Open JSON file")).toBeFocused();
  await expect(checks).toHaveCount(0);
  await file.delete();
}
