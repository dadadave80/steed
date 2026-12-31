import { VerifyReceipt } from "../../components/verify";
import { archiveOnly } from "../../lib/mode";
import { release } from "../../lib/release";
import { example, sampleLink, samplePin, sampleReceipts } from "../../lib/samples";
export const metadata = { title: archiveOnly ? "Verify a receipt" : "Check a link" };
export default async function Page() {
  const pin = archiveOnly ? samplePin : await release();
  const saved = sampleReceipts().map(({ publicId }) => ({ id: publicId, path: sampleLink(publicId)! }));
  return (
    <VerifyReceipt
      pin={pin}
      examplePin={!archiveOnly && pin ? samplePin : undefined}
      saved={saved}
      examples={{
        pin: samplePin,
        flight: example("delivery", "1")!.archive.receipt,
        payments: example("payments", "1")!.archive.receipt,
      }}
    />
  );
}
