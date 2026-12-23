import { CompareReceipts } from "../../../components/receipt-index";
import { examplePair } from "../../../lib/samples";
export const metadata = { title: "Compare receipts" };
export default async function Page({ searchParams }: { searchParams: Promise<{ ids?: string }> }) {
  const { ids } = await searchParams;
  const values = typeof ids === "string" ? ids.split(",") : [];
  return <CompareReceipts ids={values} saved={examplePair(values)} />;
}
