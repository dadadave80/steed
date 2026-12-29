import { notFound } from "next/navigation";
import { Start } from "../../../components/ship/start";
import { RELEASE } from "../../../lib/ship/release";

export const metadata = { title: "Sign in" };
export default function Page() {
  if (RELEASE === "trip") notFound();
  return <Start />;
}
