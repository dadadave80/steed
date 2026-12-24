import { xlm } from "@steed/schema";
import { ArchivedMission, type FlightExample, Mission } from "../../components/mission";
import { archiveOnly } from "../../lib/mode";
import { example } from "../../lib/samples";

export const metadata = { title: archiveOnly ? "Cross-bay delivery" : "Dispatch a drone" };

// The replay needs the decision and its ledger times, never proof bytes or
// raw signed records. Revision one is the original settlement in all cases.
function summarize(name: FlightExample["name"]): FlightExample {
  const saved = example(name, "1");
  const row = saved?.archive.receipt;
  if (!row?.confirmed || !saved?.head.confirmed || row.agreement.kind !== "mission")
    throw new Error("Missing confirmed flight example");
  return {
    name,
    outcome: row.outcome,
    paid: xlm(row.fees.paid),
    held: xlm(row.fees.held),
    returned: xlm(saved.head.fees.refunded),
    workEnd: row.agreement.workEnd,
    claimEnd: row.agreement.claimEnd,
    settledAt: saved.head.confirmed.closedAt,
    ledger: row.confirmed.ledger,
  };
}

export default async function Page({ searchParams }: { searchParams: Promise<{ route?: string }> }) {
  const { route } = await searchParams;
  const clean = route === "clean";
  if (archiveOnly) {
    const initial = clean || route === "missing-handoff" ? route : "delivery";
    return (
      <ArchivedMission
        key={initial}
        initial={initial}
        examples={{
          delivery: summarize("delivery"),
          clean: summarize("clean"),
          "missing-handoff": summarize("missing-handoff"),
        }}
      />
    );
  }
  return <Mission key={String(clean)} clean={clean} />;
}
