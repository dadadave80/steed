import { shipFonts } from "../components/ship/fonts";
import { ShipFrame } from "../components/ship/frame";
import { ThemeScript } from "../components/ship/theme-choice";
import "../components/ship/tokens.css";
import NoPage from "./(ship)/not-found";

export { viewport } from "./(ship)/layout";
export { metadata } from "./(ship)/not-found";
/** The archive has a lost page of its own, in apps/web/archive. */
export default function NotFound() {
  return (
    <div className={`ship ${shipFonts}`}>
      <ThemeScript />
      <ShipFrame lost>
        <NoPage />
      </ShipFrame>
    </div>
  );
}
