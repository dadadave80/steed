import Link from "next/link";

export function FundingNotice({ message, retry }: { message: string | null; retry: () => void }) {
  if (!message) return null;
  return (
    <div>
      <p role="status" className="warn">
        {message}
      </p>
      <button type="button" className="text-btn" onClick={retry}>
        Check again
      </button>{" "}
      <Link className="inline-link" href="/examples">
        Open saved receipts
      </Link>
    </div>
  );
}
