import { notFound } from "next/navigation";
import { ReportScreen } from "../../../../../../../components/ship/report";
import { RELEASE } from "../../../../../../../lib/ship/release";

export async function generateMetadata({ params }: { params: Promise<{ n: string }> }) {
  const { n } = await params;
  return { title: `Trip ${n}, report a problem` };
}
export default async function Page({ params }: { params: Promise<{ id: string; n: string }> }) {
  if (RELEASE === "trip") notFound();
  const { id, n } = await params;
  if (!/^[1-9]\d?$/.test(n)) notFound();
  return <ReportScreen id={id} position={Number(n)} />;
}
