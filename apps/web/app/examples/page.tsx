import { ReceiptIndex } from "../../components/receipt-index";
import { expiryComparison, samplePin, sampleReceipts } from "../../lib/samples";
export const metadata = { title: "Testnet examples" };
export default function Examples() {
  return <ReceiptIndex saved={sampleReceipts()} pin={samplePin} compareExpiry={expiryComparison()} />;
}
