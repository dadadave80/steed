// Takes the still pictures of Home's map, for a browser that cannot draw it. Needs Playwright's Chromium with a real
// graphics card, cwebp, and Steed running at the address given.
// Run it as: bun art/shipments/home-still.ts http://127.0.0.1:3000
import { resolve } from "node:path";
import { chromium } from "@playwright/test";

const [site = "http://127.0.0.1:3000"] = process.argv.slice(2);
const folder = resolve(import.meta.dir, "../../apps/web/public/ship");
const browser = await chromium.launch({
  channel: "chromium",
  args: ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"],
});
for (const colorScheme of ["light", "dark"] as const)
  for (const [name, width, height, deviceScaleFactor] of [
    [`bay-${colorScheme}`, 1440, 900, 1.6],
    [`bay-${colorScheme}-phone`, 390, 844, 2.4],
  ] as const) {
    const page = await browser.newPage({
      ...{ viewport: { width, height }, colorScheme, deviceScaleFactor },
      reducedMotion: "reduce",
    });
    await page.goto(site);
    await page.locator('.home-map[data-state="on"]').waitFor();
    await page.addStyleTag({
      content:
        ".ship .top, .home-words, .home-act, .home-key, .home-map figcaption { visibility: hidden } nextjs-portal { display: none }",
    });
    await page.waitForTimeout(800);
    const png = await page.locator(".home-map canvas").screenshot();
    await Bun.$`cwebp -quiet -q 82 -o ${folder}/${name}.webp -- - < ${png}`;
    await page.close();
  }
await browser.close();
