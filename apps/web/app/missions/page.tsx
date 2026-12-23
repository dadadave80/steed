import { Mission } from "../../components/mission";
export const metadata = { title: "Dispatch a drone" };
export default async function Page({ searchParams }: { searchParams: Promise<{ route?: string }> }) {
  const clean = (await searchParams).route === "clean";
  return <Mission key={String(clean)} clean={clean} />;
}
