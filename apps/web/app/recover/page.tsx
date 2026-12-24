import { digest } from "@steed/schema";
import { Recovery } from "../../components/recovery";
import { archiveOnly } from "../../lib/mode";
import { release } from "../../lib/release";
import { example, samplePin } from "../../lib/samples";
export const metadata = { title: "Recover unused funds" };
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ id?: string; owner?: string; example?: string }>;
}) {
  const query = await searchParams;
  const active = archiveOnly ? null : await release();
  const current = active?.network === "testnet" ? active : null;
  const examples = [
    ["delivery", "25 XLM · Route bonus"],
    ["missing-handoff", "100 XLM · No handoff"],
    ["partial-refund", "11 XLM · Missing stipend"],
    ["unfiled-correction", "1 XLM · Unclaimed correction"],
  ] as const;
  const cases = examples.map(([key, label]) => ({
    key,
    label,
    id: example(key)!.archive.receipt.agreement.id,
  }));
  const sample = cases.find((c) => c.key === query.example);
  const id = digest.safeParse(query.id);
  // A URL may suggest a job, never the contract, deployment, transaction or fee.
  const initial = sample?.id ?? (current && id.success ? id.data : "");
  const owner =
    current && typeof query.owner === "string" && /^G[A-Z2-7]{55}$/.test(query.owner) ? query.owner : "";
  return (
    <Recovery
      key={[initial, owner, current?.core, sample?.key].join(".")}
      live={current}
      saved={samplePin}
      cases={cases}
      initial={initial}
      initialOwner={owner}
      sample={!!sample}
    />
  );
}
