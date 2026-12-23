import { Payments } from "../../../components/payments";
export const metadata = { title: "Payment run" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Payments id={id} />;
}
