import { notFound } from "next/navigation";
import { Arrivals } from "../../../components/ship/arrivals";
import { RELEASE } from "../../../lib/ship/release";

export const metadata = { title: "Arrivals" };
export default function Page() {
  if (RELEASE === "trip") notFound();
  return <Arrivals />;
}
