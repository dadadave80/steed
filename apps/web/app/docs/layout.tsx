import type { ReactNode } from "react";
import { shipFonts } from "../../components/ship/fonts";
import ProductFrame from "../../components/ship/product-frame";

/** The guide is set in the shipments' type, so their fonts are known to the page and not only to its header. */
export default function DocsLayout({ children }: { children: ReactNode }) {
  return (
    <ProductFrame>
      <div className={shipFonts}>{children}</div>
    </ProductFrame>
  );
}
