import { VerifyReceipt } from "../../components/verify";
import { archiveOnly } from "../../lib/mode";
import { release } from "../../lib/release";
import { samplePin } from "../../lib/samples";
export const metadata = { title: "Verify a receipt" };
export default async function Page() {
  return <VerifyReceipt pin={archiveOnly ? samplePin : await release()} />;
}
