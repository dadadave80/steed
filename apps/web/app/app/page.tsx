import Link from "next/link";
import { Exhibits } from "../../components/exhibits";
import { SettlementBook } from "../../components/settlement-story";
import { archiveOnly } from "../../lib/mode";
import { settlementStories } from "../../lib/settlement-story";
export const metadata = { title: "Execution desk" };
export default function Desk() {
  return (
    <>
      {!archiveOnly && (
        <p className="px-(--pad) pt-4 text-(--muted)">
          These are Steed’s earlier demos. They still run.{" "}
          <Link className="font-semibold text-(--text) underline" href="/">
            Shipments
          </Link>
        </p>
      )}
      <Exhibits desk />
      <SettlementBook cases={settlementStories()} />
    </>
  );
}
