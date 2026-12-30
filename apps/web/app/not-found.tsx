import Link from "next/link";
import { shipFonts } from "../components/ship/fonts";
import { ShipFrame } from "../components/ship/frame";
import { ThemeScript } from "../components/ship/theme-choice";
import { archiveOnly } from "../lib/mode";
import "../components/ship/tokens.css";
import "../components/ship/calm.css";

export { viewport } from "./(ship)/layout";
export const metadata = { title: "Page not found" };
export default function NotFound() {
  // The archive holds the earlier demos alone, and their desk is its way back.
  if (archiveOnly)
    return (
      <div className="empty-page">
        <h1>Page not found</h1>
        <p>Check the link or open your execution desk to find a case.</p>
        <Link className="btn primary" href="/app">
          Open desk
        </Link>
      </div>
    );
  return (
    <div className={`ship ${shipFonts}`}>
      <ThemeScript />
      <ShipFrame lost>
        <div className="calm">
          <div className="words alone">
            <h1>Page not found.</h1>
            <p className="lead">There is no page at this address.</p>
            <div className="act">
              <Link className="press main" href="/">
                Go to the start page
              </Link>
            </div>
          </div>
        </div>
      </ShipFrame>
    </div>
  );
}
