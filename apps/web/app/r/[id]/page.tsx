import { notFound, redirect } from "next/navigation";
import { PublicReceipt } from "../../../components/receipt";
import { archiveOnly } from "../../../lib/mode";
import { release } from "../../../lib/release";
import { sampleLink } from "../../../lib/samples";

export const metadata = { title: "Public settlement receipt", robots: { index: false, follow: false } };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const example = sampleLink(id);
  if (example) redirect(example);
  if (archiveOnly) notFound();
  return <PublicReceipt key={id} id={id} pin={await release()} />;
}
