import assert from "node:assert/strict";
import { expect, type Locator, type Page, type Route } from "@playwright/test";
import type { Desk } from "./host";

export const button = (root: Page | Locator, name: string | RegExp) =>
  root.getByRole("button", { name, exact: typeof name === "string" });
export const link = (root: Page | Locator, name: string) =>
  root.getByRole("link", { name, exact: true });
export const panel = (page: Page, name: string) => page.getByRole("dialog", { name, exact: true });
export const accountMenu = (page: Page) => button(page, /^Account and access, (Account|Guest)$/);
export const timeline = "Simulated flight time";
export const duplicate = "Invoice row 04, payment 03, duplicate, 0 XLM fee";
export const original = "Invoice row 03, payment 03, 1 XLM fee";
export const shared = "Inspect transfer 03, 10 XLM, linked to rows 03 and 04";

// A native select, slider or form can change before React handles events. Hold
// the local app scripts and check the actual server-rendered controls first.
export async function openWithDelayedScripts(page: Page, path: string, ...controls: Locator[]) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const scripts = /\/_next\/static\/.*\.js(?:\?.*)?$/;
  const hold = async (route: Route) => {
    await gate;
    await route.fallback();
  };
  await page.route(scripts, hold);
  try {
    await page.goto(path, { waitUntil: "commit" });
    for (const control of controls) await expect(control).toBeDisabled();
  } finally {
    release();
    // Let each paused request fall back through the context's network guard
    // before removing this handler. Removing it mid-request can dispatch twice.
    await page.waitForLoadState("load");
    await page.unroute(scripts, hold);
  }
  for (const control of controls) await expect(control).toBeEnabled();
}

export async function dismiss(page: Page) {
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

export async function fits(control: Locator) {
  await expect(control).toBeVisible();
  await control.scrollIntoViewIfNeeded();
  // The drawer can be visible one frame before it slides into the viewport.
  await expect(control).toBeInViewport({ ratio: 0.99 });
  const accessible = await control.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const width = document.documentElement.clientWidth;
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return (
      rect.left >= -1 &&
      rect.right <= width + 1 &&
      document.documentElement.scrollWidth <= width + 1 &&
      !!hit &&
      node.contains(hit)
    );
  });
  assert(accessible, `A critical control is clipped or obscured: ${control}`);
}

// The terms can scroll. The action that accepts them must be on screen before anyone does.
async function pinned(page: Page, control: Locator) {
  const { width, height } = page.viewportSize()!;
  for (const [w, h] of [
    [1440, 900],
    [1440, 780],
    [844, 390],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width: w, height: h });
    await expect(control).toBeInViewport({ ratio: 0.99 });
  }
  await page.setViewportSize({ width, height });
}

async function widths(page: Page, ...controls: Locator[]) {
  for (const width of [1920, 1440, 1280, 768, 640, 390, 360]) {
    await page.setViewportSize({ width, height: width < 768 ? 800 : 920 });
    for (const control of controls) await fits(control);
  }
}

