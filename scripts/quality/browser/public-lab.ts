import assert from "node:assert/strict";
import { expect, type Page } from "@playwright/test";
import { type Kind, proofBundle } from "@steed/schema";
import { samplePin } from "../../../apps/web/lib/samples";
import { proofAdapter } from "../../../examples/verify-receipt/proof";
import { button, fits, link, openWithDelayedScripts } from "./controls";

export async function proofLab(page: Page) {
  const verifier = await proofAdapter(samplePin);
  const result = page.getByRole("region", { name: "Projected fee" });
  const save = button(result, "Save lab proof");
  const generate = button(result, "Generate & check proof");
  async function prove(policy: Kind, outcome: number, altered: number, fee: number, changed: number) {
    const cap = policy === "mission" ? 100 : 4;
    await expect(result.locator(".lab-output")).toHaveText(`${fee} of ${cap} XLM`);
    await expect(result.locator(".lab-split span")).toHaveText([`${fee} earned`, `${cap - fee} held`]);
    await expect(save).toHaveCount(0);
    await expect(result.getByRole("status")).toHaveCount(0);
    await fits(generate);
    await generate.click();
    await expect(result.getByRole("status")).toContainText(
      `The verifier accepted ${fee} XLM and rejected the same proof with the outcome changed to ${changed} XLM.`,
      { timeout: 45000 },
    );
    await expect(result.getByRole("status")).toContainText("Proof verified");
    await fits(save);
    const [download] = await Promise.all([page.waitForEvent("download"), save.click()]);
    try {
      const file = await Bun.file(await download.path()).json();
      const bundle = proofBundle.parse(file.bundle);
      assert.deepEqual(file, { format: "steed-lab-proof-v1", synthetic: true, bundle });
      assert.equal(bundle.policy, policy);
      assert.equal(bundle.publicSignals[0], String(outcome));
      // Re-check the downloaded artifact independently of the app's result text.
      const key = samplePin[policy].keyHash;
      assert(await verifier.check(policy, bundle, key));
      bundle.publicSignals[0] = String(altered);
      assert.equal(await verifier.check(policy, bundle, key), false);
    } finally {
      await download.delete();
    }
  }
  const distance = page.getByRole("slider", { name: "Distance at sample 11" });
  await openWithDelayedScripts(page, "/lab", distance, button(page, "50 m"), generate);
  await expect(distance).toHaveAttribute("aria-valuetext", "51 metres");
  await button(page, "50 m").click();
  await expect(distance).toHaveValue("50");
  await expect(distance).toHaveAttribute("aria-valuetext", "50 metres");
  await expect(link(page, "Saved delivery")).toHaveAttribute("href", "/examples/clean");
  await prove("mission", 1, 0, 100, 75);
  await distance.press("ArrowRight");
  await expect(distance).toHaveValue("51");
  await expect(distance).toHaveAttribute("aria-valuetext", "51 metres");
  await expect(link(page, "Saved delivery")).toHaveAttribute("href", "/examples/delivery?revision=1");
  await prove("mission", 0, 1, 75, 100);
  await link(page.getByRole("navigation", { name: "Lab experiment" }), "Payments").click();
  const ticket = button(page, /^Ticket 04/);
  await expect(ticket).toBeEnabled();
  await openWithDelayedScripts(page, "/lab?case=payments", ticket, generate);
  await expect(ticket).toHaveAttribute("aria-pressed", "false");
  await expect(link(page, "Saved payment")).toHaveAttribute("href", "/examples/payments?revision=1");
  await prove("payments", 3, 4, 3, 4);
  await ticket.click();
  await expect(ticket).toHaveAttribute("aria-pressed", "true");
  await expect(link(page, "Saved payment")).toHaveAttribute("href", "/examples/payments");
  await prove("payments", 4, 3, 4, 3);
}
