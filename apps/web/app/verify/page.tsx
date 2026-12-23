import { VerifyReceipt } from "../../components/verify";
import { archiveOnly } from "../../lib/mode";
import { release } from "../../lib/release";
import { sampleLink, samplePin, sampleReceipts } from "../../lib/samples";
export const metadata = { title: "Verify a receipt" };
export default async function Page() {
  const pin = archiveOnly ? samplePin : await release();
  const saved = sampleReceipts().map(({ publicId }) => ({ id: publicId, path: sampleLink(publicId)! }));
  return (
    <VerifyReceipt pin={pin} examplePin={!archiveOnly && pin ? samplePin : undefined} saved={saved} />
  );
}
