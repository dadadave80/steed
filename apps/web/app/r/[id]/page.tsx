import { redirect } from "next/navigation";
import { PublicReceipt } from "../../../components/receipt";
import { release } from "../../../lib/release";
import { sampleLink } from "../../../lib/samples";

export const metadata = { title: "Public settlement receipt", robots: { index: false, follow: false } };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const example = sampleLink(id);
  if (example) redirect(example);
  return <PublicReceipt key={id} id={id} pin={await release()} />;
}
