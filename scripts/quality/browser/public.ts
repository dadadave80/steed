import assert from "node:assert/strict";
import { expect, type Page } from "@playwright/test";
import { example } from "../../../apps/web/lib/samples";
import report from "../../../examples/dispatch-budget/report.json";
import { button, fits, link, openWithDelayedScripts } from "./controls";
import { refunds, snapshotLedger, testnetRead } from "./testnet-read";

const explorer = "https://stellar.expert/explorer/testnet/tx/";
async function checkTouchTargets(page: Page) {
  for (const select of await page.getByRole("combobox").all()) {
    const bounds = await select.boundingBox();
    assert(bounds && bounds.height >= 44, "A native select is too small to tap reliably");
  }
}

const frames = [
  // Label, balance, authority left, escrow, stipends paid, fees paid, withdrawn.
  ["Create budget", 0, 0, 0, 0, 0, 0],
  ["Deposit", 144, 0, 0, 0, 0, 0],
  ["Authorize jobs", 144, 100, 0, 0, 0, 0],
  ["Fund payments", 100, 56, 44, 0, 0, 0],
  ["Pay a ticket", 100, 56, 34, 10, 0, 0],
  ["Pay the operator", 100, 56, 33, 10, 1, 0],
  ["Stop work", 100, 56, 33, 10, 1, 0],
  ["Return the remainder", 133, 56, 0, 10, 1, 0],
  ["Cancel future jobs", 133, 0, 0, 10, 1, 0],
  ["Withdraw balance", 0, 0, 0, 10, 1, 133],
] as const;

async function budgetTimeline(page: Page, touch: boolean) {
  const history = page.getByRole("region", { name: "Recorded Testnet actions" });
  const position = page.getByRole("region", { name: "Balances after this transaction" });
  const dropdown = history.getByRole("combobox", { name: "Testnet transaction" });
  const steps = history.getByRole("button");
  const previous = button(position, "Previous transaction");
  const next = button(position, "Next transaction");
  const heading = position.getByRole("heading");
  await openWithDelayedScripts(
    page,
    "/budgets",
    touch ? dropdown : steps.first(),
    previous,
    next,
    button(page, "Check current state"),
  );
  if (touch) await checkTouchTargets(page);
  await expect(heading).toHaveText("Return the remainder");
  await expect(position).toContainText("A 100 XLM flight exceeded the remaining 56 XLM");
  await expect(position).toContainText("100 XLM cap − 44 XLM committed = 56 XLM remaining");
  await expect(touch ? dropdown.locator("option") : steps).toHaveCount(frames.length);
  await fits(touch ? dropdown : steps.first());
  for (const [i, [label, balance, remaining, escrow, paid, fees, withdrawn]] of frames.entries()) {
    if (touch) {
      await dropdown.selectOption(String(i));
      await expect(dropdown).toHaveValue(String(i));
    } else {
      await steps.nth(i).click();
      await expect(steps.nth(i)).toHaveAttribute("aria-current", "step");
    }
    await expect(heading).toHaveText(label);
    await expect(position).toContainText(`Step ${i + 1} of 10`);
    await expect(position.locator(".budget-measures strong")).toHaveText([
      `${balance} XLM`,
      `${remaining} XLM`,
    ]);
    const funds = [balance, escrow, paid, fees, withdrawn];
    const labels = ["In budget", "In escrow", "Stipends paid", "Fees paid", "Withdrawn"];
    await expect(position.locator("dt")).toHaveText(labels.filter((_, j) => funds[j]));
    await expect(position.locator("dd")).toHaveText(funds.filter(Boolean).map((n) => `${n} XLM`));
    const transaction = report.transactions[i]!;
    await expect(position.locator("code")).toHaveText(transaction.method);
    await expect(position.getByRole("link", { name: `Ledger ${transaction.ledger}` })).toHaveAttribute(
      "href",
      explorer + transaction.hash,
    );
    if (i === 0) await expect(previous).toBeDisabled();
  }
  await expect(next).toBeDisabled();
  await previous.click();
  await expect(heading).toHaveText("Cancel future jobs");
  await next.click();
  await expect(heading).toHaveText("Withdraw balance");
  const denials = page.locator(".budget-proof dl").first();
  await expect(denials.locator("dt")).toHaveText(report.controls.map((c) => c.name));
  await expect(denials.locator("dd")).toHaveText(report.controls.map((c) => `Code ${c.code}`));
}

