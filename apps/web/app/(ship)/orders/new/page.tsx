import { notFound } from "next/navigation";
import { OrderForm } from "../../../../components/ship/order";
import { RELEASE } from "../../../../lib/ship/release";

export const metadata = { title: "Write an order" };
export default function Page() {
  if (RELEASE === "trip") notFound();
  return <OrderForm />;
}
