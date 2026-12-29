"use client";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { archiveOnly } from "../lib/mode";
import { shipPath } from "../lib/ship-paths";
import { Navigation } from "./navigation";
import { Workspace } from "./workspace";
export function Shell({ children, after }: { children: ReactNode; after?: ReactNode }) {
  const path = usePathname();
  const skip = (
    <a className="skip" href="#main">
      Skip to content
    </a>
  );
  if (shipPath(path, archiveOnly))
    return (
      <>
        {skip}
        {children}
      </>
    );
  return (
    <Workspace>
      {skip}
      <Navigation />
      <main id="main">{children}</main>
      {after}
    </Workspace>
  );
}