async function offlineRpc(page: Page) {
  const replay = {
    calls: [] as string[],
    failures: [] as unknown[],
    mode: "idle" as "idle" | "read" | "outage" | "mismatch" | "forgotten" | "verify",
  };
  await page.route(/^https:\/\/soroban-testnet\.stellar\.org\/?$/, async (route) => {
    const request = route.request();
    const headers = {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "POST, OPTIONS",
      "access-control-allow-headers": request.headers()["access-control-request-headers"] ?? "*",
    };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    try {
      assert.equal(request.method(), "POST");
      const body = request.postDataJSON();
      const { id, method } = body;
      replay.calls.push(method);
      assert.notEqual(replay.mode, "idle", "RPC without user action");
      const { mode } = replay;
      const historical = method === "getEvents" || method === "getTransaction";
      if (historical && !(mode === "forgotten" && method === "getTransaction"))
        assert(mode === "verify" || mode === "mismatch", "Unexpected historical lookup");
      const result = testnetRead(body, mode === "mismatch" || mode === "forgotten" ? mode : undefined);
      const payload =
        replay.mode === "outage" ? { error: { code: -32603, message: "Offline" } } : { result };
      return route.fulfill({ headers, json: { jsonrpc: "2.0", id, ...payload } });
    } catch (error) {
      replay.failures.push(error);
      return route.abort("internetdisconnected");
    }
  });
  return replay;
}

async function feeCopy(page: Page) {
  const section = page.locator("#fee-check");
  const check = button(section, "Check the copy");
  const output = section.locator(".fee-outcome");
  await page.goto("/verify#fee-check");
  await expect(check).toBeEnabled();
  for (const [name, earned, total] of [
    ["Bay delivery", 75, 100],
    ["Stipend payments", 3, 4],
  ] as const) {
    await section.getByRole("radio", { name }).check();
    await check.click();
    await expect(output).toContainText("Copy rejected");
    await expect(output).toContainText(`allows ${earned} XLM. Your copy says ${total} XLM.`);
    // Visibility is the behavior being tested. No scroll helper before this assertion.
    await expect(output).toBeInViewport({ ratio: 0.99 });
    await button(section, "Use original fee").click();
    await check.click();
    await expect(output).toContainText("Copy matches");
    await expect(output).toBeInViewport({ ratio: 0.99 });
  }
}

