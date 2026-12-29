// SPDX-License-Identifier: GPL-3.0-only
import { Exhibits } from "../components/exhibits";
import { SettlementBook } from "../components/settlement-story";
import { settlementStories } from "../lib/settlement-story";

export default function Home() {
  return (
    <>
      <Exhibits />
      <SettlementBook cases={settlementStories()} />
    </>
  );
}
