import { notFound } from "next/navigation";
import { Plan } from "../../../../../components/ship/plan";
import { RELEASE } from "../../../../../lib/ship/release";

export const metadata = { title: "Plan the trips" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  if (RELEASE === "trip") notFound();
  const { id } = await params;
  return <Plan id={id} />;
}
