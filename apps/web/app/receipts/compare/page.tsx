import { CompareReceipts } from "../../../components/receipt-index";
import { archiveOnly } from "../../../lib/mode";
import { comparisonRequest } from "../../../lib/samples";

export const metadata = { title: "Compare receipts" };
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ ids?: string | string[] }>;
}) {
  const { ids } = await searchParams;
  return <CompareReceipts {...comparisonRequest(ids, archiveOnly)} />;
}
