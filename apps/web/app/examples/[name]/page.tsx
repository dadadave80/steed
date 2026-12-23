import { notFound } from "next/navigation";
import { Statement } from "../../../components/receipt";
import { example, samplePin } from "../../../lib/samples";

export const metadata = { title: "Saved Testnet receipt" };
export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ name: string }>;
  searchParams: Promise<{ revision?: string | string[] }>;
}) {
  const { name } = await params;
  const value = example(name, (await searchParams).revision);
  if (!value) notFound();
  return (
    <Statement
      key={value.archive.receipt.publicId}
      samplePath={"/examples/" + name}
      imported
      pin={samplePin}
      archive={value.archive}
      head={value.head}
    />
  );
}
