import { notFound } from "next/navigation";
import { ShipmentScreen } from "../../../../components/ship/shipment";
import { RELEASE } from "../../../../lib/ship/release";

export const metadata = { title: "Shipment" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  if (RELEASE === "trip") notFound();
  const { id } = await params;
  return <ShipmentScreen id={id} />;
}
