"use client";
import { createContext, use, useId, useSyncExternalStore } from "react";
import { chooseTheme, THEME_SCRIPT, type Theme, themeNow, watchTheme } from "./theme";

const names: Record<Theme, string> = { light: "Light", dark: "Dark", system: "System" };
const system = (): Theme => "system";
const useTheme = () => useSyncExternalStore(watchTheme, themeNow, system);

/** Whether the page has one look only, as the docs and the link check do. There a choice would change nothing. */
export const OneLook = createContext(false);

/**
 * Puts the kept theme on before the first paint. In a page the browser builds by itself it does nothing: see keepTheme.
 * The script waits for the styles, and a browser may paint as soon as those are there. So the link holds the first paint
 * back until the page is read past the script, to the header.
 */
export const ThemeScript = () => (
  <>
    <link rel="expect" href="#ship-top" blocking="render" />
    <script type={typeof window === "undefined" ? undefined : "text/plain"} suppressHydrationWarning>
      {THEME_SCRIPT}
    </script>
  </>
);

export function ThemeChoice() {
  const now = useTheme();
  const name = useId();
  if (use(OneLook)) return null;
  return (
    <fieldset className="choose">
      <legend>Theme</legend>
      {(Object.keys(names) as Theme[]).map((theme) => (
        <label key={theme}>
          <input
            type="radio"
            name={name}
            value={theme}
            checked={now === theme}
            onChange={() => chooseTheme(theme)}
          />
          {names[theme]}
        </label>
      ))}
    </fieldset>
  );
}

/** One press turns the page from light to dark and back. "System" is with the choice in the foot of every page. */
export function ThemeChip() {
  if (use(OneLook)) return null;
  const turn = () => {
    const now = themeNow();
    const dark =
      now === "dark" || (now === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
    chooseTheme(dark ? "light" : "dark");
  };
  return (
    <button
      type="button"
      className="chip-press round"
      aria-label="Switch between light and dark"
      onClick={turn}
    >
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="6.5" />
        <path d="M10 3.5a6.5 6.5 0 0 1 0 13z" />
      </svg>
    </button>
  );
}
