/** What the focus goes to: the page's headline, or who is shown in the header. */
export const HEADLINE = "main h1";
export const WHO = ".ship .chip .seat";

let stop = () => {};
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
  let take = now;
  const look = () => {
    const at = page.activeElement;
    // Safari still names what had the focus inside a dialog that has closed.
    if (!take && at && at !== page.body && !at.closest("dialog:not([open])")) return;
    const found = page.querySelector<HTMLElement>(to);
    if (!found) return;
    take = false;
    if (found.tabIndex < 0) found.tabIndex = -1;
    found.focus({ preventScroll: true });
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
    stop = () => {};
  };
}
