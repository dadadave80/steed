import { notFound } from "next/navigation";
import { Payments } from "../../../components/payments";
import { archiveOnly } from "../../../lib/mode";
export const metadata = { title: "Payment run" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  if (archiveOnly) notFound();
  const { id } = await params;
  return <Payments id={id} />;
}
