import { VerifyReceipt } from "../../components/verify";
import { release } from "../../lib/release";
export const metadata = { title: "Verify a receipt" };
export default async function Page() {
  return <VerifyReceipt pin={await release()} />;
}
