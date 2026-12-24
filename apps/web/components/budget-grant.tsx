"use client";
import { type Deployment, shorten, xlm } from "@steed/schema";
import {
  type DispatchAction,
  type DispatchSnapshot,
  dispatchReserve,
  type JobSpec,
  jobId,
} from "@steed/sdk/dispatch";
import { ArrowRight, Download, FileUp, Plus, X } from "lucide-react";
import { useState } from "react";
import {
  createStipendPlan,
  exactAmount,
  externalJobs,
  readPlanFile,
  type StipendPlan,
} from "../lib/budget-plan";
import { saveFile } from "../lib/receipts";
import { sampleRecipients } from "../lib/testnet-addresses";
import { walletNotice } from "../lib/wallet-review";
import { CopyValue } from "./parts";

type Props = {
  release: Deployment;
  snapshot: DispatchSnapshot;
  disabled: boolean;
  approve: (action: DispatchAction) => void;
  staged?: StipendPlan;
  setStaged: (local: StipendPlan | undefined) => void;
};

export function PlanDetail({ plan, index, core }: { plan: JobSpec; index: number; core: string }) {
  const id = jobId(core, plan.sponsor, plan.nonce);
  return (
    <details className="plan-detail">
      <summary>
        Slot {index} · {plan.source === "contract" ? "Stipends" : "Flight"} ·{" "}
        {xlm(dispatchReserve(plan))} XLM
      </summary>
      <dl className="direct-values">
        <div>
          <dt>Agreement</dt>
          <dd>
            <CopyValue value={id} label={"agreement ID for slot " + index} />
          </dd>
        </div>
        <div>
          <dt>Operator</dt>
          <dd>
            <code>{plan.operator}</code>
          </dd>
        </div>
        <div>
          <dt>Authorized worker</dt>
          <dd>
            <code>{plan.worker}</code>
          </dd>
        </div>
        <div>
          <dt>Work window</dt>
          <dd>{plan.workSeconds} s</dd>
        </div>
        <div>
          <dt>Filing extension</dt>
          <dd>{plan.filingSeconds} s</dd>
        </div>
        <div>
          <dt>Policy root</dt>
          <dd>
            <code>{plan.policyRoot}</code>
          </dd>
        </div>
        {plan.tickets.map((ticket, i) => (
          <div key={ticket}>
            <dt>Ticket {i + 1}</dt>
            <dd>
              <code>{ticket}</code>
            </dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

export function GrantComposer({ release, snapshot: s, staged, setStaged, approve, disabled }: Props) {
  const [custom, setCustom] = useState(false);
  const [dispatcher, assign] = useState(staged?.plan.worker ?? s.owner);
  const [operator, selectOperator] = useState(staged?.plan.operator ?? "");
  const [recipients, setRecipients] = useState(
    staged?.file.tickets.map((t) => t.to) ?? ["", "", "", ""],
  );
  const [saved, setSaved] = useState(false);
  const [plans, setPlans] = useState<JobSpec[]>([]);
  const [cap, setCap] = useState("");
  const [minutes, time] = useState(60);
  const [error, fail] = useState("");
  const [loading, setLoading] = useState(false);

  const active = custom ? plans : staged ? [staged.plan] : [];
  const shortest = custom ? Math.max(0, ...plans.map((p) => Number(xlm(dispatchReserve(p))))) : 44;
  const top = custom ? plans.reduce((sum, p) => sum + Number(xlm(dispatchReserve(p))), 0) : 44;
  function build() {
    fail("");
    try {
      setStaged(createStipendPlan(release.core, s, operator, dispatcher, recipients));
      setSaved(false);
    } catch (e) {
      fail(walletNotice(e));
    }
  }
  async function load(file: File) {
    setLoading(true);
    fail("");
    setPlans([]);
    setCap("");
    try {
      const list = externalJobs(await readPlanFile(file), s);
      setPlans(list);
      setCap(xlm(list.reduce((sum, p) => sum + dispatchReserve(p), 0n)));
    } catch (e) {
      fail(walletNotice(e));
    } finally {
      setLoading(false);
    }
  }
  function grant() {
    fail("");
    try {
      if (!active.length || (!custom && (!staged || !saved)) || loading || disabled) return;
      const limit = exactAmount(custom ? cap : "44");
      if (
        BigInt(limit) < BigInt(exactAmount(String(shortest))) ||
        BigInt(limit) > BigInt(exactAmount(String(top)))
      ) {
        fail("The cap must cover the largest job without exceeding the total of the approved jobs.");
        return;
      }
      approve({
        method: "grant",
        expected: s.generation,
        expiresAt: s.ledgerTime + minutes * 60,
        dispatcher: dispatcher.trim(),
        cap: limit,
        plans: active,
      });
    } catch (e) {
      fail(walletNotice(e));
    }
  }
  const locked = disabled || loading;
  return (
    <section className="direct-pane grant-composer">
      <h2>Authorize a dispatcher</h2>
      <fieldset className="budget-tabs" aria-label="Grant source">
        <button
          type="button"
          aria-pressed={!custom}
          disabled={locked}
          onClick={() => {
            setCustom(false);
            assign(staged?.plan.worker ?? s.owner);
            fail("");
          }}
        >
          Four stipends
        </button>
        <button
          type="button"
          aria-pressed={custom}
          disabled={locked}
          onClick={() => {
            setCustom(true);
            fail("");
          }}
        >
          Import SDK jobs
        </button>
      </fieldset>
      {!custom && (
        <p>
          Choose four synthetic recipients. Each can receive 10 Testnet XLM. The dispatcher acts as the
          worker and the operator earns 1 XLM for each proven transfer.
        </p>
      )}
      {custom && (
        <p>
          Supply up to four exact SDK jobs. Their commitments must match the evidence held by your
          worker. The sponsor and owner must both be this budget.
        </p>
      )}
      <fieldset disabled={locked} className="direct-form">
        <legend className="budget-eyebrow">Grant terms</legend>
        <label>
          Dispatcher G address
          <input
            value={dispatcher}
            readOnly={!!staged && !custom}
            required
            placeholder="G…"
            spellCheck={false}
            autoComplete="off"
            maxLength={56}
            onChange={(e) => assign(e.currentTarget.value)}
          />
          <small>Use your own wallet to run the job yourself, or nominate a separate dispatcher.</small>
        </label>
        {custom ? (
          <>
            <label>
              SDK job array
              <input
                type="file"
                accept=".json,application/json"
                onChange={(e) => {
                  const file = e.currentTarget.files?.[0];
                  if (file) void load(file);
                  else setPlans([]);
                }}
              />
            </label>
            <a
              className="inline-link"
              target="_blank"
              rel="noreferrer"
              href="https://github.com/dadadave80/steed/tree/main/examples/dispatch-budget"
            >
              Job format and example <FileUp size={15} aria-hidden />
            </a>
            {plans.length > 0 && (
              <label>
                Gross spending cap in XLM
                <input inputMode="decimal" value={cap} onChange={(e) => setCap(e.currentTarget.value)} />
                <small>
                  {shortest === top
                    ? "This job requires exactly " + top + " XLM."
                    : "Choose between " +
                      shortest +
                      " and " +
                      top +
                      " XLM. A lower cap makes some jobs mutually exclusive."}
                </small>
              </label>
            )}
          </>
        ) : (
          <>
            {!staged ? (
              <>
                <button
                  type="button"
                  className="text-btn"
                  onClick={() => {
                    const { operator, recipients } = sampleRecipients();
                    selectOperator(operator);
                    setRecipients(recipients);
                    fail("");
                  }}
                >
                  Use Steed’s disposable Testnet addresses
                </button>
                <label>
                  Operator to receive the fees
                  <input
                    value={operator}
                    maxLength={56}
                    placeholder="G…"
                    spellCheck={false}
                    autoComplete="off"
                    onChange={(e) => selectOperator(e.currentTarget.value)}
                  />
                </label>
                {[1, 2, 3, 4].map((number) => (
                  <label key={number}>
                    Recipient {number} · 10 XLM
                    <input
                      value={recipients[number - 1]}
                      maxLength={56}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="G…"
                      onChange={(e) => {
                        const value = e.currentTarget.value;
                        setRecipients((previous) =>
                          previous.map((p, j) => (number - 1 === j ? value : p)),
                        );
                      }}
                    />
                  </label>
                ))}
                <p>
                  Only use synthetic Testnet addresses. Each payment makes its address, amount and ticket
                  opening public.
                </p>
                <button type="button" className="btn secondary" onClick={build}>
                  Prepare four tickets <Plus size={16} aria-hidden />
                </button>
              </>
            ) : (
              <>
                <dl className="direct-values recipients">
                  <div>
                    <dt>Operator</dt>
                    <dd>
                      <CopyValue full label="fee operator" value={staged.plan.operator} />
                    </dd>
                  </div>
                  {staged.file.tickets.map((t, i) => (
                    <div key={t.to}>
                      <dt>Recipient {i + 1}</dt>
                      <dd>
                        <CopyValue full value={t.to} label={"recipient " + (i + 1)} />
                      </dd>
                    </div>
                  ))}
                </dl>
                <p>
                  Save the private plan for agreement {shorten(staged.id, 5)}. It contains recipient
                  addresses and the data needed to pay and prove the job. Steed keeps it in this tab’s
                  memory only. Share it privately with the worker if they use another wallet.
                </p>
                <button
                  type="button"
                  className="btn secondary"
                  onClick={() => {
                    saveFile(staged.file, "plan-" + staged.id.slice(0, 10));
                    setSaved(true);
                  }}
                >
                  <Download size={16} aria-hidden />
                  {saved ? "Download again" : "Save private plan"}
                </button>
                <button
                  type="button"
                  className="text-btn"
                  onClick={() => {
                    setStaged(undefined);
                    setSaved(false);
                    fail("");
                  }}
                >
                  <X size={15} aria-hidden /> Edit recipients and issue new tickets
                </button>
              </>
            )}
          </>
        )}
        {active.length > 0 && (
          <>
            <div>
              {active.map((p, i) => (
                <PlanDetail key={p.nonce} plan={p} index={i} core={release.core} />
              ))}
            </div>
            <label>
              Time to launch
              <select value={minutes} onChange={(e) => time(Number(e.currentTarget.value))}>
                <option value={15}>15 minutes</option>
                <option value={60}>1 hour</option>
                <option value={360}>6 hours</option>
                <option value={1440}>24 hours</option>
              </select>
            </label>
            <p>
              Approval permits future launches, including after deposits. An active grant blocks
              withdrawals until it ends or you cancel it.
            </p>
            <button type="button" className="btn primary" disabled={!custom && !saved} onClick={grant}>
              Review grant <ArrowRight size={17} aria-hidden />
            </button>
          </>
        )}
      </fieldset>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
