import { notFound } from "next/navigation";
import { PublicPage } from "../../../../components/ship/public-page";
import { RELEASE } from "../../../../lib/ship/release";

export const metadata = { title: "Shared shipment" };
export default async function Page({ params }: { params: Promise<{ shipmentId: string }> }) {
  if (RELEASE === "trip") notFound();
  const { shipmentId } = await params;
  return <PublicPage shipmentId={shipmentId} />;
}
