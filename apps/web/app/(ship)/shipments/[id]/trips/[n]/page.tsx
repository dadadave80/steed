import { notFound } from "next/navigation";
import { TripScreen } from "../../../../../../components/ship/trip";

export default async function Page({ params }: { params: Promise<{ id: string; n: string }> }) {
  const { id, n } = await params;
  if (!/^[1-9]\d?$/.test(n)) notFound();
  return <TripScreen id={id} position={Number(n)} />;
}
