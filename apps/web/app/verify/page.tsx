import { VerifyReceipt } from "../../components/verify";
import { archiveOnly } from "../../lib/mode";
import { release } from "../../lib/release";
import { samplePin } from "../../lib/samples";
export const metadata = { title: "Verify a receipt" };
export default async function Page() {
  const pin = archiveOnly ? samplePin : await release();
  return <VerifyReceipt pin={pin} examplePin={!archiveOnly && pin ? samplePin : undefined} />;
}
