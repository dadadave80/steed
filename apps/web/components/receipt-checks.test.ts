import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { example, samplePin } from "../lib/samples";
import { Statement } from "./receipt";
import { ledgerStatus, revisionStatus, startsAlone } from "./receipt-checks";

const { archive, head } = example("payments", "1")!;
const first = archive.receipt;
const same = { source: "host", revision: first.revision } as const;
const next = { source: "host", revision: head.revision } as const;

test("a polled host update supersedes an older latest verdict until Stellar confirms freshness", () => {
  expect(revisionStatus(first, same)).toEqual({ value: "Unchecked", tone: "plain" });
  expect(revisionStatus(first, same, "latest")).toEqual({ value: "Latest", tone: "green" });
  const stale = revisionStatus(first, next, "latest");
  expect(stale.value).toBe("Newer on host");
  expect(stale.tone).toBe("orange");
  expect(stale.guidance).toContain("last Stellar check");
  expect(stale.guidance).toContain("Verify again");
  expect(revisionStatus(first, next, "unknown").value).toBe("Newer on host");
  for (const report of [next, same, undefined]) {
    expect(revisionStatus(first, report, "historical")).toEqual({ value: "Superseded", tone: "orange" });
  }
});

test("the live head and a saved successor have distinct sources without implying ledger confirmation", () => {
  const live = render(createElement(Statement, { archive, head, pin: samplePin }));
  const saved = render(
    createElement(Statement, {
      archive,
      head,
      pin: samplePin,
      samplePath: "/examples/payments",
      imported: true,
    }),
  );
  expect(live).toContain("The host lists this as a historical receipt.");
  expect(live).toContain("Newer on host");
  expect(live).toContain('href="/r/' + head.publicId + '"');
  expect(saved).toContain("Newer in archive");
  expect(saved).toContain('href="/examples/payments"');
  expect(saved).not.toContain("Newer on host");
  for (const html of [live, saved]) {
    expect(html).toContain("See revision 2");
    expect(html).toContain("Verify independently");
    expect(html).not.toContain("Latest");
    expect(html).not.toContain("Confirmed");
  }
});

test("an offline file cannot assert a current revision, and a rehearsal uses only its host", () => {
  const file = render(createElement(Statement, { archive, pin: samplePin, imported: true }));
  expect(file).toContain("Offline check");
  expect(file).not.toContain("Latest");
  expect(file).not.toContain("Newer");
  expect(revisionStatus(first, undefined, "unknown")).toEqual({ value: "Unknown", tone: "plain" });
  const local = {
    ...first,
    agreement: { ...first.agreement, network: "local" as const },
    confirmed: null,
  };
  expect(revisionStatus(local, undefined).value).toBe("Unknown");
  expect(revisionStatus(local, same).value).toBe("Latest in host");
  expect(revisionStatus(local, next)).toEqual({ value: "Superseded", tone: "orange" });
});

test("a failed refresh cannot present a cached revision as current", () => {
  const local = {
    ...first,
    agreement: { ...first.agreement, network: "local" as const },
    confirmed: null,
  };
  expect(revisionStatus(local, same, undefined, true).value).toBe("Unknown");
  expect(revisionStatus(local, same, undefined, true).tone).toBe("orange");
  expect(revisionStatus(local, next, undefined, true).value).toBe("Superseded");
  expect(revisionStatus(first, next, "latest", true).value).toBe("Newer on host");
  expect(revisionStatus(first, same, "latest", true).value).toBe("At last check");
  expect(revisionStatus(first, same, "historical", true).value).toBe("Superseded");
  const markup = render(
    createElement(Statement, { archive, head: first, headUnavailable: true, pin: samplePin }),
  );
  expect(markup).toContain("The host could not confirm the latest revision");
  expect(markup).not.toContain("Latest in host");
});

test("public pages check themselves, but a file waits for its reader and an untrusted release never starts", () => {
  const local = {
    ...first,
    agreement: { ...first.agreement, network: "local" as const },
    confirmed: null,
  };
  const localPin = { ...samplePin, network: "local" as const };
  const otherKey = { ...samplePin, payments: { ...samplePin.payments, keyHash: "a".repeat(64) } };
  expect(startsAlone(first, samplePin, false)).toBeTrue();
  expect(startsAlone(local, localPin, false)).toBeTrue();
  expect(startsAlone(first, samplePin, true)).toBeFalse();
  expect(startsAlone(first, null, false)).toBeFalse();
  expect(startsAlone(first, otherKey, false)).toBeFalse();
  expect(startsAlone(first, localPin, false)).toBeFalse();
});

test("the page paints a neutral state before its own check finishes", () => {
  const html = render(
    createElement(Statement, {
      archive: example("payments")!.archive,
      head,
      pin: samplePin,
      samplePath: "/examples/payments",
      imported: true,
    }),
  );
  const checks = html.slice(html.indexOf('id="check"'), html.indexOf("Download JSON"));
  expect(checks).toContain('aria-live="polite"');
  expect(checks).toContain('aria-busy="false"');
  expect(checks).toContain("Verify independently");
  expect(checks.match(/data-tone="(?!green|plain)\w+"/g)).toBeNull();
  expect(checks).not.toMatch(/Confirmed|Valid|Latest|Verify again|class="(alert|warn)"/);
});

test("a match with the contract record is never shown as a confirmed transaction", () => {
  const recorded = ledgerStatus("recorded");
  expect(recorded.value).toBe("Matches contract record");
  expect(recorded.tone).toBe("green");
  expect(recorded.summary).toContain("hash not checked");
  expect(recorded.guidance).toContain("so its hash was not checked");
  expect(JSON.stringify(recorded).toLowerCase()).not.toContain("confirmed");
  expect(ledgerStatus("recorded", true).guidance).toStartWith("At least one transaction");

  expect(ledgerStatus("confirmed")).toEqual({
    value: "Confirmed",
    tone: "green",
    summary: "ledger confirmed",
  });
  expect(ledgerStatus("mismatch")).toMatchObject({ value: "Mismatch", tone: "red" });
  expect(ledgerStatus("unavailable")).toMatchObject({ value: "Unavailable", tone: "orange" });
  expect(ledgerStatus("unavailable").guidance).toContain("Settlement is unconfirmed");
  expect(ledgerStatus(undefined)).toMatchObject({ value: "Unchecked", tone: "plain" });
});
