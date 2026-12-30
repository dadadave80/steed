import { expect, mock, test } from "bun:test";
import { join } from "node:path";
import type { Metadata } from "next";

// Next makes the font's class while it builds.
mock.module("next/font/local", () => ({ default: () => ({ variable: "" }) }));
const folder = join(import.meta.dir, "../../app/(ship)");

test("every shipment page has a tab title of its own", async () => {
  const titles: string[] = [];
  for await (const file of new Bun.Glob("**/page.tsx").scan({ cwd: folder })) {
    const page = (await import(join(folder, file))) as {
      metadata?: Metadata;
      generateMetadata?(props: { params: Promise<{ id: string; n: string }> }): Promise<Metadata>;
    };
    const params = Promise.resolve({ id: "1", n: "2" });
    const { title } = page.metadata ?? (await page.generateMetadata?.({ params })) ?? {};
    const words = typeof title === "string" ? title : title && "absolute" in title ? title.absolute : "";
    expect([file, !!words]).toEqual([file, true]);
    expect(words).not.toContain("Settlement for autonomous work");
    titles.push(words);
  }
  const { metadata } = (await import("../../app/not-found")) as { metadata?: Metadata };
  expect(metadata?.title).toBe("Page not found");
  titles.push(String(metadata?.title));
  expect(titles.length).toBeGreaterThan(10);
  expect(new Set(titles).size).toBe(titles.length);
});
