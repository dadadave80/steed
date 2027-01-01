import type { Locator, Page } from "@playwright/test";

/**
 * What is wrong with these sentences on the screen, in light and in dark: one that is not shown whole in one element, or
 * whose colour cannot be read on what lies behind it. The page is light again afterwards.
 */
export async function unsaid(page: Page, sentences: readonly string[]): Promise<string[]> {
  const wrong: string[] = [];
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme });
    const found = await page.evaluate((sentences) => {
      // A colour that is still on its way to the other theme is neither. One that ends can start the next, a level down.
      for (let level = 0; level < 60; level++) {
        const changes = document.getAnimations().filter((one) => one instanceof CSSTransition);
        if (!changes.length) break;
        for (const one of changes) one.finish();
      }
      const pen = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext(
        "2d",
        { willReadFrequently: true },
      )!;
      const channels = (colour: string) => {
        pen.clearRect(0, 0, 1, 1);
        pen.fillStyle = colour;
        pen.fillRect(0, 0, 1, 1);
        return [...pen.getImageData(0, 0, 1, 1).data] as [number, number, number, number];
      };
      const light = ([red, green, blue]: readonly number[]) => {
        const [r, g, b] = [red, green, blue].map((one) => {
          const c = (one ?? 0) / 255;
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        }) as [number, number, number];
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const flat = (words: string | null) => (words ?? "").replace(/\s+/g, " ");
      return sentences.flatMap((sentence) => {
        const at = [...document.querySelectorAll<HTMLElement>("body *")]
          .filter((one) => flat(one.textContent).includes(sentence))
          .filter((one) => one.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
          .at(-1);
        if (!at) return [`not shown: ${sentence}`];
        // Words that only a screen reader gets are not on the screen.
        const { width, height } = at.getBoundingClientRect();
        if (width < 2 || height < 2) return [`not seen: ${sentence}`];
        let behind: Element | null = at;
        while (behind && channels(getComputedStyle(behind).backgroundColor)[3] < 255)
          behind = behind.parentElement;
        const [a, b] = [
          light(channels(getComputedStyle(at).color)),
          light(channels(getComputedStyle(behind ?? document.body).backgroundColor)),
        ];
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        return ratio < 4.5 ? [`contrast ${ratio.toFixed(1)}: ${sentence}`] : [];
      });
    }, sentences);
    wrong.push(...found.map((one) => `in ${colorScheme}, ${one}`));
  }
  return wrong;
}

/**
 * Words that no page may use about an order, because they claim more than is true. A zero-knowledge proof stands behind
 * the seal and the cold only, never behind an order.
 */
const NEVER = [
  /anonymous/i,
  /untraceable/i,
  /end[- ]to[- ]end encrypt/i,
  /zero-knowledge[^.]*\b(orders?|goods|names)\b/i,
  /nobody can see/i,
  /only you can read/i,
  /as safe as your passkey/i,
  /hidden from everyone/i,
];
export const overclaims = (words: string): string[] => [
  ...NEVER.flatMap((never) => never.exec(words)?.[0] ?? []),
  ...(/no prices and no carriers/i.test(words) && !/public on Stellar/i.test(words)
    ? ["No prices and no carriers, without saying that they are public on Stellar"]
    : []),
];
/** What the page on screen claims too much, hidden windows included. */
export async function overclaimed(page: Page): Promise<string[]> {
  return overclaims(await page.evaluate(() => (document.body.textContent ?? "").replace(/\s+/g, " ")));
}

/**
 * What the keyboard is on, if something else lies over its middle, as a foot that stays in the window can. A window or a
 * link that still slides in is not yet where it stays, so it gets a second.
 */
export async function covered(page: Page): Promise<string | null> {
  for (let n = 0; ; n++) {
    const found = await page.evaluate(() => {
      const one = document.activeElement;
      const box = one?.getClientRects()[0];
      if (!one || one === document.body || !box || box.width < 4 || box.height < 4) return null;
      const over = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      const own =
        over && (one.contains(over) || over.contains(one) || over.closest("label")?.contains(one));
      return own
        ? null
        : `${one.tagName} ${one.getAttribute("aria-label") ?? one.textContent}`.slice(0, 80);
    });
    if (!found || n === 20) return found;
    await page.waitForTimeout(50);
  }
}

/**
 * What a button copies. A script stands in for the clipboard, because not every browser gives it the real one.
 * press: how the visitor presses it. Safari takes the focus away with a click, and keeps it with a key.
 */
export async function copied(button: Locator, press = () => button.click()): Promise<string> {
  const page = button.page();
  await page.evaluate(() => {
    const writeText = async (text: string) => void Object.assign(window, { copied: text });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  });
  await press();
  return page.evaluate(() => (window as unknown as { copied: string }).copied);
}
