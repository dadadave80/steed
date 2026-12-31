import { notFound } from "next/navigation";
import { ResultPage } from "../../../components/ship/result-page";
import { ON } from "../../../lib/ship/private/on";
import { RELEASE } from "../../../lib/ship/release";

export const metadata = {
  title: "Result",
  robots: { index: false, follow: false },
  referrer: "no-referrer" as const,
};
export default function Page() {
  if (RELEASE === "trip") notFound();
  if (!ON.result) notFound();
  return <ResultPage />;
}
