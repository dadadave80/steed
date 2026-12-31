import { notFound } from "next/navigation";
import { OrderForm } from "../../../../components/ship/order";
import { RELEASE } from "../../../../lib/ship/release";

export const metadata = { title: "Write an order" };
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ copy?: string | string[] }>;
}) {
  if (RELEASE === "trip") notFound();
  const { copy } = await searchParams;
  return <OrderForm copy={typeof copy === "string" ? copy : undefined} />;
}
