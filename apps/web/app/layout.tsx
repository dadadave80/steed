import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import type { ReactNode } from "react";
import "@fontsource-variable/dm-sans/standard.css";
import "@fontsource-variable/newsreader/standard.css";
import "@fontsource/ibm-plex-mono/latin-500.css";
import "./styles.css";
import { Diagnostics } from "../components/diagnostics";
import { Navigation } from "../components/navigation";
import { Workspace } from "../components/workspace";
import { localDiagnostics } from "../lib/diagnostics";
import { archiveOnly } from "../lib/mode";

export const metadata: Metadata = {
  title: { default: "Steed · Settlement for autonomous work", template: "%s · Steed" },
  description:
    "Follow a simulated drone delivery and a payment agent on Stellar Testnet. Verify which fees were earned, held or returned, then run a fresh delivery.",
  robots: { index: false, follow: false },
};
export const viewport: Viewport = { themeColor: "#0c0e0f", width: "device-width", initialScale: 1 };
export default async function Layout({ children }: { children: ReactNode }) {
  // Only service images read this flag at request time. Saved examples stay static.
  const hosted = !archiveOnly && process.env.NEXT_PUBLIC_SPLIT_PROOFS === "1";
  if (hosted) await connection();
  const preview = hosted && process.env.STEED_PROTECTED_PREVIEW === "1";
  return (
    <html lang="en" data-steed-preview={preview ? "1" : undefined}>
      <body>
        <Workspace>
          <a className="skip" href="#main">
            Skip to content
          </a>
          <Navigation />
          <main id="main">{children}</main>
          {localDiagnostics(process.env) && <Diagnostics />}
        </Workspace>
      </body>
    </html>
  );
}
