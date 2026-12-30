import Link from "next/link";

export const metadata = { title: "Page not found" };
/** The archive holds the earlier demos alone, and their desk is its way back. */
export default function NotFound() {
  return (
    <div className="empty-page">
      <h1>Page not found</h1>
      <p>Check the link or open your execution desk to find a case.</p>
      <Link className="btn primary" href="/app">
        Open desk
      </Link>
    </div>
  );
}