export async function publicPages(page: Page, touch: boolean) {
  const rpc = await offlineRpc(page);
  await feeCopy(page);
  assert.equal(rpc.calls.length, 0, "A local fee comparison must not contact Stellar");
  const id = page.getByRole("textbox", { name: "Public link or receipt ID" });
  const path = "/examples/delivery?revision=1#transactions";
  await id.fill("https://foreign.invalid" + path);
  await button(page, "Open receipt").click();
  await expect(id).toBeFocused();
  await expect(id).toHaveAccessibleDescription(/from this Steed site/);
  await expect(page.locator("form").filter({ has: id }).getByRole("alert")).toBeInViewport();
  await id.fill(new URL(path, page.url()).href);
  assert.deepEqual(rpc.calls, [], "Pasting a receipt link must not trigger a ledger read");
  rpc.mode = "forgotten";
  await button(page, "Open receipt").click();
  await expect(page.locator("#transactions")).toBeInViewport();
  assert.equal(new URL(page.url()).hash, "#transactions");
  // Opening a public example checks supersession and settlement once. Wait for both before
  // navigating so an unloaded receipt cannot race the next page's network guard.
  await expect(
    page.getByText("Stellar lists revision 2. The amounts below are historical."),
  ).toBeVisible();
  const checks = page.getByRole("region", { name: "Settlement checks" });
  await expect(checks).toContainText("Proof valid · matches contract record, hash not checked", {
    timeout: 45000,
  });
  await expect(checks).toContainText("so its hash was not checked");
  await expect(checks).toContainText("Superseded");
  await expect(checks).not.toContainText(/confirmed/i);
  await expect(checks.locator(":focus")).toHaveCount(0);
  assert.deepEqual(rpc.calls.toSorted(), [
    "getLedgerEntries",
    "getLedgerEntries",
    "getNetwork",
    "getNetwork",
    "getTransaction",
  ]);
  rpc.mode = "outage";
  await button(checks, "Verify again").click();
  await expect(checks).toContainText("Proof valid · ledger unavailable", { timeout: 45000 });
  await expect(checks).not.toContainText("Matches contract record");
  const afterReceipt = rpc.calls.length;
  rpc.mode = "idle";
  await budgetTimeline(page, touch);
  assert.equal(rpc.calls.length, afterReceipt, "Viewing the timeline must not contact Stellar");
  const check = button(page, "Check current state");
  const answer = page.locator(".budget-check").getByRole("status");
  await fits(check);
  rpc.mode = "read";
  await check.click();
  await expect(answer).toHaveText(`The saved final state matches ledger ${snapshotLedger}.`);
  rpc.mode = "outage";
  await check.click();
  await expect(answer).toHaveText(
    "Couldn’t confirm the current state. The saved run remains available.",
  );
  await expect(page.getByRole("heading", { name: "Withdraw balance" })).toBeVisible();

  const status = page.getByRole("region", { name: "Refund status" });
  const selected = page.getByRole("combobox", { name: "Testnet example" });
  const read = button(page, "Read Stellar");
  const error = page.locator(".direct-form").getByRole("alert");
  const confirm = button(status, "Verify the refund");
  for (const [key, fees, principal] of refunds) {
    rpc.mode = "idle";
    const receipt = example(key)!.archive.receipt;
    const { id, sponsor } = receipt.agreement;
    const path = `/recover?example=${key}`;
    if (key === "delivery") await openWithDelayedScripts(page, path, selected, read);
    else await page.goto(path);
    await expect(read).toBeEnabled();
    await expect(page.getByRole("combobox", { name: "Agreement source" })).toHaveValue("saved");
    await expect(selected).toHaveValue(id);
    if (touch) await checkTouchTargets(page);
    await expect(link(page, "View the saved receipt")).toHaveAttribute("href", `/examples/${key}`);
    await expect(status).toContainText("Where does a refund go?");
    await fits(read);
    rpc.mode = "read";
    await read.click();
    await expect(status.getByRole("heading")).toHaveText("Funds returned");
    await expect(page).toHaveURL(path);
    await expect(status.locator(".direct-amount")).toHaveText(`${fees + principal} XLM`);
    await expect(status.locator("dt")).toHaveText([
      "Fees returned",
      "Principal returned",
      "Filing deadline",
      "Fixed sponsor",
      "Agreement",
    ]);
    await expect(status.locator("dd")).toHaveText([
      `${fees} XLM`,
      `${principal} XLM`,
      /\S/,
      sponsor,
      id,
    ]);
    await expect(button(page, /Connect Varial|Review refund/)).toHaveCount(0);
    await fits(confirm);
    if (key === "delivery") {
      rpc.mode = "mismatch";
      await confirm.click();
      await expect(error).toContainText("Stellar couldn’t confirm the historical transfer");
      await expect(status).not.toContainText("Transfer verified");
    }
    rpc.mode = "verify";
    const before: number = rpc.calls.length;
    await confirm.click();
    await expect(status).toContainText("Transfer verified");
    await expect(status.getByRole("link")).toHaveAttribute("href", explorer + receipt.confirmed!.hash);
    await expect(error).toHaveCount(0);
    assert.deepEqual(
      rpc.calls.slice(before).filter((method) => method === "getEvents" || method === "getTransaction"),
      ["getEvents", "getTransaction"],
    );
    rpc.mode = "idle";
    const another = key === "delivery" ? "missing-handoff" : "delivery";
    await selected.selectOption(example(another)!.archive.receipt.agreement.id);
    await expect(status).toContainText("Where does a refund go?");
    await expect(status.getByRole("link")).toHaveCount(0);
  }
  assert.deepEqual(rpc.failures, []);
}
