import { afterEach, beforeEach, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chooseTheme, GROUND, keepTheme, THEME_KEY, THEME_SCRIPT, themeNow, watchTheme } from "./theme";
import { ThemeChip, ThemeChoice } from "./theme-choice";

// The few parts of a page the theme touches. The browser run in scripts/quality/ship checks the real ones.
type Meta = {
  attributes: Record<string, string>;
  setAttribute(n: string, v: string): void;
  remove(): void;
};
const globals = globalThis as unknown as Record<string, unknown>;
const before = {
  document: globals.document,
  localStorage: globals.localStorage,
  window: globals.window,
};
let root: Record<string, string>;
let head: Meta[];
let kept: Map<string, string>;
let hear: ((event: { key: string | null }) => void)[];
beforeEach(() => {
  root = {};
  head = [];
  kept = new Map();
  hear = [];
  globals.document = {
    documentElement: {
      getAttribute: (n: string) => root[n] ?? null,
      setAttribute: (n: string, v: string) => {
        root[n] = v;
      },
      removeAttribute: (n: string) => {
        delete root[n];
      },
    },
    head: {
      querySelector: () => head.find((m) => "data-chosen" in m.attributes) ?? null,
      prepend: (m: Meta) => void head.unshift(m),
    },
    createElement: (): Meta => {
      const made: Meta = {
        attributes: {},
        setAttribute: (n, v) => {
          made.attributes[n] = v;
        },
        remove: () => {
          head = head.filter((m) => m !== made);
        },
      };
      return made;
    },
  };
  globals.localStorage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  };
  globals.window = {
    addEventListener: (_: string, does: (event: { key: string | null }) => void) => void hear.push(does),
    removeEventListener: (_: string, does: unknown) => {
      hear = hear.filter((h) => h !== does);
    },
  };
});
afterEach(() => {
  for (const [name, value] of Object.entries(before))
    if (value === undefined) delete globals[name];
    else globals[name] = value;
});
const chosenBar = () => head.map((m) => m.attributes.content);

test("without a choice the device decides, and the script before the first paint puts nothing on the page", () => {
  new Function(THEME_SCRIPT)();
  expect(root).toEqual({});
  expect(head).toEqual([]);
  expect(themeNow()).toBe("system");
});

test("a kept choice is on the page before anything is drawn, and the script does just what the page does", () => {
  for (const theme of ["light", "dark"] as const) {
    kept.set(THEME_KEY, theme);
    root = {};
    head = [];
    new Function(THEME_SCRIPT)();
    const early = [structuredClone(root), chosenBar()];
    expect(early).toEqual([{ "data-theme": theme }, [GROUND[theme]]]);
    root = {};
    head = [];
    keepTheme();
    expect([root, chosenBar()] as unknown[]).toEqual(early);
  }
});

test("only light and dark are ever put on the page from what the browser kept", () => {
  for (const odd of ["", "system", "DARK", '"><script>', "null"]) {
    kept.set(THEME_KEY, odd);
    new Function(THEME_SCRIPT)();
    keepTheme();
    expect(root).toEqual({});
  }
});

test("a choice is kept, told to every control, and system forgets it again", () => {
  let told = 0;
  const stop = watchTheme(() => told++);
  chooseTheme("dark");
  expect([kept.get(THEME_KEY), themeNow(), chosenBar()]).toEqual(["dark", "dark", [GROUND.dark]]);
  chooseTheme("light");
  expect([kept.get(THEME_KEY), themeNow(), chosenBar()]).toEqual(["light", "light", [GROUND.light]]);
  chooseTheme("system");
  expect([kept.has(THEME_KEY), themeNow(), chosenBar()]).toEqual([false, "system", []]);
  expect(told).toBe(3);
  stop();
  chooseTheme("dark");
  expect(told).toBe(3);
});

test("a browser that keeps nothing still changes this page, and never throws", () => {
  const no = () => {
    throw Error("denied");
  };
  globals.localStorage = { getItem: no, setItem: no, removeItem: no };
  new Function(THEME_SCRIPT)();
  chooseTheme("dark");
  expect(themeNow()).toBe("dark");
  // Going to another screen keeps what this page was told.
  keepTheme();
  expect(themeNow()).toBe("dark");
});

