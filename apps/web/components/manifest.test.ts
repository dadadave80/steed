import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { type Deployment, deployment } from "@steed/schema";
import { parseArchive } from "@steed/sdk/check";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import Guide from "../app/docs/page";
import { sampleDigest, samplePin } from "../lib/samples";
import { DownloadPin, ManifestDigest } from "./guide-tools";
import { Statement } from "./receipt";

const root = resolve(import.meta.dir, "../../..");
const other = { ...samplePin, epoch: `testnet-v1-${"a".repeat(32)}` };

function bytes(html: string) {
  const links = [...html.matchAll(/href="data:application\/json;charset=utf-8,([^"]+)"/g)];
  expect(links).toHaveLength(1);
  return decodeURIComponent(links[0]![1]!);
}

test("download bytes and displayed digest match the independent pin across JSON formatting", () => {
  const reversed = (obj: object) => Object.fromEntries(Object.entries(obj).reverse());
  const reordered = JSON.parse(
    JSON.stringify({ ...reversed(samplePin), payments: reversed(samplePin.payments) }, null, 2),
  );
  for (const pin of [samplePin, reordered, other] as Deployment[]) {
    const html = render(createElement(DownloadPin, { pin }));
    const body = bytes(html);
    const expected = Bun.SHA256.hash(JSON.stringify(deployment.parse(pin)), "hex");
    expect(html).toContain(`download="steed-deployment-${pin.epoch}.json"`);
    expect(Bun.SHA256.hash(body, "hex")).toBe(expected);
    expect(render(createElement(ManifestDigest, { pin }))).toContain(`title="${expected}"`);
    if (pin === other) expect(expected).not.toBe(sampleDigest);
    else expect(expected).toBe(sampleDigest);
  }
});

test("a live or imported receipt never offers a different deployment as its own", async () => {
  const path = resolve(root, "examples/policy-change/fixtures/gateway-payment-2.json");
  const archive = { format: "steed-receipt-v1" as const, ...parseArchive(await Bun.file(path).json()) };
  for (const imported of [false, true]) {
    const show = (pin: Deployment | null) =>
      render(createElement(Statement, { archive, pin, imported }));
    const matching = show(samplePin);
    expect(Bun.SHA256.hash(bytes(matching), "hex")).toBe(sampleDigest);
    expect(matching).toContain(`title="${sampleDigest}"`);
    for (const pin of [other, null]) {
      const html = show(pin);
      expect(html).not.toContain("Download release manifest");
      expect(html).not.toContain("Manifest SHA-256");
      expect(html).not.toContain("data:application/json");
      expect(html).toContain('aria-disabled="true"');
      expect(html).toContain("Download JSON");
    }
  }
});

test("the guide labels the example pin and the displayed Bun command checks an independent digest", () => {
  const html = render(createElement(Guide));
  expect(html).toContain("Saved Testnet deployment");
  expect(html).toContain("Download example manifest");
  expect(Bun.SHA256.hash(bytes(html), "hex")).toBe(sampleDigest);
  const recipe = html
    .match(/<pre><code>(PIN=[^<]+)<\/code>/)![1]!
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
  const script = recipe.match(
    /bun --no-env-file --no-install -e '([^']+)' "\$PIN" "\$EXPECTED" &&/,
  )![1]!;
  const run = (expected: string) =>
    Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "--no-install",
        "-e",
        script,
        "apps/web/lib/samples/deployment.json",
        expected,
      ],
      { cwd: root, env: {}, stdout: "pipe", stderr: "pipe" },
    );
  const ok = run(sampleDigest);
  expect(ok.exitCode).toBe(0);
  expect(ok.stdout.toString()).toContain(sampleDigest);
  const wrong = run("0".repeat(64));
  expect(wrong.exitCode).not.toBe(0);
  expect(wrong.stderr.toString()).toContain("Deployment digest mismatch");
});
