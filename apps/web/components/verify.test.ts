import { expect, test } from "bun:test";
import { verifyProof } from "@steed/prover/engine";
import { validBundle } from "@steed/prover/signals";
import type { Deployment } from "@steed/schema";
import { checkArchive, parseArchive, type ReceiptArchive } from "@steed/sdk/check";
import {
  AppRouterContext,
  type AppRouterInstance,
} from "next/dist/shared/lib/app-router-context.shared-runtime";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { ON } from "../lib/private-orders";
import { example, sampleDigest, sampleLink, samplePin } from "../lib/samples";
import { revisionStatus } from "./receipt-checks";
import { ImportedReceipt, importRelease, ownPage, shipmentHref, VerifyReceipt } from "./verify";

const active = { ...samplePin, epoch: "testnet-v1-" + "a".repeat(32) };
const pins = { pin: active, examplePin: samplePin };
const archive = example("clean")!.archive;

function form(pin: Deployment | null, examplePin?: Deployment) {
  const unexpected = () => {
    throw new Error("Unexpected navigation");
  };
  const router: AppRouterInstance = {
    back: unexpected,
    forward: unexpected,
    refresh: unexpected,
    push: unexpected,
    replace: unexpected,
    prefetch: unexpected,
    bfcacheId: "test",
  };
  return render(
    createElement(
      AppRouterContext.Provider,
      { value: router },
      createElement(VerifyReceipt, { pin, examplePin }),
    ),
  );
}
function result(release: ReturnType<typeof importRelease>, file: ReceiptArchive = archive) {
  return render(createElement(ImportedReceipt, { archive: file, release, select() {}, onReset() {} }));
}

test("a distinct example release is opt-in for JSON only, with one keyboard radio group", () => {
  const html = form(active, samplePin);
  const options = html.match(/<input type="radio"[^>]+>/g)!;
  expect(options).toHaveLength(2);
  expect(options[0]).toContain('value="active"');
  expect(options[0]).toContain("checked=");
  expect(options[1]).toContain('value="examples"');
  expect(options[1]).not.toContain("checked=");
  const names = options.map((tag) => tag.match(/name="([^"]+)"/)?.[1]);
  expect(names[0]).toBeTruthy();
  expect(names[0]).toBe(names[1]);
  expect(html).toContain("<legend>Release for JSON imports</legend>");
  expect(html).toContain("Links and IDs open the public receipt directly.");
  expect(html.indexOf("Open receipt")).toBeLessThan(html.indexOf("<fieldset"));
  expect(html.indexOf("</fieldset>")).toBeLessThan(html.indexOf("Open JSON file"));
  expect(html).toContain(active.epoch);
  expect(html).not.toContain(samplePin.epoch);
  const digest = Bun.SHA256.hash(JSON.stringify(active), "hex");
  expect(html).toContain(`title="${digest}"`);
  expect(html).not.toContain(sampleDigest);
  expect(html).toContain(`download="steed-deployment-${active.epoch}.json"`);
});

test("a saved file never chooses its own release, and switching back blocks checks again", () => {
  const initial = result(importRelease(pins));
  expect(initial).toContain("Active deployment · <code>" + active.epoch);
  expect(initial).toContain("This receipt does not match the selected release.");
  expect(initial).toContain("Choose the issuing release if listed.");
  expect(initial).toContain('aria-disabled="true"');
  const selected = result(importRelease(pins, "examples"));
  expect(selected).toContain("Saved Testnet examples · <code>" + samplePin.epoch);
  expect(selected).toContain("Matches release");
  expect(selected).toContain(`title="${sampleDigest}"`);
  expect(selected).toContain(`download="steed-deployment-${samplePin.epoch}.json"`);
  expect(selected).toContain('aria-disabled="false"');
  expect(selected).toContain("Check another receipt");
  expect(selected).toContain('checked="" value="examples"');
  expect(selected).not.toContain("This receipt does not match");
  for (const html of [initial, selected]) {
    expect(html).toContain("<legend>Release for this receipt</legend>");
    expect(html).toContain("Unchecked");
    expect(html).toContain("Offline check");
  }
  expect(initial).toMatch(/<input type="checkbox" disabled=""/);
  expect(selected).toContain('<input type="checkbox"/>');
  expect(result(importRelease(pins, "active"))).toEqual(initial);
});

