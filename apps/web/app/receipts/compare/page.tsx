import { CompareReceipts } from "../../../components/receipt-index";
export const metadata = { title: "Compare receipts" };
export default async function Page({ searchParams }: { searchParams: Promise<{ ids?: string }> }) {
  const { ids } = await searchParams;
  return <CompareReceipts ids={typeof ids === "string" ? ids.split(",") : []} />;
}
