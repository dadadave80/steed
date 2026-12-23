import { notFound } from "next/navigation";
import { Mission } from "../../../components/mission";
import { archiveOnly } from "../../../lib/mode";
export const metadata = { title: "Mission control" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  if (archiveOnly) notFound();
  const { id } = await params;
  return <Mission id={id} key={id} />;
}
