import { ReceiptIndex } from "../../components/receipt-index";
import { expiryComparison, samplePaths, samplePin, sampleReceipts } from "../../lib/samples";
export const metadata = { title: "Testnet examples" };
export default function Examples() {
  return (
    <ReceiptIndex
      paths={samplePaths()}
      saved={sampleReceipts()}
      pin={samplePin}
      compareExpiry={expiryComparison()}
    />
  );
}