test("local rehearsals keep their own default, and a different proof key cannot pass on epoch alone", () => {
  const local = { ...active, network: "local" as const, epoch: "local-v1-rehearsal" };
  const rehearsal = { pin: local, examplePin: samplePin };
  expect(form(local, samplePin)).toContain("Local rehearsal");
  expect(importRelease(rehearsal).pin).toBe(local);
  expect(importRelease(rehearsal, "examples").pin).toBe(samplePin);
  const differentKey = {
    ...samplePin,
    mission: { ...samplePin.mission, keyHash: "a".repeat(64) },
  };
  const release = importRelease({ pin: differentKey, examplePin: samplePin });
  expect(release.distinct).toBeTrue();
  expect(result(release)).toContain('aria-disabled="true"');
});

test("one trusted release has no chooser, even for identical copies of a manifest", () => {
  for (const copy of [undefined, structuredClone(samplePin)]) {
    const single = { pin: samplePin, examplePin: copy };
    const release = importRelease(single, "examples");
    expect(release.pin).toBe(samplePin);
    expect(release.distinct).toBeFalse();
    const input = form(samplePin, copy);
    expect(input).toContain("Open JSON file");
    expect(input).toContain("Download release manifest");
    expect(input).not.toContain('type="radio"');
    const output = result(release);
    expect(output).toContain("Trusted release · <code>" + samplePin.epoch);
    expect(output).not.toContain('type="radio"');
  }
});

test("a missing active pin cannot fall back to the examples for imported JSON", () => {
  const release = importRelease({ pin: null, examplePin: samplePin }, "examples");
  expect(release.pin).toBeNull();
  expect(release.distinct).toBeFalse();
  const html = form(null, samplePin);
  expect(html).toContain("Open receipt");
  expect(html).toContain("This host has no pinned deployment.");
  expect(html).toContain('href="/examples"');
  expect(html).toContain('href="/docs#verification"');
  expect(html).not.toContain("Open JSON file");
  expect(html).not.toContain("Paste receipt JSON");
  expect(html).not.toContain("Download release manifest");
  expect(html).not.toContain('type="radio"');
});

// A public Testnet payment from the same deployment, outside the saved gallery.
// Keep test data out of the web bundle and the archive build inputs.
async function externalFile(): Promise<ReceiptArchive> {
  const path = import.meta.dir + "/../../../examples/policy-change/fixtures/gateway-payment-2.json";
  return { format: "steed-receipt-v1", ...parseArchive(await Bun.file(path).json()) };
}
const explorer = "https://stellar.expert/explorer/testnet/tx/";

