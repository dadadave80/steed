import { ProofLab } from "../../components/proof-lab";

export const metadata = { title: "Proof lab" };
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ case?: string | string[] }>;
}) {
  const query = await searchParams;
  return (
    <ProofLab
      key={query.case === "payments" ? "payments" : "mission"}
      policy={query.case === "payments" ? "payments" : "mission"}
    />
  );
}
