import { expect, test } from "bun:test";
import type { Deployment } from "@steed/schema";
import {
  AppRouterContext,
  type AppRouterInstance,
} from "next/dist/shared/lib/app-router-context.shared-runtime";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { example, samplePin } from "../lib/samples";
import { ImportedReceipt, importRelease, VerifyReceipt } from "./verify";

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
function result(release: ReturnType<typeof importRelease>) {
  return render(createElement(ImportedReceipt, { archive, release, select() {}, onReset() {} }));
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
});

test("a saved file never chooses its own release, and switching back blocks checks again", () => {
  const initial = result(importRelease(pins));
  expect(initial).toContain("Active deployment · <code>" + active.epoch);
  expect(initial).toContain("This receipt does not match the selected release.");
  expect(initial).toContain('aria-disabled="true"');
  const selected = result(importRelease(pins, "examples"));
  expect(selected).toContain("Saved Testnet examples · <code>" + samplePin.epoch);
  expect(selected).toContain("Matches release");
  expect(selected).toContain('aria-disabled="false"');
  expect(selected).toContain("Check another receipt");
  expect(selected).toContain('checked="" value="examples"');
  expect(selected).not.toContain("This receipt does not match");
  for (const html of [initial, selected]) {
    expect(html).toContain("<legend>Release for this receipt</legend>");
    expect(html).toContain("Unchecked");
    expect(html).toContain("Offline check");
    expect(html.match(/<input type="checkbox"[^>]*>/g)).toEqual(['<input type="checkbox"/>']);
  }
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
