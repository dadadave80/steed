import type { ReactNode } from "react";
import "../../components/ship/tokens.css";
import { ShipFrame } from "../../components/ship/frame";

export default function ShipLayout({ children }: { children: ReactNode }) {
  return (
    <div className="ship">
      <ShipFrame>{children}</ShipFrame>
    </div>
  );
}
