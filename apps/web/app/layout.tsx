import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import type { ReactNode } from "react";
import "@fontsource-variable/dm-sans/standard.css";
import "@fontsource-variable/newsreader/standard.css";
import "@fontsource/ibm-plex-mono/latin-500.css";
import "./styles.css";
import { Diagnostics } from "../components/diagnostics";
import { Shell } from "../components/shell";
import { localDiagnostics } from "../lib/diagnostics";
import { archiveOnly } from "../lib/mode";

export const metadata: Metadata = {
  title: { default: "Steed · Supply chain and delivery on Stellar", template: "%s · Steed" },
  description:
    "Steed pays each carrier for its own trip, and shows which trip has no proof that the box stayed sealed and cold. On Stellar Testnet.",
  robots: { index: false, follow: false },
};
export const viewport: Viewport = { themeColor: "#0c0e0f", width: "device-width", initialScale: 1 };
export default async function Layout({ children }: { children: ReactNode }) {
  // Only service images read this flag at request time. Saved examples stay static.
  const hosted = !archiveOnly && process.env.NEXT_PUBLIC_SPLIT_PROOFS === "1";
  if (hosted) await connection();
  const preview = hosted && process.env.STEED_PROTECTED_PREVIEW === "1";
  return (
    // A kept theme is put on this element before React starts: see components/ship/theme.ts.
    <html lang="en" data-steed-preview={preview ? "1" : undefined} suppressHydrationWarning>
      <body>
        <Shell after={localDiagnostics(process.env) && <Diagnostics />}>{children}</Shell>
      </body>
    </html>
  );
}