test("a matching external file links each recorded transaction without claiming confirmation", async () => {
  const file = await externalFile();
  const html = result(importRelease({ pin: samplePin }), file);
  const log = html.split("<h2>Revision history</h2>")[1]!;
  expect(log).toContain("Ledger confirmation requires a match for every revision.");
  for (const item of [file.receipt, ...file.history]) {
    expect(sampleLink(item.publicId)).toBeNull();
    expect(log).toContain(
      `href="${explorer}${item.confirmed!.hash}" target="_blank" rel="noreferrer">Revision ${item.revision}`,
    );
  }
  expect(log.match(/href="https:\/\/stellar\.expert/g)).toHaveLength(2);
  expect(html).not.toMatch(/href="\/r\/|href="\/receipts\/compare|Confirmed|Latest|Superseded/);
  expect(html).toContain("Transaction in file");
  expect(html).toContain("How to verify with the SDK");
  expect(html).toContain("Download release manifest");
  expect(html).toContain("Offline check");
  expect(html).toContain('<input type="checkbox"/>');
  expect(html).toContain('aria-disabled="false"');
});

test("unavailable history for a prior transaction keeps settlement and freshness unresolved", async () => {
  const file = await externalFile();
  const key = await Bun.file(import.meta.dir + "/../../../circuits/release/payments.vk.json").json();
  const lookups: number[] = [];
  const checked = await checkArchive(file, {
    pin: samplePin,
    proof: async (_, bundle) => validBundle(bundle) && verifyProof(bundle, key),
    settlement: async (r) => {
      lookups.push(r.revision);
      return r.revision === 2 ? { result: "confirmed", latest: 2 } : { result: "unavailable" };
    },
  });
  expect(lookups).toEqual([2, 1]);
  expect(checked).toEqual({
    source: "pinned",
    proof: "valid",
    economics: "valid",
    ledger: "unavailable",
    freshness: "unknown",
  });
  expect(revisionStatus(file.receipt, undefined, checked.freshness).value).toBe("Unknown");
});

test("an imported earlier claim is a snapshot even before Stellar reports its successor", async () => {
  const first = (await externalFile()).history[0]!;
  const html = result(importRelease({ pin: samplePin }), {
    format: "steed-receipt-v1",
    receipt: first,
    history: [],
  });
  expect(html).toContain("Balances reflect revision 1.");
  expect(html).toContain("Terms at this revision");
  expect(html).not.toMatch(
    /Why funds are held|Complete transfers before|File proof before|Latest|Superseded/,
  );
  const checked = await checkArchive(first, {
    pin: samplePin,
    settlement: async () => ({ result: "confirmed", latest: 2 }),
  });
  expect(revisionStatus(first, undefined, checked.freshness).value).toBe("Superseded");
});

test("a lone later receipt requests the complete archive and never invents links to missing revisions", async () => {
  const file = await externalFile();
  const html = result(importRelease({ pin: samplePin }), { ...file, history: [] });
  expect(html).toContain("History missing");
  expect(html).toContain("Ask the sender for the complete JSON archive.");
  expect(html).not.toContain(explorer + file.history[0]!.confirmed!.hash);
  expect(html).not.toContain("Ledger confirmation requires a match for every revision.");
  expect(html).not.toContain('href="/r/');
  expect(html).toContain(explorer + file.receipt.confirmed!.hash);
});

test("a single mismatched pin offers recovery without a misleading manifest, lookup or explorer link", async () => {
  const file = await externalFile();
  const html = result(importRelease({ pin: active }), file);
  expect(html).toContain("This receipt does not match the release on this site.");
  expect(html).toContain("Use the CLI with a matching release manifest");
  expect(html).toContain("How to verify with the CLI");
  expect(html).toContain('href="/docs#verification"');
  expect(html).toContain("Testnet lookup requires a matching release.");
  expect(html).toMatch(/<input type="checkbox" disabled=""/);
  expect(html).toContain('aria-disabled="true"');
  expect(html).not.toContain('type="radio"');
  expect(html).not.toContain(explorer);
  expect(html).not.toContain("Download release manifest");
});

test("the address of a company's own page is refused with the reason", () => {
  const site = "https://steed.test";
  expect(ownPage(`${site}/shipments/${"ab".repeat(32)}/trips/1`, site)).toContain("opens only for them");
  expect(ownPage(`${site}/board?seat=9`, site)).toContain("Ask that company for the shipment link.");
  expect(ownPage(`${site}/invite#i1.abc`, site)).toContain("This is an invitation.");
  for (const other of ["https://other.test/board", `${site}/shipment/zz`, "STEED-2026-0001", "http://"])
    expect(ownPage(other, site)).toBeNull();
});

test("a shipment link or a waybill link leads to its own page", () => {
  // The field asks in the signed words.
  expect(form(active)).toContain("Paste a shipment link, a waybill link or a receipt.");
  const site = "https://steed.test";
  const id = "ab".repeat(32);
  expect(shipmentHref(` ${site}/shipment/${id}#s1.abc `, site)).toBe(`/shipment/${id}#s1.abc`);
  // A link that lost its key still goes there. That page says what is missing.
  expect(shipmentHref(`${site}/shipment/${id}`, site)).toBe(`/shipment/${id}`);
  expect(shipmentHref(`${site}/waybill/${id}`, site)).toBe(`/waybill/${id}`);
  // The proof is after the "#".
  expect(shipmentHref(`${site}/waybill/${id}#w1.abc.def`, site)).toBe(`/waybill/${id}#w1.abc.def`);
  // The result page has no id in its address. All of its link is after the "#".
  expect(shipmentHref(`${site}/result#r1.abc`, site)).toBe(ON.result ? "/result#r1.abc" : null);
  expect(shipmentHref(`${site}/result`, site)).toBe(ON.result ? "/result" : null);
  for (const other of [
    `https://other.test/shipment/${id}#s1.abc`,
    "https://other.test/result#r1.abc",
    `${site}/result/${id}`,
    `${site}/results#r1.abc`,
    `${site}/shipments/${id}`,
    `${site}/shipment/zz`,
    `${site}/r/${id}`,
    "javascript:alert(1)",
    id,
    "",
  ])
    expect(shipmentHref(other, site)).toBeNull();
});
