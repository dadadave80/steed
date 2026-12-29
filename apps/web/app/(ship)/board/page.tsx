import { notFound } from "next/navigation";
import { Board } from "../../../components/ship/board";
import { RELEASE } from "../../../lib/ship/release";

export const metadata = { title: "Board" };
export default function Page() {
  if (RELEASE === "trip") notFound();
  return <Board />;
}
