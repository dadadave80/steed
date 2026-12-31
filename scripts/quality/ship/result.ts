import assert from "node:assert/strict";
import type { Page } from "@playwright/test";
import { pageKey, readPart } from "@steed/sdk/private";
import type { Outcome } from "@steed/sdk/private-wire";
import { RESULT } from "../../../apps/web/lib/ship/private/words";

/** The one question that the page of a result link asks. */
export const RESULT_ASKED = "**/api/v1/public/shipments/private/result";

/**
 * Opens a result link in a page that has nothing else of the order, and looks for what came with it that should not: in
 * the words, in the page's source, in the address bar, in every request and in the server's own answer.
 * never: words of the order that the page may not have, with what each of them is. Answers how often the server answered.
 */
export async function openResult(
  page: Page,
  link: string,
  outcome: Outcome,
  never: ReadonlyMap<string, string>,
): Promise<number> {
  const secret = readPart("r1", link.split("#")[1] ?? "");
  assert(secret, "This is no result link");
  const asked: string[] = [];
  const questions = new Set<string>();
  const answers: Promise<string>[] = [];
  page.on("request", (request) => {
    asked.push(request.url(), JSON.stringify(request.headers()), request.postData() ?? "");
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/")) questions.add(`${request.method()} ${pathname}`);
  });
  page.on("response", (response) => {
    if (new URL(response.url()).pathname.endsWith("/private/result")) answers.push(response.text());
  });
  const shows = () =>
    page
      .getByRole("heading", { level: 1, name: RESULT.head[outcome], exact: true })
      .waitFor({ timeout: 60_000 });
  const place = `${new URL(link).origin}/result`;
  const plain = async (when: string) => {
    const at = await page.evaluate(() => [location.href, JSON.stringify(history.state)]);
    assert.equal(at[0], place, `The address bar ${when}`);
    const part = link.split("#")[1] ?? "";
    assert(!at[1]?.includes(part), `The browser's note of this page has the link ${when}`);
  };
  await page.goto(link);
  await shows();
  await plain("after opening");
  await page.reload();
  await shows();
  await plain("after a reload");
  const others = [...questions].filter((one) => one !== "GET /api/v1/public/shipments/private/result");
  assert.deepEqual(others, [], "The page asks Steed for more than the result");
  // The page may be left and come back to. Home has no reason to know of the link.
  await page.getByRole("link", { name: "Steed, home" }).first().click();
  await page.waitForURL((url) => url.pathname === "/");
  await page.goBack();
  await shows();
  await plain("after Back");

  const keys = [secret, pageKey(secret)].flatMap((key) => {
    const bytes = Buffer.from(key, "hex");
    return [key, bytes.toString("base64url"), bytes.toString("base64")];
  });
  const went = asked.join("\n");
  assert(!keys.some((key) => went.includes(key)), "The link's secret is in a request");
  const said = await Promise.all(answers);
  for (const answer of said) {
    const body = JSON.parse(answer) as Record<string, string>;
    assert.deepEqual(Object.keys(body).sort(), ["box", "outcome"], "The server says more");
    assert.equal(body.outcome, outcome);
    assert.match(body.box ?? "", /^[\w+/=-]{100,}$/);
  }
  const source = await page.content();
  const words = (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const known = [...never].flatMap(([word, what]) =>
    [source, went, ...said].some((text) => text.includes(word)) ? [what] : [],
  );
  assert.deepEqual(known, [], "It has a word of the order that it should not have");
  for (const [what, shape] of [
    ["an address", /\b[GC][A-Z2-7]{55}\b/],
    ["a waybill's id or a key", /\b[0-9a-f]{64}\b/],
  ] as const)
    assert(!shape.test(source), `The page's source has ${what}`);
  for (const [what, shape] of [
    ["a price", /\d[\d,.]* ?XLM/],
    [
      "a time or a date",
      /\d:\d\d|\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d|\b20\d\d\b/,
    ],
    ["how many trips there were", /\b\d+ trips?\b|\btrip \d/i],
    ["an order's number", /\border \w*\d/i],
  ] as const)
    assert(!shape.test(words), `The page says ${what}: ${shape.exec(words)?.[0]}`);
  return said.length;
}