test("another tab's choice reaches this one, and leaving the shipment screens gives the bar colour back", () => {
  const leave = keepTheme();
  kept.set(THEME_KEY, "dark");
  for (const h of hear) h({ key: "something-else" });
  expect(themeNow()).toBe("system");
  for (const h of hear) h({ key: THEME_KEY });
  expect(themeNow()).toBe("dark");
  kept.clear();
  for (const h of hear) h({ key: null });
  expect(themeNow()).toBe("system");
  chooseTheme("light");
  leave();
  expect([hear.length, chosenBar()]).toEqual([0, []]);
});

test("the three settings are named radios, and the visitor's chip says which one is on", () => {
  const choice = renderToStaticMarkup(createElement(ThemeChoice));
  expect(choice).toContain("<legend>Theme</legend>");
  expect(choice.match(/type="radio"/g)).toHaveLength(3);
  expect(choice).toMatch(/checked=""[^>]*value="system"|value="system"[^>]*checked=""/);
  for (const name of ["Light", "Dark", "System"]) expect(choice).toContain(name);
  // The button in the header is one press, with nothing to open.
  const chip = renderToStaticMarkup(createElement(ThemeChip));
  expect(chip).toContain('aria-label="Switch between light and dark"');
  expect(chip).not.toContain("popover");
});

// ---- the colours themselves
const css = await Bun.file(new URL("tokens.css", import.meta.url)).text();
const pairs = new Map<string, [string, string]>();
for (const [, name, light, dark] of css.matchAll(
  /--([\w-]+): light-dark\((#\w{6}|rgb\([^)]*\)|transparent), (#\w{6}|rgb\([^)]*\)|transparent)\)/g,
))
  pairs.set(name!, [light!, dark!]);
for (const [, name, both] of css.matchAll(/--([\w-]+): (#\w{6});/g)) pairs.set(name!, [both!, both!]);
const shine = (hex: string) => {
  const [r, g, b] = [1, 3, 5]
    .map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string, night: 0 | 1) => {
  const [x, y] = [a, b].map((name) => {
    const hex = pairs.get(name)?.[night];
    if (!hex?.startsWith("#")) throw Error(`${name} is not a plain colour`);
    return shine(hex);
  }) as [number, number];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

test("every text colour is easy to read on every ground it stands on, in both themes", () => {
  for (const night of [0, 1] as const) {
    for (const text of ["ink", "soft", "quiet", "good", "bad"])
      for (const under of ["ground", "paper", "hush"])
        expect(`${text} on ${under} ${contrast(text, under, night) >= 4.5}`).toBe(
          `${text} on ${under} true`,
        );
    expect(contrast("ink", "pick", night)).toBeGreaterThan(4.5);
    expect(contrast("ink", "hush-lift", night)).toBeGreaterThan(4.5);
    expect(contrast("ground", "ink", night)).toBeGreaterThan(4.5);
    for (const fill of ["lime", "orange"]) expect(contrast("on-lime", fill, night)).toBeGreaterThan(4.5);
  }
});

test("a field's edge is seen on every ground, and lime and orange stand out: by their rim in light, by themselves in dark", () => {
  for (const night of [0, 1] as const)
    for (const under of ["ground", "paper"]) expect(contrast("edge", under, night)).toBeGreaterThan(3);
  expect(contrast("rim", "paper", 0)).toBeGreaterThan(3);
  for (const fill of ["lime", "orange"])
    for (const under of ["ground", "paper"]) expect(contrast(fill, under, 1)).toBeGreaterThan(3);
});

test("the page's own ground is the colour the browser's bar takes", () => {
  expect(pairs.get("ground")).toEqual([GROUND.light, GROUND.dark]);
});

test("no shipment style names a colour of its own, or uses lime or orange for text", async () => {
  const files = [...new Bun.Glob("*.css").scanSync(import.meta.dir)].filter(
    (name) => name !== "tokens.css",
  );
  expect(files.length).toBeGreaterThan(5);
  for (const name of files) {
    const text = (await Bun.file(new URL(name, import.meta.url)).text()).replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    const own = text
      .split("\n")
      .filter(
        (line) => /#[0-9a-f]{6}\b|#[0-9a-f]{3}\b(?!\w)/i.test(line) && !/mask|#000[0f]?\b/i.test(line),
      );
    expect({ name, own }).toEqual({ name, own: [] });
    const said = text
      .split("\n")
      .filter((line) => /(?:^|[\s;{])color:\s*var\(--(?:lime|orange)\)/.test(line));
    expect({ name, said }).toEqual({ name, said: [] });
  }
});
