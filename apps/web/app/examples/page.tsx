import { ReceiptIndex } from "../../components/receipt-index";
import { sampleReceipts } from "../../lib/samples";
export const metadata = { title: "Testnet examples" };
export default function Examples() {
  return <ReceiptIndex saved={sampleReceipts()} />;
}
