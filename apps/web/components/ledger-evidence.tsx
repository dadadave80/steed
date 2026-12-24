"use client";
import { type Deployment, type Receipt, xlm } from "@steed/schema";
import { ArrowUpRight } from "lucide-react";
import { useEffect, useState } from "react";
import { returnedAmount } from "../lib/receipts";
import { savedTransfers } from "../lib/sample-transfers";
import "./ledger-evidence.css";

const explorer = "https://stellar.expert/explorer/testnet/";
function ExplorerLink({ path, value, label }: { path: string; value: string; label: string }) {
  return (
    <a className="inline-link ledger-id" target="_blank" rel="noreferrer" href={explorer + path}>
      <span className="sr-only">{label} on Stellar Expert, opens a new tab. </span>
      <span>{value}</span>
      <ArrowUpRight size={16} />
    </a>
  );
}

export function ContractRecord({ pin }: { pin: Deployment }) {
  if (pin.network !== "testnet") return null;
  // Stellar Expert displays both the address and Wasm hash on the contract details page.
  const path = "contract/" + pin.core;
  return (
    <dl className="contract-record">
      <div>
        <dt>Settlement contract</dt>
        <dd>
          <ExplorerLink path={path} value={pin.core} label="Contract" />
        </dd>
      </div>
      <div>
        <dt>Wasm SHA-256</dt>
        <dd>
          <ExplorerLink path={path} value={pin.coreHash} label="Contract code hash" />
        </dd>
      </div>
    </dl>
  );
}

// Only a curated example or a public receipt can trigger this read. A local file never
// leaves the browser without consent. Checking the head alone does not verify a receipt.
export function LedgerRevision({ pin, receipt }: { pin: Deployment; receipt: Receipt }) {
  const [revision, setRevision] = useState<number | null | undefined>(undefined);
  const id = receipt.agreement.id;
  const ledger = receipt.confirmed?.ledger;
  useEffect(() => {
    let active = true;
    const timeout = setTimeout(() => {
      if (active) setRevision(null);
    }, 12000);
    const check = async () => {
      try {
        const { testnetRpc } = await import("@steed/sdk/rpc");
        if (!active) return;
        const rpc = testnetRpc("https://soroban-testnet.stellar.org", pin);
        const job = await rpc.readJob(id, ledger);
        if (active) setRevision(job.revision);
      } catch {
        if (active) setRevision(null);
      } finally {
        clearTimeout(timeout);
      }
    };
    void check();
    return () => {
      active = false;
      clearTimeout(timeout);
    };
  }, [pin, id, ledger]);
  return (
    <span role="status">
      {revision === undefined
        ? "Checking the current revision on Stellar…"
        : !revision || revision < receipt.revision
          ? "Current state unknown. Check again when Stellar is available."
          : revision > receipt.revision
            ? `Stellar lists revision ${revision}. The amounts below are historical.`
            : `Stellar lists revision ${revision}. Use the checks below to verify settlement.`}
    </span>
  );
}

export function LedgerEvidence({
  pin,
  receipt,
  history,
  saved,
  fromFile = false,
}: {
  pin: Deployment;
  receipt: Receipt;
  history: Receipt[];
  saved: boolean;
  fromFile?: boolean;
}) {
  if (pin.network !== "testnet" || !receipt.confirmed) return null;
  const through = receipt.confirmed.ledger;
  const refs = saved ? savedTransfers(receipt.agreement.id) : undefined;
  const rows = [receipt, ...history].flatMap((r) => {
    if (!r.confirmed) return [];
    return [
      {
        hash: r.confirmed.hash,
        ledger: r.confirmed.ledger,
        title: r.action === "close" ? "Sponsor refund" : "Fee released",
        note: "Revision " + r.revision,
        stroops: r.action === "close" ? String(returnedAmount(r)) : r.delta,
      },
    ];
  });
  if (refs) {
    rows.push({ ...refs.funding, title: "Escrow funded", note: "Sponsor" });
    if (refs.seal && refs.seal.ledger < through)
      rows.push({ ...refs.seal, title: "Handoff recorded", note: "Signed simulation" });
    for (const [i, tx] of refs.principal.entries()) {
      if (tx.ledger < through) rows.push({ ...tx, title: "Stipend sent", note: "Transfer " + (i + 1) });
    }
  }
  rows.sort((a, b) => a.ledger - b.ledger);
  return (
    <section className="ledger-evidence" aria-labelledby="ledger-heading" id="transactions">
      <h2 id="ledger-heading">Follow the funds</h2>
      <p>
        {fromFile
          ? "These settlement amounts and hashes come from your file. Check them before relying on them."
          : `Escrow movements through revision ${receipt.revision}. Each line shows the amount moved in that transaction.`}{" "}
        Open a hash on Stellar Expert to inspect the Testnet record.
      </p>
      <ol>
        {rows.map(({ hash, title, ledger, note, stroops }) => (
          <li key={hash}>
            <div>
              {title}
              <small>{note}</small>
            </div>
            <div className="ledger-amount">
              {xlm(stroops)} XLM<small>{BigInt(stroops).toLocaleString("en-US")} stroops</small>
            </div>
            <div>
              <ExplorerLink path={"tx/" + hash} value={hash} label={title} />
              <small>Ledger {ledger}</small>
            </div>
          </li>
        ))}
      </ol>
      <ContractRecord pin={pin} />
    </section>
  );
}
