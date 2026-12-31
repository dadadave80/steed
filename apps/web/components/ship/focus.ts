import { useEffect } from "react";

/** What the focus goes to: the page's headline, or who is shown in the header. */
export const HEADLINE = "main h1";
export const WHO = ".ship .chip .seat";

/** A page is read from its headline, so a headline that is not in sight is brought there. */
const inSight = (headline: Element) => headline.scrollIntoView?.({ block: "nearest" });
const take = (found: HTMLElement) => {
  if (found.tabIndex < 0) found.tabIndex = -1;
  found.focus({ preventScroll: true });
};

const nothing = () => {};
let stop = nothing;
/**
 * The button that had the focus can go away with what it did: a company signs in and the page starts anew, or an answer
 * takes the place of the question. The focus would be lost then, and a screen reader starts at the top. So for some
 * seconds it goes to `to` whenever nothing else has it. now: it goes there at once, whatever has it.
 */
export function holdFocus(
  to: string,
  now = false,
  page: Pick<Document, "activeElement" | "body" | "querySelector"> = document,
) {
  stop();
  let first = now;
  const look = () => {
    if (!first && !free(page)) return;
    const found = page.querySelector<HTMLElement>(to);
    if (!found) return;
    first = false;
    take(found);
    if (to === HEADLINE) inSight(found);
  };
  look();
  const timer = setInterval(look, 100);
  const end = setTimeout(() => stop(), 5000);
  // A press on the page and the Tab key are the person's own choice of place.
  const press = () => stop();
  const key = (event: Event) => (event as KeyboardEvent).key === "Tab" && stop();
  globalThis.addEventListener?.("pointerdown", press, { once: true });
  globalThis.addEventListener?.("keydown", key);
  stop = () => {
    clearInterval(timer);
    clearTimeout(end);
    globalThis.removeEventListener?.("pointerdown", press);
    globalThis.removeEventListener?.("keydown", key);
    stop = nothing;
  };
}
/** Whether nothing has the focus. Safari still names what had it inside a dialog that has closed. */
const free = ({ activeElement: at, body }: Pick<Document, "activeElement" | "body">) =>
  !at || at === body || !!at.closest("dialog:not([open])");

/** Which part of the page gets the focus when the button that had it has gone. */
const PART = "li, form, fieldset, section, article";
/** Where the focus goes on: in the part that the button stood in, or null for the headline. way: the button and all it stood in. */
export const nearest = (way: readonly Element[]) =>
  way.find((one) => one.isConnected && one.matches(PART)) ?? null;
/**
 * A press often takes its own button away: a form opens, a row says something else, a page gives way to the next. The
 * focus would then fall to the top of the document, and a keyboard would start from there. So it goes to the part of the
 * page that the button stood in, and to the headline where that is gone too. holdFocus knows better where it runs.
 */
export function keepFocus(page: Document = document) {
  let way: Element[] = [];
  const from = ({ target, type }: Event) => {
    const one = target instanceof Element ? target : null;
    const had = type === "focusin" ? one : one?.closest("a, button, summary");
    if (!had?.closest("main") || had.closest("dialog, [popover]")) return;
    way = [];
    for (let one: Element | null = had; one && one.id !== "main"; one = one.parentElement) way.push(one);
  };
  const left = () => {
    if (!way[0] || way[0].isConnected) return;
    // A window that is open over the page has it, and gives it back to a button that is no longer there.
    if (page.activeElement?.closest("dialog[open]")) return;
    if (free(page) && stop === nothing) {
      const found = nearest(way);
      if (found) take(found as HTMLElement);
      else holdFocus(HEADLINE);
    }
    way = [];
  };
  const seen = new MutationObserver(left);
  seen.observe(page.body, { childList: true, subtree: true });
  page.addEventListener("focusin", from);
  page.addEventListener("click", from, true);
  return () => {
    seen.disconnect();
    page.removeEventListener("focusin", from);
    page.removeEventListener("click", from, true);
  };
}

/**
 * A link to one part of a page, like #trip-2, finds nothing there while the page still loads. Once it is there it is
 * opened, brought into sight and given the focus. ready: what the page shows has been read.
 */
export function useTarget(ready: boolean) {
  useEffect(() => {
    const found = ready && location.hash && document.getElementById(location.hash.slice(1));
    if (!found) return;
    for (let one: Element | null = found; one; one = one.parentElement)
      if (one instanceof HTMLDetailsElement) one.open = true;
    const own = found.querySelector<HTMLElement>("details > summary");
    if (own) (own.parentElement as HTMLDetailsElement).open = true;
    // The lock of the button that led here holds the focus for some seconds more.
    stop();
    take(own ?? found);
    found.scrollIntoView({ block: "start" });
  }, [ready]);
}

/** After a press has ended, brings a headline that says something new into sight. busy: the press is on its way. */
export function useNews(busy: boolean) {
  useEffect(() => {
    if (!busy) return;
    const words = () => document.querySelector(HEADLINE)?.textContent;
    const was = words();
    return () => {
      const look = () => {
        const headline = document.querySelector(HEADLINE);
        if (!headline || headline.textContent === was) return false;
        inSight(headline);
        return true;
      };
      // The page is drawn after this, and what the ledger says can come a moment later.
      const timer = setInterval(() => look() && over(), 100);
      const end = setTimeout(() => over(), 3000);
      const over = () => {
        clearInterval(timer);
        clearTimeout(end);
        removeEventListener("pointerdown", over);
        removeEventListener("wheel", over);
      };
      addEventListener("pointerdown", over);
      addEventListener("wheel", over);
    };
  }, [busy]);
}
