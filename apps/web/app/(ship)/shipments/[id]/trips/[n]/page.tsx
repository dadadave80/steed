import { notFound } from "next/navigation";
import { TripScreen } from "../../../../../../components/ship/trip";
import { RELEASE } from "../../../../../../lib/ship/release";

export default async function Page({ params }: { params: Promise<{ id: string; n: string }> }) {
  if (RELEASE === "trip") notFound();
  const { id, n } = await params;
  if (!/^[1-9]\d?$/.test(n)) notFound();
  return <TripScreen id={id} position={Number(n)} />;
}
