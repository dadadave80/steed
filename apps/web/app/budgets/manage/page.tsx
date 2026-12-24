import Link from "next/link";
import { notFound } from "next/navigation";
import { BudgetManager } from "../../../components/budget-manager";
import { archiveOnly } from "../../../lib/mode";
import { release } from "../../../lib/release";

export const metadata = { title: "Manage a budget" };
export default async function Page() {
  if (archiveOnly) notFound();
  const pin = await release();
  if (pin?.network !== "testnet")
    return (
      <section className="empty-page">
        <h1>A Stellar Testnet deployment is required</h1>
        <p>
          Wallet actions are unavailable on this build. Inspect the saved budget to see a deposit, grant,
          claim, refund and withdrawal.
        </p>
        <Link href="/budgets" className="btn primary">
          Open saved budget
        </Link>
      </section>
    );
  return <BudgetManager release={pin} />;
}
