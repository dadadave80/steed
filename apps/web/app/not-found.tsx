import Link from "next/link";
import { archiveOnly } from "../lib/mode";
export const metadata = { title: "Page not found" };
export default function NotFound() {
  // The archive holds the earlier demos alone, and their desk is its way back.
  const [line, to, go] = archiveOnly
    ? ["Check the link or open your execution desk to find a case.", "/app", "Open desk"]
    : ["There is no page at this address.", "/", "Go to Shipments"];
  return (
    <div className="empty-page">
      <h1>Page not found</h1>
      <p>{line}</p>
      <Link className="btn primary" href={to}>
        {go}
      </Link>
    </div>
  );
}
