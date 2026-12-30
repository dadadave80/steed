"use client";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { archiveOnly } from "../lib/mode";
import { sharedPath, shipPath } from "../lib/ship-paths";
import { Navigation, useLost } from "./navigation";
import { Workspace } from "./workspace";
export function Shell({ children, after }: { children: ReactNode; after?: ReactNode }) {
  const path = usePathname();
  // The page for an address that is no page has one header, also when the address is under a shipment screen.
  const lost = useLost();
  const skip = (
    <a className="skip" href="#main">
      Skip to content
    </a>
  );
  if (!lost && shipPath(path, archiveOnly))
    return (
      <>
        {skip}
        {children}
      </>
    );
  return (
    <Workspace>
      {skip}
      {!lost && sharedPath(path, archiveOnly) ? (
        children
      ) : (
        <>
          <Navigation />
          <main id="main">{children}</main>
        </>
      )}
      {after}
    </Workspace>
  );
}
