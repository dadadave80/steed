import { PublicReceipt } from "../../../components/receipt";
import { release } from "../../../lib/release";

export const metadata = { title: "Public settlement receipt", robots: { index: false, follow: false } };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <PublicReceipt key={id} id={id} pin={await release()} />;
}
