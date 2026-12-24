import assert from "node:assert/strict";
import { resolve } from "node:path";
import type { Browser } from "@playwright/test";

export async function walletBundle() {
  const accounts = resolve(import.meta.dir, "../../../packages/accounts");
  const buffer = Bun.resolveSync("buffer/", accounts);
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "wallet-case.ts")],
    target: "browser",
    format: "iife",
    plugins: [
      {
        name: "browser-buffer",
        setup(builder) {
          // Bun's native Buffer accepts a Uint8Array argument to equals(). The app's npm Buffer doesn't.
          builder.onResolve({ filter: /^(node:)?buffer$/ }, () => ({ path: buffer }));
        },
      },
    ],
  });
  if (!build.success) throw new AggregateError(build.logs, "Wallet fixture did not bundle");
  assert.equal(build.outputs.length, 1);
  return build.outputs[0]!.text();
}

export async function walletRegression(browser: Browser) {
  const source = await walletBundle();
  const page = await browser.newPage({ serviceWorkers: "block" });
  try {
    assert.equal(page.url(), "about:blank");
    const requests: string[] = [];
    await page.route("**/*", (route) => {
      requests.push(route.request().method());
      return route.abort("internetdisconnected");
    });
    await page.addScriptTag({ content: source });
    const result = await page.evaluate(() =>
      (globalThis as typeof globalThis & typeof import("./wallet-case")).walletCase(),
    );
    assert.deepEqual(requests, []);
    assert.deepEqual(result, { original: "verified", changed: "SCOPE", prompts: 2 });
    console.info(
      "Browser wallet accepted the approved Testnet invocation and rejected a changed agreement.",
    );
  } finally {
    await page.close();
  }
}
