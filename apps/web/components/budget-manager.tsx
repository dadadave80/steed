"use client";
import { type Deployment, digest, xlm } from "@steed/schema";
import {
  type DispatchAction,
  type DispatchPin,
  type DispatchSnapshot,
  dispatchAddress,
  dispatchBudget,
  dispatchReserve,
  type JobSpec,
  jobId,
  NoActiveBudget,
} from "@steed/sdk/dispatch";
import { ArrowRight, ArrowUpRight, Check, Plus, RefreshCcw } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  exactAmount,
  matchesPlan,
  planFromFile,
  readPlanFile,
  type StipendPlan,
} from "../lib/budget-plan";
import { archiveOnly } from "../lib/mode";
import { InputNotice, walletNotice } from "../lib/wallet-review";
import { GrantComposer, PlanDetail } from "./budget-grant";
import { BudgetWork } from "./budget-work";
import { CopyValue, mediumDate, Spinner } from "./parts";
import { ContractLink, useWalletReview, WalletPanel } from "./wallet-review";
import "./budgets.css";
import "./direct-wallet.css";
import "./budget-manager.css";

type Mode = "guide" | "topUp" | "withdraw" | "grant" | "work" | "stop";
const labels = {
  deploy: "Create budget",
  topUp: "Deposit",
  grant: "Authorize jobs",
  launch: "Fund job",
  stop: "Stop work",
  cancel: "Cancel grant",
  withdraw: "Withdraw",
};
type Prepare = (a: DispatchAction) => void;

function Slots({
  s,
  prepare,
  owner,
  dispatcher,
  disabled,
  local,
  open,
}: {
  s: DispatchSnapshot;
  prepare: Prepare;
  owner: boolean;
  dispatcher: boolean;
  disabled: boolean;
  local?: StipendPlan;
  open: (plan: JobSpec) => void;
}) {
  const remaining = BigInt(s.cap) - BigInt(s.committed);
  return (
    <div className="direct-pane">
      <h2>Approved jobs</h2>
      {s.plans.map((plan, i) => {
        const used = Boolean(s.used & (1 << i));
        const fits = dispatchReserve(plan) <= remaining;
        const funded = dispatchReserve(plan) <= BigInt(s.balance);
        const id = jobId(s.core, s.address, plan.nonce);
        const held = xlm(dispatchReserve(plan));
        const activeFile = local && matchesPlan(plan, local);
        const reason = used
          ? "Launched"
          : s.cancelled
            ? "Grant cancelled"
            : s.ledgerTime >= s.expiresAt
              ? "Grant expired"
              : !fits
                ? "Exceeds gross cap"
                : !funded
                  ? "Deposit required"
                  : !dispatcher
                    ? "Dispatcher approval required"
                    : "Ready to launch";
        return (
          <div className="slot" key={id}>
            <PlanDetail core={s.core} plan={plan} index={i} />
            <p>
              {used && <Check size={16} aria-hidden />}
              {reason}
            </p>
            {!used && dispatcher && s.active && fits && funded && (
              <button
                type="button"
                className="btn primary"
                disabled={disabled}
                onClick={() => prepare({ method: "launch", generation: s.generation, slot: i })}
              >
                Review {held} XLM launch <ArrowRight size={16} aria-hidden />
              </button>
            )}
            {used && plan.source === "contract" && (
              <button
                type="button"
                className="btn secondary"
                disabled={disabled}
                onClick={() => open(plan)}
              >
                {activeFile ? "Open stipend job" : "Load a private plan"}
              </button>
            )}
            {used && owner && (
              <button
                type="button"
                className="btn ghost"
                disabled={disabled}
                onClick={() => prepare({ method: "stop", id })}
              >
                Review spending stop
              </button>
            )}
            {used && (
              <Link className="inline-link" href={"/recover?owner=" + s.owner + "&id=" + id}>
                Check refund <ArrowUpRight size={16} aria-hidden />
              </Link>
            )}
          </div>
        );
      })}
      {owner && s.active && (
        <button
          type="button"
          className="btn ghost"
          disabled={disabled}
          onClick={() => prepare({ method: "cancel", generation: s.generation })}
        >
          Review grant cancellation
        </button>
      )}
      <p>
        Cancellation blocks new launches. Stopping work affects a funded job. Earned fees can still be
        claimed within the filing window.
      </p>
    </div>
  );
}

