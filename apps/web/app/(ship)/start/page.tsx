import { notFound } from "next/navigation";
import { Home } from "../../../components/ship/home";
import { RELEASE } from "../../../lib/ship/release";

export const metadata = { title: "Sign in" };
/** Only old links lead here. Signing in lies over Home, as it does over every page. */
export default function Page() {
  if (RELEASE === "trip") notFound();
  return <Home signIn />;
}
