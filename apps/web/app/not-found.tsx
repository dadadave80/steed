import Link from "next/link";
import { shipFonts } from "../components/ship/fonts";
import { ShipFrame } from "../components/ship/frame";
import { ThemeScript } from "../components/ship/theme-choice";
import "../components/ship/tokens.css";
import "../components/ship/calm.css";

export { viewport } from "./(ship)/layout";
export const metadata = { title: "Page not found" };
/** The archive has a lost page of its own, in apps/web/archive. */
export default function NotFound() {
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