function Tips() {
  return (
    <section className="direct-pane budget-instructions">
      <p className="budget-eyebrow">Testnet only</p>
      <h2>Run a job from your wallet</h2>
      <p>
        Create one budget for your Stellar account. You can act as both sponsor and dispatcher or
        authorize someone else.
      </p>
      <ol>
        <li>
          <strong>Deposit 44 XLM</strong>
          <p>Reserve 40 for stipends and 4 for the operator. Keep extra Testnet XLM for network fees.</p>
        </li>
        <li>
          <strong>Choose the recipients</strong>
          <p>Save your private payment plan. Approve a dispatcher, then launch the job.</p>
        </li>
        <li>
          <strong>Send and prove</strong>
          <p>
            Sign each stipend and prove the transfers in this browser. Return any unused funds after
            filing closes.
          </p>
        </li>
      </ol>
      <Link href="/budgets" className="inline-link">
        Follow a saved example <ArrowRight size={17} aria-hidden />
      </Link>
    </section>
  );
}

function Amount({
  mode,
  prepare,
  s,
  disabled,
}: {
  mode: "topUp" | "withdraw";
  prepare: Prepare;
  s: DispatchSnapshot;
  disabled: boolean;
}) {
  const deposit = mode === "topUp";
  const [amount, setAmount] = useState(deposit ? "44" : xlm(s.balance));
  const [error, fail] = useState("");
  return (
    <form
      className="direct-form"
      onSubmit={(e) => {
        e.preventDefault();
        fail("");
        try {
          const n = exactAmount(amount);
          if (deposit) prepare({ method: "topUp", amount: n });
          else {
            if (BigInt(n) > BigInt(s.balance))
              throw new InputNotice("The withdrawal exceeds the available budget balance.");
            prepare({ method: "withdraw", amount: n, generation: s.generation });
          }
        } catch (e) {
          fail(walletNotice(e));
        }
      }}
    >
      <h2>{deposit ? "Deposit Testnet XLM" : "Return funds to owner"}</h2>
      <p>
        {deposit
          ? "This moves funds from your wallet into your budget. The dispatcher can only launch approved jobs."
          : "This returns the available balance to the fixed owner. Funds held by running jobs stay in escrow."}
      </p>
      <label>
        Amount in XLM
        <input
          type="text"
          inputMode="decimal"
          maxLength={16}
          value={amount}
          disabled={disabled}
          required
          onChange={(e) => setAmount(e.currentTarget.value)}
        />
      </label>
      {deposit && s.active && (
        <p>The current grant can use this deposit immediately. Check the approved jobs first.</p>
      )}
      {error && <p role="alert">{error}</p>}
      <button type="submit" className="btn primary" disabled={disabled}>
        {deposit ? "Review deposit" : "Review withdrawal"} <ArrowRight size={16} aria-hidden />
      </button>
    </form>
  );
}

