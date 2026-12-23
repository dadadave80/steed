import { Mission } from "../../../components/mission";
export const metadata = { title: "Mission control" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Mission id={id} key={id} />;
}
