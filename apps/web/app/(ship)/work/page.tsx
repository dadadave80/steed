import { notFound } from "next/navigation";
import { Work } from "../../../components/ship/work";
import { RELEASE } from "../../../lib/ship/release";

export default function Page() {
  if (RELEASE === "trip") notFound();
  return <Work />;
}
