import Link from "next/link";
import "../../components/ship/calm.css";

export const metadata = { title: "Page not found" };
/** What stands in the frame where there is no page. */
export default function NoPage() {
  return (
    <div className="calm">
      <div className="words alone">
        <h1>Page not found.</h1>
        <p className="lead">There is no page at this address.</p>
        <div className="act">
          <Link className="press main" href="/">
            Go to the start page
          </Link>
        </div>
      </div>
    </div>
  );
}
