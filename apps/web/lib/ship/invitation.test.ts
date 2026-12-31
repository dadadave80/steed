import { expect, test } from "bun:test";
import { INVITATION_KEY, openedIn, RESULT_KEY } from "./invitation";

const link = `#${"ab".repeat(32)}.${"cd".repeat(32)}`;
/** One tab. Each call of page is a page that has just loaded in it. */
function tab() {
  const kept = new Map<string, string>();
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  };
  const page = () => {
    const open = openedIn(() => storage);
    let left = 0;
    open.watch(() => left++);
    return { ...open, left: () => left };
  };
  return { kept, page };
}

test("a reload and the sign-in that the invitation asks for keep it", () => {
  const { page } = tab();
  const first = page();
  first.keep(link, null);
  expect(page().link()).toBe(link);
  // Nobody was signed in, and the company that signs in now has it, also after the next reload.
  first.claim("CA");
  first.claim("CA");
  expect([first.link(), first.left()]).toEqual([link, 0]);
  const next = page();
  next.claim("CA");
  expect([next.link(), next.left()]).toEqual([link, 0]);
});

test("another company never gets the invitation of the last one, here or after a reload", () => {
  for (const reload of [false, true]) {
    const { kept, page } = tab();
    let open = page();
    open.keep(link, null);
    open.claim("CA");
    if (reload) open = page();
    open.claim("CB");
    expect([open.link(), open.left(), kept.size]).toEqual([null, 1, 0]);
    expect(page().link()).toBeNull();
  }
  // It was opened while a company was signed in.
  const { page } = tab();
  page().keep(link, "CA");
  const after = page();
  after.claim("CB");
  expect(after.link()).toBeNull();
});

test("leaving takes it from the tab and from the open page, and an invitation that is over goes in silence", () => {
  const { kept, page } = tab();
  const open = page();
  open.keep(link, null);
  open.leave();
  expect([open.link(), open.left(), kept.size]).toEqual([null, 1, 0]);
  open.keep(link, null);
  open.drop();
  expect([open.link(), open.left(), kept.size]).toEqual([null, 1, 0]);
});

test("the link of a result and an invitation are kept apart, and one goes without the other", () => {
  const { kept } = tab();
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  };
  const invited = openedIn(() => storage);
  const result = openedIn(() => storage, RESULT_KEY);
  invited.keep(link, "CA");
  result.keep("#r1.abc", null);
  expect([...kept]).toEqual([
    [INVITATION_KEY, `${link}@CA`],
    [RESULT_KEY, "#r1.abc"],
  ]);
  // Another company signs in. The result needs none, so it stays.
  invited.claim("CB");
  expect([invited.link(), result.link(), [...kept.keys()]]).toEqual([null, "#r1.abc", [RESULT_KEY]]);
  result.leave();
  expect([result.link(), kept.size]).toEqual([null, 0]);
});

test("a browser that keeps nothing has it until the page goes, and loses it when the person leaves", () => {
  const open = openedIn(() => {
    throw Error("no storage");
  });
  expect(open.link()).toBeNull();
  open.keep(link, null);
  expect(open.link()).toBe(link);
  open.leave();
  expect(open.link()).toBeNull();
});
