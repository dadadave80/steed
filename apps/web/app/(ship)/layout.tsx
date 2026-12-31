import type { Viewport } from "next";
import type { ReactNode } from "react";
import "../../components/ship/tokens.css";
import { shipFonts } from "../../components/ship/fonts";
import { ShipFrame } from "../../components/ship/frame";
import { GROUND } from "../../components/ship/theme";
import { ThemeScript } from "../../components/ship/theme-choice";

/** The browser's own bar follows the device. A theme the person chose goes before it: see theme.ts. */
export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: GROUND.light },
    { media: "(prefers-color-scheme: dark)", color: GROUND.dark },
  ],
};
export default function ShipLayout({ children }: { children: ReactNode }) {
  return (
    <div className={`ship ${shipFonts}`}>
      <ThemeScript />
      <ShipFrame>{children}</ShipFrame>
    </div>
  );
}
