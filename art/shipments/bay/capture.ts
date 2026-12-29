// Draws the two bay pictures from packages/bay-scene. Needs Playwright's Chromium and cwebp.
// Run it as: bun art/shipments/bay/capture.ts <output folder>
// Then: cwebp -q 70 -resize 2976 1020 bay-wide.png -o bay-wide.webp
//       cwebp -q 70 -resize 1350 1350 bay-tall.png -o bay-tall.webp
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";

const out = resolve(process.argv[2] ?? ".");
const assets = resolve(import.meta.dir, "../../../packages/bay-scene/assets");
// three is installed for bay-scene only, so map.ts takes the copy that package uses.
const scene = resolve(assets, "..");
const bundle = await Bun.build({
  entrypoints: [join(import.meta.dir, "map.ts")],
  target: "browser",
  plugins: [
    {
      name: "three",
      setup(build) {
        build.onResolve({ filter: /^three$/ }, () => ({ path: Bun.resolveSync("three", scene) }));
      },
    },
  ],
});
const script = await bundle.outputs[0].text();
const server = Bun.serve({
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/")
      return new Response('<!doctype html><body><script type="module" src="/map.js"></script>', {
        headers: { "content-type": "text/html" },
      });
    if (path === "/map.js")
      return new Response(script, { headers: { "content-type": "text/javascript" } });
    if (path === "/ortho.jpg" || path === "/relief.png") return new Response(Bun.file(assets + path));
    return new Response(null, { status: 404 });
  },
});
const browser = await chromium.launch({
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-webgl", "--ignore-gpu-blocklist"],
});
const sizes = {
  "bay-wide": { w: 1440, h: 640, view: 600, left: 620, right: 420, top: 150, bottom: 60, dpr: 1.6 },
  "bay-tall": { w: 390, h: 520, view: 700, left: 180, right: 180, top: 170, bottom: 60, dpr: 2.4 },
};
for (const [name, size] of Object.entries(sizes)) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  page.on("pageerror", (error) => console.error(error.message));
  await page.goto(server.url.href);
  await page.waitForFunction("window.draw");
  const { url, points } = await page.evaluate(
    (o) =>
      (window as unknown as { draw(o: unknown): Promise<{ url: string; points: number[][] }> }).draw(o),
    size,
  );
  await Bun.write(join(out, `${name}.png`), Buffer.from(url.split(",")[1], "base64"));
  console.log(name, JSON.stringify(points.map((p) => p.map((n) => Math.round(n)))));
  await page.close();
}
await browser.close();
server.stop();
