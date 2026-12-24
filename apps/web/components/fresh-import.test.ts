import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { example, samplePin } from "../lib/samples";
import { FreshImport } from "./fresh-import";
import { ImportedReceipt, importRelease } from "./verify";

test("the fresh run form starts empty and asks for two files and an independent digest", () => {
  const html = render(
    createElement(FreshImport, {
      release: samplePin,
      opening: false,
      onOpen() {},
      setOpening() {},
    }),
  );
  expect(html).toContain('id="fresh"');
  expect(html.match(/type="file"/g)).toHaveLength(2);
  for (const id of ["fresh-deployment", "fresh-receipt", "fresh-digest"]) {
    expect(html).toContain(`id="${id}"`);
  }
  expect(html.match(/required=""/g)).toHaveLength(3);
  expect(html).toContain("deploymentSha256");
  expect(html).toContain("separate trusted channel");
  expect(html).toContain("Open fresh receipt");
  expect(html).not.toMatch(/value=|name=|action=|type="password"|type="url"/);
  expect(html).not.toContain(samplePin.core);
});

test("an opened CLI pair stays offline, without a release switch or automatic ledger check", () => {
  const html = render(
    createElement(ImportedReceipt, {
      archive: example("clean")!.archive,
      release: importRelease({ pin: samplePin }),
      fresh: true,
      select() {},
      onReset() {},
    }),
  );
  expect(html).toContain("Your CLI deployment");
  expect(html).toContain("Check another receipt");
  expect(html).toContain("Offline check");
  expect(html).toContain('<input type="checkbox"/>');
  expect(html).toContain("Unchecked");
  expect(html).not.toMatch(
    /type="radio"|Checking the current revision|Confirmed|href="\/r\/|Trusted release ·/,
  );
});
