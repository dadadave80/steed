"use client";
import { type Deployment, digest, xlm } from "@steed/schema";
import type { DirectCloseStatus } from "@steed/sdk/direct-close";
import { ArrowRight, Check, RefreshCcw, Search } from "lucide-react";
import Link from "next/link";
import { useRef, useState } from "react";
import { archiveOnly } from "../lib/mode";
import { InputNotice, walletNotice } from "../lib/wallet-review";
import { mediumDate, Spinner, Transaction } from "./parts";
import { ContractLink, useWalletReview, WalletPanel } from "./wallet-review";
import "./budgets.css";

type Case = { key: string; label: string; id: string };
type Props = {
  live: Deployment | null;
  saved: Deployment;
  cases: Case[];
  initial: string;
  initialOwner: string;
  sample: boolean;
};
type Source = "live" | "budget" | "saved";
type Loaded = {
  status: DirectCloseStatus;
  client: ReturnType<typeof import("@steed/sdk/direct-close").directClose>;
};
function Result({
  loaded,
  review,
  readOnly,
  reload,
  busy,
  confirm,
  hash,
}: {
  loaded: Loaded;
  review: ReturnType<typeof useWalletReview>;
  readOnly: boolean;
  busy: boolean;
  reload: () => Promise<void>;
  confirm: () => void;
  hash?: string;
}) {
  const { client, status: s } = loaded;
  const disabled = busy || review.blocked;
  const prepare = () =>
    review.prepare(async (signer) => {
      const request = await client.prepare(signer, s.id);
      return {
        request,
        label: "Return unused funds",
        target: s.core,
        check: (signed) => client.checkSigned(request, signed),
        submit: async (signed) => (await client.submit(request, signed)).confirmed.hash,
        refresh: reload,
      };
    });
  const empty = s.totalRefund === "0";
  return (
    <div className="direct-status">
      <p className="budget-eyebrow">
        Ledger {s.ledger} · {mediumDate(s.ledgerTime)}
      </p>
      <h2>
        {empty
          ? "No unused balance"
          : s.closed
            ? "Funds returned"
            : s.ready
              ? "Ready to return"
              : "Filing still open"}
      </h2>
      <p className="direct-amount">
        {xlm(s.totalRefund)} <small>XLM</small>
      </p>
      <dl className="direct-values">
        <div>
          <dt>{s.closed ? "Fees returned" : "Unearned fees"}</dt>
          <dd>{xlm(s.feeRefund)} XLM</dd>
        </div>
        <div>
          <dt>{s.closed ? "Principal returned" : "Unspent principal"}</dt>
          <dd>{xlm(s.principalRefund)} XLM</dd>
        </div>
        <div>
          <dt>Filing deadline</dt>
          <dd>{mediumDate(s.claimEnd)}</dd>
        </div>
        <div>
          <dt>Fixed sponsor</dt>
          <dd>
            <code>{s.sponsor}</code>
          </dd>
        </div>
        <div>
          <dt>Agreement</dt>
          <dd>
            <code>{s.id}</code>
          </dd>
        </div>
      </dl>
      {empty ? (
        <p>The agreement has no remaining reserve to refund.</p>
      ) : s.closed ? (
        <>
          {hash ? (
            <p className="direct-success">
              <Check size={16} aria-hidden />
              Transfer verified <Transaction hash={hash} />
            </p>
          ) : (
            <button className="btn secondary" type="button" disabled={disabled} onClick={confirm}>
              Verify the refund <Search size={16} aria-hidden />
            </button>
          )}
        </>
      ) : s.ready && !readOnly ? (
        <>
          <p>
            Anyone may call close. Only the sponsor above receives the balance. Your wallet pays the
            network fee.
          </p>
          <WalletPanel review={review} locked={busy} />
          {review.wallet && (
            <button className="btn primary" type="button" disabled={disabled} onClick={prepare}>
              Review refund <ArrowRight size={17} aria-hidden />
            </button>
          )}
        </>
      ) : (
        <p>
          {s.ready
            ? "This example is read-only. Check the deployment before using a wallet."
            : "This balance can change before filing closes. Refresh after the deadline to check the final refund."}
        </p>
      )}
      {(!s.ready || s.closed || readOnly) && review.receipt && (
        <WalletPanel review={review} locked={busy} />
      )}
      <button className="btn ghost" type="button" onClick={reload} disabled={disabled}>
        <RefreshCcw aria-hidden size={17} /> Refresh balance
      </button>
    </div>
  );
}

