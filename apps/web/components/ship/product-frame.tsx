import type { ReactNode } from "react";
import { archiveOnly } from "../../lib/mode";
import "./tokens.css";
import { shipFonts } from "./fonts";
import { ShipFrame } from "./frame";
import { ThemeScript } from "./theme-choice";

/** The docs and the link check: the shipments' header and sign-in over a page of the earlier demos. */
export default function ProductFrame({ children }: { children: ReactNode }) {
  // The archive has no company to sign in as. There the shell gives these pages the earlier demos' header.
  if (archiveOnly) return children;
  return (
    <>
      <ThemeScript />
      <ShipFrame apart={shipFonts}>{children}</ShipFrame>
    </>
  );
}
