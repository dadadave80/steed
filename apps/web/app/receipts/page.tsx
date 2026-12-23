import { ReceiptIndex } from "../../components/receipt-index";
import { archiveOnly } from "../../lib/mode";
import { sampleReceipts } from "../../lib/samples";
export const metadata = { title: "Your receipts" };
export default function Page() {
  return <ReceiptIndex saved={archiveOnly ? sampleReceipts() : undefined} />;
}