export function BudgetManager({ release }: { release: Deployment }) {
  const review = useWalletReview(!archiveOnly && release.network === "testnet");
  const [input, setInput] = useState("");
  const [budget, setBudget] = useState<DispatchPin>();
  const [s, setSnapshot] = useState<DispatchSnapshot>();
  const [inactiveAt, setInactiveAt] = useState<number>();
  const [activity, setActivity] = useState("");
  const [issue, fail] = useState("");
  const [mode, setMode] = useState<Mode>("guide");
  const [local, keep] = useState<StipendPlan>();
  const [selectedJob, selectJob] = useState<JobSpec>();
  const [draft, stage] = useState<StipendPlan>();
  const [stopId, setStopId] = useState("");
  const slot = useRef<HTMLDivElement>(null);
  const walletArea = useRef<HTMLDivElement>(null);
  const lock = useRef(false);
  const address = review.wallet?.address;
  const owner = !!address && address === budget?.owner;
  const dispatcher = !!address && address === s?.dispatcher;
  const busy = !!activity || review.blocked;
  useEffect(() => {
    if (
      !review.approval &&
      (review.error || review.receipt?.status === "unknown" || review.receipt?.status === "failed")
    )
      walletArea.current?.scrollIntoView({ block: "nearest" });
  }, [review.approval, review.error, review.receipt]);

  function panel(m: Mode) {
    setMode(m);
    fail("");
    requestAnimationFrame(() => slot.current?.focus({ preventScroll: false }));
  }
  function openJob(plan?: JobSpec) {
    selectJob(plan);
    if (plan && local && !matchesPlan(plan, local)) keep(undefined);
    panel("work");
  }
  function clearPlans() {
    keep(undefined);
    selectJob(undefined);
    stage(undefined);
    setMode("guide");
    setStopId("");
  }
  async function refresh(newOwner: string = currentOwner()) {
    if (lock.current) return;
    lock.current = true;
    setActivity("Reading the budget directly on Stellar…");
    fail("");
    try {
      setSnapshot(undefined);
      setBudget(undefined);
      setInactiveAt(undefined);
      const selected = dispatchAddress(release, newOwner.trim());
      if (budget?.address !== selected.address) clearPlans();
      setBudget(selected);
      setInput(selected.owner);
      const live = await dispatchBudget(release, selected).read();
      setSnapshot(live);
      return live;
    } catch (e) {
      if (e instanceof NoActiveBudget) setInactiveAt(e.ledger);
      else fail(walletNotice(e));
    } finally {
      lock.current = false;
      setActivity("");
    }
  }
  function currentOwner() {
    return budget?.owner ?? input;
  }
  async function load(file: File) {
    if (!budget || lock.current) return;
    setActivity("Checking the private plan locally…");
    fail("");
    lock.current = true;
    try {
      const next = planFromFile(release.core, budget, await readPlanFile(file), selectedJob);
      keep(next);
      setMode("work");
    } catch (e) {
      fail(walletNotice(e));
    } finally {
      lock.current = false;
      setActivity("");
    }
  }
  function prepare(action: DispatchAction) {
    if (busy || !budget) return;
    const client = dispatchBudget(release, budget);
    void review.prepare(async (signer) => {
      const request = await client.prepare(signer, action);
      return {
        request,
        label: labels[action.method],
        target: action.method === "topUp" ? release.asset : budget.address,
        check: (signed) => client.checkSigned(request, signed),
        submit: (signed) => client.submit(request, signed),
        refresh: async (result) => {
          const state = await refresh(budget.owner);
          if (!state || result !== "confirmed") return;
          if (action.method === "grant") {
            if (draft && state.plans.some((plan) => matchesPlan(plan, draft))) keep(draft);
            stage(undefined);
          }
          if (action.method === "launch" && state.generation === action.generation) {
            const launched = state.plans[action.slot];
            if (launched?.source === "contract" && state.used & (1 << action.slot))
              return openJob(launched);
          }
          panel("guide");
        },
      };
    });
  }

  const guide = !s ? (
    <Tips />
  ) : s.plans.length ? (
    <Slots
      s={s}
      owner={owner}
      dispatcher={dispatcher}
      disabled={busy}
      local={local}
      prepare={prepare}
      open={openJob}
    />
  ) : owner ? (
    <div className="direct-pane">
      <h2>{BigInt(s.balance) === 0n ? "Make a first deposit" : "Choose the work"}</h2>
      <p>
        A 44 XLM job covers four stipends and the operator’s fee. A flight requires 100 XLM. Your wallet
        pays network fees separately.
      </p>
      <button
        className="btn primary"
        type="button"
        disabled={busy}
        onClick={() => panel(BigInt(s.balance) === 0n ? "topUp" : "grant")}
      >
        {BigInt(s.balance) === 0n ? "Deposit XLM" : "Authorize a job"}{" "}
        <ArrowRight size={16} aria-hidden />
      </button>
    </div>
  ) : (
    <Tips />
  );
  return (
    <div className="budget-page budget-manager">
      <header className="budget-intro">
        <div>
          <h1>Manage a budget</h1>
          <p>
            Read a budget by owner address or use Varial to approve a single action. These transactions
            use your own Testnet XLM.
          </p>
        </div>
        <Link href="/budgets" className="btn ghost">
          Saved example <ArrowUpRight size={17} aria-hidden />
        </Link>
      </header>
      <div ref={walletArea} className="budget-wallet">
        <WalletPanel review={review} locked={!!activity} />
      </div>
      <div className="direct-grid">
        <section className="direct-pane" aria-label="Budget lookup">
          <div className="budget-row">
            <h2>Budget owner</h2>
            {address && (
              <button
                className="text-btn"
                type="button"
                disabled={busy}
                onClick={() => refresh(address)}
              >
                Open my budget <ArrowRight size={16} aria-hidden />
              </button>
            )}
          </div>
          <form
            className="direct-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy) void refresh(input);
            }}
          >
            <label htmlFor="budget-owner">Public G address</label>
            <div className="direct-lookup">
              <input
                id="budget-owner"
                type="text"
                autoComplete="off"
                spellCheck={false}
                autoCapitalize="off"
                required
                maxLength={56}
                value={input}
                disabled={busy}
                placeholder="G…"
                onChange={(e) => {
                  setInput(e.currentTarget.value);
                  fail("");
                  if (budget) {
                    setBudget(undefined);
                    setSnapshot(undefined);
                    setInactiveAt(undefined);
                    clearPlans();
                  }
                }}
              />
              <button type="submit" className="btn secondary" disabled={busy}>
                Read
              </button>
            </div>
          </form>
          {activity && (
            <p role="status">
              <Spinner />
              {activity}
            </p>
          )}
          {issue && <p role="alert">{issue}</p>}
          {budget && (
            <div className="direct-contract">
              <span>
                {s ? "Verified budget" : "Expected address"} ·{" "}
                {owner ? "Owner connected" : dispatcher ? "Dispatcher connected" : "Read only"}
              </span>
              <ContractLink address={budget.address} />
              <p>
                Owner <CopyValue label="budget owner" value={budget.owner} />
              </p>
              {inactiveAt && (
                <p role="status">
                  No active budget at ledger {inactiveAt}. {owner && "Review a first deployment here."}{" "}
                  If you deployed one before, check whether it needs restoring.
                </p>
              )}
              {owner && inactiveAt && (
                <button
                  className="btn primary"
                  type="button"
                  disabled={busy}
                  onClick={() => prepare({ method: "deploy" })}
                >
                  Review deployment <Plus aria-hidden size={17} />
                </button>
              )}
            </div>
          )}
          {s && (
            <div className="direct-pane">
              <div className="budget-row">
                <p className="budget-eyebrow">Ledger {s.ledger}</p>
                <button
                  type="button"
                  className="text-btn"
                  disabled={busy}
                  onClick={() => refresh(s.owner)}
                >
                  <RefreshCcw size={15} aria-hidden /> Refresh
                </button>
              </div>
              <div className="budget-measures">
                <div>
                  <p>Balance</p>
                  <strong>
                    {xlm(s.balance)} <span>XLM</span>
                  </strong>
                </div>
                <div>
                  <p>Authorized</p>
                  <strong>
                    {s.active ? xlm(BigInt(s.cap) - BigInt(s.committed)) : "0"} <span>XLM</span>
                  </strong>
                </div>
              </div>
              <dl className="direct-values">
                <div>
                  <dt>Grant {s.generation || ""}</dt>
                  <dd>
                    {s.cancelled
                      ? "Cancelled"
                      : s.active
                        ? "Active"
                        : !s.generation
                          ? "None"
                          : s.expiresAt <= s.ledgerTime
                            ? "Expired"
                            : "Exhausted"}
                  </dd>
                </div>
                {s.generation > 0 && (
                  <>
                    <div>
                      <dt>Dispatcher</dt>
                      <dd>
                        <CopyValue label="dispatcher account" value={s.dispatcher} />
                      </dd>
                    </div>
                    <div>
                      <dt>Gross commitment</dt>
                      <dd>
                        {xlm(s.committed)} of {xlm(s.cap)} XLM
                      </dd>
                    </div>
                    <div>
                      <dt>Launches end</dt>
                      <dd>{mediumDate(s.expiresAt)}</dd>
                    </div>
                  </>
                )}
              </dl>
              <div className="budget-commands">
                <button
                  type="button"
                  className="btn ghost"
                  disabled={busy}
                  onClick={() => panel("guide")}
                >
                  Overview
                </button>
                {owner && (
                  <>
                    <button
                      type="button"
                      className="btn ghost"
                      disabled={busy}
                      onClick={() => panel("topUp")}
                    >
                      Deposit
                    </button>
                    {!s.active && (
                      <button
                        type="button"
                        className="btn ghost"
                        disabled={busy}
                        onClick={() => panel("grant")}
                      >
                        New grant
                      </button>
                    )}
                    {!s.active && BigInt(s.balance) > 0n && (
                      <button
                        type="button"
                        className="btn ghost"
                        disabled={busy}
                        onClick={() => panel("withdraw")}
                      >
                        Withdraw
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn ghost"
                      disabled={busy}
                      onClick={() => panel("stop")}
                    >
                      Stop job
                    </button>
                  </>
                )}
                <button type="button" className="btn ghost" disabled={busy} onClick={() => openJob()}>
                  Stipend job
                </button>
              </div>
              <Link className="inline-link" href={"/recover?owner=" + s.owner}>
                Check expired agreements <ArrowRight size={16} aria-hidden />
              </Link>
            </div>
          )}
          <div className="direct-contract">
            <span>Verified settlement release</span>
            <ContractLink address={release.core} />
          </div>
        </section>
        <div ref={slot} className="direct-pane budget-controls" tabIndex={-1}>
          {review.step && !review.approval && (
            <p role="status">
              <Spinner />
              {review.step}
            </p>
          )}
          {review.receipt?.status === "confirmed" && !review.step && (
            <p role="status" className="confirmed-action">
              <Check size={17} aria-hidden />
              {review.receipt.label} confirmed on Stellar
            </p>
          )}
          {!s || mode === "guide" || (!owner && mode !== "work") ? (
            guide
          ) : mode === "topUp" || mode === "withdraw" ? (
            <Amount mode={mode} key={mode} prepare={prepare} s={s} disabled={busy} />
          ) : mode === "grant" ? (
            <GrantComposer
              release={release}
              approve={prepare}
              snapshot={s}
              disabled={busy}
              staged={draft}
              setStaged={stage}
            />
          ) : mode === "stop" ? (
            <form
              className="direct-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (!busy && digest.safeParse(stopId.trim()).success)
                  prepare({ method: "stop", id: stopId.trim() });
              }}
            >
              <h2>Stop spending</h2>
              <p>
                Stop an unfinished job funded by this budget, including one from an earlier grant. Valid
                earlier work remains eligible for payment.
              </p>
              <label>
                Agreement ID
                <input
                  required
                  value={stopId}
                  onChange={(e) => setStopId(e.currentTarget.value)}
                  maxLength={64}
                  pattern="[0-9a-f]{64}"
                  spellCheck={false}
                />
              </label>
              <button type="submit" className="btn secondary" disabled={busy}>
                Review stop
              </button>
            </form>
          ) : local ? (
            <BudgetWork
              key={local.id}
              release={release}
              budget={s}
              local={local}
              review={review}
              locked={!!activity}
              onReset={() => keep(undefined)}
            />
          ) : (
            <div className="direct-form">
              <h2>Open a stipend job</h2>
              {selectedJob && (
                <p>
                  Agreement{" "}
                  <CopyValue
                    label="selected agreement"
                    value={jobId(s.core, s.address, selectedJob.nonce)}
                  />
                </p>
              )}
              <p>
                Choose the private plan you saved or received directly from the owner. The file stays in
                this browser. Steed checks its commitments against the funded job before any payment.
              </p>
              <label>
                Private plan JSON
                <input
                  type="file"
                  accept=".json,application/json"
                  disabled={busy}
                  onChange={(e) => {
                    const file = e.currentTarget.files?.[0];
                    e.currentTarget.value = "";
                    if (file) void load(file);
                  }}
                />
              </label>
            </div>
          )}
          {s && mode !== "guide" && (
            <button type="button" className="text-btn" disabled={busy} onClick={() => panel("guide")}>
              Back to overview
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
