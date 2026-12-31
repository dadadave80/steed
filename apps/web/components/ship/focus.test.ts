import { afterEach, expect, jest, test } from "bun:test";
import { HEADLINE, holdFocus, nearest } from "./focus";

afterEach(() => void jest.useRealTimers());

/** A page of named things. Only what the focus needs of them is there. */
function page() {
  const thing = (name: string, over: object = {}) => ({
    name,
    tabIndex: 0,
    closest: () => null,
    focus() {
      doc.activeElement = this;
    },
    ...over,
  });
  const body = thing("body");
  const doc = {
    body,
    activeElement: body as ReturnType<typeof thing> | null,
    headline: null as ReturnType<typeof thing> | null,
    querySelector: (to: string) => (to === HEADLINE ? doc.headline : null),
  };
  return {
    doc,
    thing,
    hold: (now?: boolean) => holdFocus(HEADLINE, now, doc as unknown as Document),
    at: () => doc.activeElement?.name,
  };
}

test("the focus goes to the headline when the button that had it is gone, and stays with whoever took it", () => {
  jest.useFakeTimers();
  const { doc, thing, hold, at } = page();
  const button = thing("Sign in");
  doc.activeElement = button;
  hold();
  jest.advanceTimersByTime(300);
  expect(at()).toBe("Sign in");
  // The page starts anew: the button goes, and the headline comes a little later.
  doc.activeElement = doc.body;
  jest.advanceTimersByTime(300);
  expect(at()).toBe("body");
  doc.headline = thing("Your work", { tabIndex: -1 });
  jest.advanceTimersByTime(100);
  expect(at()).toBe("Your work");
  // The person moves on, and is left alone.
  doc.activeElement = thing("a link");
  jest.advanceTimersByTime(1000);
  expect(at()).toBe("a link");
  // A page that loses it much later is another matter.
  jest.advanceTimersByTime(5000);
  doc.activeElement = doc.body;
  jest.advanceTimersByTime(1000);
  expect(at()).toBe("body");
});

test("after a sign-in on the page the headline takes the focus from the button under the finger", () => {
  jest.useFakeTimers();
  const { doc, thing, hold, at } = page();
  doc.headline = thing("Alder Vale invites you", { tabIndex: -1 });
  doc.activeElement = thing("Accept as Night Boats");
  hold(true);
  expect(at()).toBe("Alder Vale invites you");
  // Only once: the person can go to the button after it.
  doc.activeElement = thing("Accept as Night Boats");
  jest.advanceTimersByTime(1000);
  expect(at()).toBe("Accept as Night Boats");
});

test("the Tab key is the person's own choice of place, as a press on the page is", () => {
  for (const [name, more, taken] of [
    ["keydown", { key: "Tab" }, false],
    ["pointerdown", {}, false],
    // Enter pressed the button that is about to go.
    ["keydown", { key: "Enter" }, true],
  ] as const) {
    jest.useFakeTimers();
    const { doc, thing, hold, at } = page();
    doc.headline = thing("Alder Vale Medical. Change company.");
    doc.activeElement = thing("the last link of the page");
    hold();
    globalThis.dispatchEvent(Object.assign(new Event(name), more));
    // The Tab key goes past the end of the page, and nothing on it has the focus.
    doc.activeElement = doc.body;
    jest.advanceTimersByTime(1000);
    expect(at() !== "body", `${name} ${JSON.stringify(more)}`).toBe(taken);
    jest.advanceTimersByTime(5000);
    jest.useRealTimers();
  }
});

test("what had the focus in a dialog that has closed does not keep it", () => {
  jest.useFakeTimers();
  const { doc, thing, hold, at } = page();
  doc.headline = thing("Your orders");
  doc.activeElement = thing("Skip", { closest: () => ({}) });
  hold();
  expect(at()).toBe("Your orders");
});

test("the focus goes on in the part of the page that the button stood in, while that is there", () => {
  const one = (name: string, isConnected: boolean, part = false) =>
    ({ name, isConnected, matches: () => part }) as unknown as Element;
  const [button, div] = [one("Change", false), one("div", true)];
  const [row, list] = [one("trip 2", true, true), one("the plan", true, true)];
  expect(nearest([button, div, row, list])).toBe(row);
  // The row went with it.
  expect(nearest([button, one("trip 2", false, true), list])).toBe(list);
  // Another page: its headline is next.
  expect(nearest([button, one("trip 2", false, true)])).toBeNull();
});

test("a headline that takes the focus is brought into sight, and the company in the header is not", () => {
  for (const [to, seen] of [
    [HEADLINE, 1],
    [".ship .chip .seat", 0],
  ] as const) {
    let looked = 0;
    const found = { tabIndex: 0, focus() {}, scrollIntoView: () => looked++ };
    const body = {};
    holdFocus(to, false, { activeElement: body, body, querySelector: () => found } as never);
    holdFocus("nothing", false, { activeElement: body, body, querySelector: () => null } as never);
    expect(looked).toBe(seen);
  }
});
