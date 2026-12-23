import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "@fontsource-variable/dm-sans/standard.css";
import "@fontsource-variable/newsreader/standard.css";
import "@fontsource/ibm-plex-mono/latin-500.css";
import "./styles.css";
import { Diagnostics } from "../components/diagnostics";
import { Navigation } from "../components/navigation";
import { Workspace } from "../components/workspace";
import { localDiagnostics } from "../lib/diagnostics";

export const metadata: Metadata = {
  title: { default: "Steed · Settlement for autonomous work", template: "%s · Steed" },
  description:
    "Dispatch a simulated drone or run a payment agent. Check the evidence, prove the outcome and settle the earned fee on Stellar.",
  robots: { index: false, follow: false },
};
export const viewport: Viewport = { themeColor: "#0c0e0f", width: "device-width", initialScale: 1 };
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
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
