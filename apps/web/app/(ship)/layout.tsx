import type { ReactNode } from "react";
import "../../components/ship/tokens.css";

export default function ShipLayout({ children }: { children: ReactNode }) {
  return (
    <div className="ship">
      <main id="main">{children}</main>
    </div>
  );
}
