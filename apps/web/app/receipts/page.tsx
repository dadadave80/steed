import { ReceiptIndex } from "../../components/receipt-index";
import { archiveOnly } from "../../lib/mode";
import { expiryComparison, samplePaths, samplePin, sampleReceipts } from "../../lib/samples";
export const metadata = { title: "Your receipts" };
export default function Page() {
  return archiveOnly ? (
    <ReceiptIndex
      saved={sampleReceipts()}
      paths={samplePaths()}
      pin={samplePin}
      compareExpiry={expiryComparison()}
    />
  ) : (
    <ReceiptIndex />
  );
}
