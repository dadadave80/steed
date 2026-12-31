// Light, dark, or as the device says. A choice is data-theme on <html>, which tokens.css reads, and it is kept in this
// browser under one key. No key means the device decides.
export type Theme = "light" | "dark" | "system";
export const THEME_KEY = "steed-theme";
/** The browser's own bar takes the page's ground: --ground in tokens.css. */
export const GROUND = { light: "#f3f4f2", dark: "#12140f" } as const;

const asTheme = (kept: unknown): Theme => (kept === "light" || kept === "dark" ? kept : "system");

/**
 * Runs as the page is read, before anything is drawn, so the other theme never flashes. It does what putTheme does with
 * the kept choice. A browser that keeps nothing follows the device.
 */
export const THEME_SCRIPT = `(function(){try{var t=localStorage.getItem("${THEME_KEY}");if(t!=="light"&&t!=="dark")return;document.documentElement.setAttribute("data-theme",t);var m=document.createElement("meta");m.setAttribute("name","theme-color");m.setAttribute("content",t==="dark"?"${GROUND.dark}":"${GROUND.light}");m.setAttribute("data-chosen","");document.head.prepend(m)}catch(e){}})()`;

/** The page's own bar colours follow the device. A choice puts one of its own before them, and the browser takes the first. */
function bar(theme: Theme) {
  document.head.querySelector("meta[data-chosen]")?.remove();
  if (theme === "system") return;
  const meta = document.createElement("meta");
  meta.setAttribute("name", "theme-color");
  meta.setAttribute("content", GROUND[theme]);
  meta.setAttribute("data-chosen", "");
  document.head.prepend(meta);
}
export function putTheme(theme: Theme) {
  const root = document.documentElement;
  if (theme === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", theme);
  bar(theme);
}
export const themeNow = (): Theme => asTheme(document.documentElement.getAttribute("data-theme"));

const heard = new Set<() => void>();
const tell = () => {
  for (const hear of [...heard]) hear();
};
export function watchTheme(hear: () => void) {
  heard.add(hear);
  return () => void heard.delete(hear);
}
export function chooseTheme(theme: Theme) {
  putTheme(theme);
  try {
    if (theme === "system") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, theme);
  } catch {
    // It still holds on this page.
  }
  tell();
}
/** While a shipment screen is open its theme is the kept one, also when another tab changes it. */
export function keepTheme() {
  const kept = () => {
    try {
      return asTheme(localStorage.getItem(THEME_KEY));
    } catch {
      return themeNow();
    }
  };
  const put = () => {
    putTheme(kept());
    tell();
  };
  const elsewhere = (event: StorageEvent) => {
    if (event.key === THEME_KEY || event.key === null) put();
  };
  put();
  window.addEventListener("storage", elsewhere);
  return () => {
    window.removeEventListener("storage", elsewhere);
    // The earlier demos have one look and their own bar colour.
    bar("system");
  };
}
