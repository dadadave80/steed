import { notFound } from "next/navigation";
import { Invite } from "../../../components/ship/invite";
import { RELEASE } from "../../../lib/ship/release";

export const metadata = { title: "Invitation" };
export default function Page() {
  if (RELEASE === "trip") notFound();
  return <Invite />;
}