export async function layout(page: Page, desk: Desk) {
  await page.setViewportSize({ width: 390, height: 844 });
  const account = accountMenu(page);
  const menu = button(page, "Open navigation");
  await openWithDelayedScripts(page, "/app", account, menu);
  await menu.tap();
  await expect(panel(page, "Navigate")).toBeVisible();
  await dismiss(page);
  await expect(page.getByText("Local rehearsal", { exact: true })).toBeVisible();
  const dispatch = link(page, "Dispatch a drone");
  const pay = link(page, "Run payment agent");
  await widths(page, dispatch, pay, account);
  await button(page, "Inspect 3D model of Bay delivery").tap();
  await expect(page.getByRole("dialog")).toContainText("3D unavailable. Showing a still image.");
  await dismiss(page);
  await account.focus();
  await page.keyboard.press("Enter");
  const access = panel(page, "Account access");
  await expect(access).toContainText("local rehearsal");
  await expect(button(access, "Create a passkey")).toBeDisabled();
  await expect(button(access, "Continue as guest")).toBeEnabled();
  await dismiss(page);
  await expect(account).toBeFocused();
  await dispatch.tap();
  const review = button(page, "Review and dispatch");
  await widths(page, review);
  await review.tap();
  const terms = panel(page, "Review flight terms");
  await expect(terms).toContainText("100 XLM");
  await expect(terms).toContainText("No Testnet funds move");
  await pinned(page, button(terms, "Fund and dispatch"));
  await fits(button(terms, "Fund and dispatch"));
  await dismiss(page);
  await page.goto("/app");
  await expect(page.getByText("Local rehearsal", { exact: true })).toBeVisible();
  await pay.tap();
  await widths(page, button(page, "Review mandate"), button(page, "List"));
  await button(page, "Review mandate").tap();
  const mandate = panel(page, "Review payment mandate");
  await expect(mandate).toContainText("44 XLM");
  await pinned(page, button(mandate, "Fund and run agent"));
  await fits(button(mandate, "Fund and run agent"));
  await dismiss(page);
  await button(page, "List").tap();
  await expect(button(page, duplicate)).toBeVisible();
  assert.equal(desk.writes.length, 0, "Visiting, reviewing or inspecting a route caused a write");
}

export async function inspectFlight(page: Page, desk: Desk) {
  const before = desk.writes.length;
  await page.goto("/missions");
  const slider = page.getByRole("slider", { name: timeline });
  await expect(button(page, "Review and dispatch")).toBeEnabled();
  await expect(slider).toHaveAttribute("aria-valuetext", /05:00\. Point 11 of 16, outside corridor/);
  await slider.press("ArrowLeft");
  await expect(slider).toHaveAttribute("aria-valuetext", /Point 10 of 16, inside corridor/);
  await slider.press("ArrowRight");
  await slider.press("Enter");
  const evidence = panel(page, "Flight evidence");
  await expect(evidence).toContainText("25 m beyond the allowance");
  const samples = evidence.getByRole("table", { name: "Flight positions and corridor offsets" });
  await expect(samples.getByRole("button")).toHaveCount(16);
  await button(samples, /Review sample 10 at/).press("Enter");
  await expect(evidence).toContainText("inside the 50 m allowance");
  await button(samples, /Review sample 11 at 05:00, outside corridor/).press("Enter");
  await expect(evidence).toContainText("75.0 m");
  await dismiss(page);
  await button(page, "Zoom in").press("Enter");
  await expect(page.getByText("Map zoom 1.5 times")).toHaveCount(1);
  await button(page, "Fit route").press("Enter");
  await button(page, /^Map data/).click();
  const map = panel(page, "San Francisco Bay");
  await expect(map).toContainText("FAA Class Airspace");
  await expect(map).toContainText("UTC");
  await expect(map.getByRole("checkbox", { name: "Flat projection" })).toBeChecked();
  await dismiss(page);
  await button(page, "Stay inside").press("Enter");
  await button(page, "Focus on point 11").press("Enter");
  await expect(slider).toHaveAttribute("aria-valuetext", /05:00\. Point 11 of 16, inside corridor/);
  await slider.press("Space");
  await expect(button(page, "Pause playback")).toBeVisible();
  await slider.press("Space");
  await expect(button(page, "Play flight")).toBeVisible();
  assert.equal(before, desk.writes.length, "Playback or route preview changed the ledger");
}

export async function invoice(page: Page) {
  const graph = page.getByRole("region", { name: "Compare invoice lines and confirmed payments" });
  await button(graph, original).press("Enter");
  await expect(button(graph, shared)).toHaveAttribute("aria-pressed", "true");
  await button(graph, duplicate).press("Enter");
  await expect(button(graph, shared)).toHaveAttribute("aria-pressed", "true");
  await expect(graph).toContainText("Recipient 04 is still owed 10 XLM");
  await button(graph, "List").press("Enter");
  await expect(button(graph, duplicate)).toHaveAttribute("aria-pressed", "true");
  await button(graph, original).press("Enter");
  await button(graph, "Graph").press("Enter");
  await expect(button(graph, original)).toHaveAttribute("aria-pressed", "true");
}
