import { PairPicker } from "../../../components/pair-picker";
import { CompareReceipts } from "../../../components/receipt-index";
import { archiveOnly } from "../../../lib/mode";
import { comparisonRequest, example, sampleLink, sampleReceipts } from "../../../lib/samples";

export const metadata = { title: "Compare receipts", robots: { index: false, follow: false } };
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ ids?: string | string[]; first?: string | string[] }>;
}) {
  const { ids, first } = await searchParams;
  if (ids !== undefined)
    return <CompareReceipts key={JSON.stringify(ids)} {...comparisonRequest(ids, archiveOnly)} />;
  const primary =
    typeof first === "string" && /^[0-9a-f]{38}$/.test(first) && (!archiveOnly || sampleLink(first))
      ? first
      : "";
  const id = (name: string, revision?: string) => example(name, revision)!.archive.receipt.publicId;
  return (
    <PairPicker
      key={primary}
      first={primary}
      saved={sampleReceipts().map(({ publicId }) => ({ id: publicId, path: sampleLink(publicId)! }))}
      cases={[
        {
          label: "Two flights",
          detail: "See which delivery earned the route bonus.",
          ids: [id("clean"), id("delivery", "1")],
        },
        {
          label: "Held, then returned",
          detail: "Follow the 25 XLM after the deadline.",
          ids: [id("delivery", "1"), id("delivery")],
        },
        {
          label: "The fourth payment",
          detail: "Check how one more transfer changed the fee.",
          ids: [id("payments", "1"), id("payments")],
        },
        {
          label: "Why 11 XLM or 1 XLM?",
          detail: "Compare a missed stipend with a paid stipend whose claim was never filed.",
          ids: [id("partial-refund"), id("unfiled-correction")],
        },
        {
          label: "One settlement contract",
          detail: "Compare a delivery with a disbursement.",
          ids: [id("delivery"), id("payments")],
        },
      ]}
    />
  );
}