export function Recovery({ live, saved, cases, initial, initialOwner, sample }: Props) {
  const [source, setSource] = useState<Source>(
    !live || sample ? "saved" : initialOwner ? "budget" : "live",
  );
  const [id, setId] = useState(initial || (!live ? cases[0]!.id : ""));
  const [owner, setOwner] = useState(initialOwner);
  const [loaded, record] = useState<Loaded>();
  const [error, fail] = useState("");
  const [hash, setHash] = useState("");
  const [activity, set] = useState("");
  const lock = useRef(false);
  const pin = source === "saved" || !live ? saved : live;
  const readOnly = archiveOnly || source === "saved" || !live;
  const review = useWalletReview(!readOnly);
  const disabled = !!activity || review.blocked;
  const selected = cases.find((c) => c.id === id);
  function reset() {
    record(undefined);
    fail("");
    setHash("");
    review.clear();
  }
  async function read(retain = false) {
    if (lock.current) return;
    lock.current = true;
    set("Checking the agreement…");
    fail("");
    setHash("");
    try {
      const value = id.trim();
      if (!digest.safeParse(value).success || (source === "saved" && !selected))
        throw new InputNotice(
          "Use the 64-character agreement ID from the receipt, or choose a saved run.",
        );
      const { directClose, directCloseForBudget } = await import("@steed/sdk/direct-close");
      const client =
        source === "budget"
          ? directCloseForBudget(
              pin,
              (await import("@steed/sdk/dispatch")).dispatchAddress(pin, owner.trim()).address,
            )
          : directClose(pin);
      const status = await client.read(value);
      record({ client, status });
    } catch (e) {
      if (!retain) record(undefined);
      fail(walletNotice(e) + (retain ? " The balance shown is from the last successful read." : ""));
    } finally {
      lock.current = false;
      set("");
    }
  }
  async function confirm() {
    if (lock.current || !loaded) return;
    lock.current = true;
    set("Looking up the closing transaction…");
    fail("");
    try {
      setHash((await loaded.client.confirm(loaded.status.id)).confirmed.hash);
    } catch {
      fail(
        "Stellar couldn’t confirm the historical transfer. The saved example and ledger balance can still be inspected separately.",
      );
    } finally {
      lock.current = false;
      set("");
    }
  }
  return (
    <div className="budget-page">
      <header className="budget-intro">
        <div>
          <h1>Recover unused funds</h1>
          <p>
            Check an agreement directly on Stellar. After the filing deadline, anyone can return unused
            funds to the original sponsor.
          </p>
        </div>
        <Link href="/budgets" className="btn ghost">
          Dispatch budgets <ArrowRight size={17} aria-hidden />
        </Link>
      </header>
      <div className="direct-grid">
        <div className="direct-pane">
          <form
            className="direct-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!disabled) void read();
            }}
          >
            <label>
              Agreement source
              <select
                value={source}
                disabled={disabled}
                onChange={(e) => {
                  const v = e.currentTarget.value as Source;
                  reset();
                  setSource(v);
                  setId(v === "saved" ? cases[0]!.id : "");
                }}
              >
                {live && (
                  <>
                    <option value="live">Sponsored run</option>
                    <option value="budget">Dispatch budget</option>
                  </>
                )}
                <option value="saved">Saved Testnet examples</option>
              </select>
            </label>
            {source === "budget" && (
              <label>
                Budget owner address
                <input
                  autoComplete="off"
                  spellCheck={false}
                  autoCapitalize="off"
                  maxLength={56}
                  required
                  value={owner}
                  disabled={disabled}
                  placeholder="G…"
                  onChange={(e) => {
                    reset();
                    setOwner(e.currentTarget.value);
                  }}
                />
              </label>
            )}
            {source === "saved" ? (
              <label>
                Testnet example
                <select
                  value={selected?.id ?? ""}
                  required
                  disabled={disabled}
                  onChange={(e) => {
                    reset();
                    setId(e.currentTarget.value);
                  }}
                >
                  <option value="" disabled>
                    Choose a saved run
                  </option>
                  {cases.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <label>
                Agreement ID
                <input
                  value={id}
                  disabled={disabled}
                  autoComplete="off"
                  spellCheck={false}
                  autoCapitalize="off"
                  maxLength={64}
                  onChange={(e) => {
                    reset();
                    setId(e.currentTarget.value);
                  }}
                  required
                  placeholder="64 characters from your agreement"
                />
              </label>
            )}
            <p>
              {source === "saved"
                ? "Inspect a previously closed agreement. The saved example won’t ask you to sign anything."
                : "This sends the public agreement ID to Stellar Testnet RPC. No Steed session or backend is required."}
            </p>
            <button type="submit" className="btn primary" disabled={disabled}>
              Read Stellar <ArrowRight size={17} aria-hidden />
            </button>
            {activity && (
              <p role="status">
                <Spinner /> {activity}
              </p>
            )}
            {error && <p role="alert">{error}</p>}
            {source === "saved" && selected && (
              <Link className="inline-link" href={"/examples/" + selected.key}>
                View the saved receipt <ArrowRight size={15} aria-hidden />
              </Link>
            )}
          </form>
          <div className="direct-contract">
            <span>Settlement contract</span>
            <ContractLink address={pin.core} />
          </div>
        </div>
        <section className="direct-pane" aria-label="Refund status" aria-live="polite">
          {loaded ? (
            <Result
              loaded={loaded}
              readOnly={readOnly}
              review={review}
              reload={() => read(true)}
              confirm={confirm}
              busy={!!activity}
              hash={hash}
            />
          ) : (
            <div className="direct-empty">
              <p className="budget-eyebrow">Stellar Testnet</p>
              <h2>Where does a refund go?</h2>
              <p>
                The contract fixes the destination when a job is funded. Calling close can’t change the
                recipient, claw back earned fees or redirect a stipend.
              </p>
              <dl className="direct-values">
                <div>
                  <dt>Unused operator fees</dt>
                  <dd>To the sponsor</dd>
                </div>
                <div>
                  <dt>Unspent principal</dt>
                  <dd>To the sponsor</dd>
                </div>
                <div>
                  <dt>Already paid</dt>
                  <dd>Stays paid</dd>
                </div>
              </dl>
              <p>
                For a dispatch job, the budget is the sponsor. Its owner can withdraw the balance when
                the grant is inactive.
              </p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
