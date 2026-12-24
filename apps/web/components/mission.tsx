"use client";
import { BayScene } from "@steed/bay-scene";
import type { DeskState } from "@steed/engine/desk";
import {
  distanceTravelled,
  EXCEPTION_PROGRESS,
  missionTrace,
  REFERENCE,
  sampleDistance,
} from "@steed/mission";
import { TERMS, xlm } from "@steed/schema";
import {
  ArrowRight,
  ArrowUpRight,
  ChevronRight,
  History,
  Info,
  MapPin,
  Route,
  TriangleAlert,
} from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { archiveOnly } from "../lib/mode";
import { missionWindow, pendingLabel } from "../lib/progress";
import { CaseRecords, Deadline, LoadingCase } from "./cases";
import { availableFrame, FlightReplay, lockFrame, replay } from "./flight-replay";
import { CheckMark, CopyValue, Details, Drawer, feedback, mmss } from "./parts";
import { type DeskRun, useActions, useNow, useRun, useWorkspace } from "./workspace";
import "./mission.css";

export function Mission({ id, clean = false }: { id?: string; clean?: boolean }) {
  const run = useRun(id);
  if (id && !run.data?.state) return <LoadingCase run={run.data} error={run.error} />;
  if (run.data?.state && !run.data.state.mission)
    return (
      <div className="empty-page">
        <h1>This case is a payment run</h1>
        <p>Inspect its evidence on the payment graph.</p>
        <Link className="btn primary" href={"/payments/" + id}>
          Open payment run
        </Link>
      </div>
    );
  return <MissionDesk key={id ?? "new"} run={run.data} clean={clean} />;
}

export function flightStatus(
  state: Parameters<typeof missionWindow>[0],
  now: number,
  settling: DeskRun["settling"],
) {
  const phase = missionWindow(state, now);
  const enRoute = phase.live && !state?.revoked && !settling && now < (state?.mission?.endsAt ?? 0);
  let status = "Handoff unconfirmed";
  if (phase.reached) status = "Delivery confirmed";
  else if (state?.revoked) status = phase.live ? "Checking earlier handoff" : "Authority revoked";
  else if (enRoute) status = "En route to East dock";
  return { ...phase, status, enRoute };
}

export function MissionFees({
  state,
  expired,
  settling,
}: {
  state: Pick<DeskState, "fees" | "stage" | "revoked"> & {
    mission: Pick<NonNullable<DeskState["mission"]>, "dockSignature" | "deviation"> | null;
  };
  expired: boolean;
  settling: DeskRun["settling"];
}) {
  const { fees, stage, mission } = state;
  const reached = !!mission?.dockSignature;
  const deviation = reached && mission.deviation;
  const claiming = settling === "claim" && stage === "provable";
  const refunding = settling === "refund";
  const [label, amount] = (() => {
    if (stage === "returned") return ["Returned to sponsor", xlm(fees.refunded)];
    if (claiming) return ["Operator fee pending", xlm(deviation ? TERMS.delivery : fees.held)];
    if (refunding) return ["Refund pending", xlm(fees.held)];
    if (expired) return ["Refund due", xlm(fees.held)];
    if (!reached) return ["Fee reserve", xlm(fees.held)];
    if (stage === "provable")
      return deviation ? ["Bonus at risk", xlm(TERMS.bonus)] : ["Eligible fee", xlm(fees.held)];
    if (stage === "held") return ["Bonus held", xlm(fees.held)];
    return ["Operator paid", xlm(fees.paid)];
  })();
  return (
    <div className="pay-split" aria-live="polite" aria-atomic="true">
      <p>{label}</p>
      <strong>{amount} XLM</strong>
      {!reached && stage !== "executing" && stage !== "returned" && !expired && !refunding && (
        <span>The sponsor can recover unused funds after the claim deadline.</span>
      )}
      {stage === "held" && !expired && !settling && (
        <span>After the deadline, reopen this case to check the refund.</span>
      )}
      {reached && state.revoked && <span>Authority revoked after handoff</span>}
      {deviation && (
        <span>
          {fees.paid !== "0"
            ? `${xlm(fees.paid)} XLM paid for delivery`
            : claiming
              ? `${xlm(TERMS.bonus)} XLM bonus in reserve`
              : stage === "provable" && !expired && !refunding
                ? `${xlm(TERMS.delivery)} XLM eligible for delivery`
                : "No delivery fee claimed"}
        </span>
      )}
    </div>
  );
}

function MissionDesk({ run, clean }: { run?: DeskRun; clean: boolean }) {
  const w = useWorkspace();
  const s = run?.state ?? undefined;
  const m = s?.mission;
  const now = useNow(500);
  const { live, reached, availableToRevoke, planOnly, status, enRoute } = flightStatus(
    s,
    now,
    run?.settling,
  );
  const [preview, setPreview] = useState(!clean);
  const deviation = m?.deviation ?? preview;
  const available = live && m ? availableFrame(now || w.clock(), m.endsAt) : planOnly ? 0 : 1;
  const [track] = useState(() =>
    replay(live ? available : deviation ? EXCEPTION_PROGRESS : s ? 1 : 0, live),
  );
  const [point, setPoint] = useState(11);
  const [panel, setPanel] = useState<"terms" | "evidence" | "records" | "revoke" | null>(null);
  const a = useActions(run);
  const settling = pendingLabel(run?.settling);
  const ready = s?.stage === "provable";
  const expired = s && now >= s.agreement.claimEnd && !run?.terminal;
  const recent = s?.receipts.at(-1);
  const choose = (offset: boolean) => {
    setPreview(offset);
    lockFrame(track, offset ? EXCEPTION_PROGRESS : 0);
  };
  const inspect = (i: number) => {
    setPoint(i);
    lockFrame(track, (i - 1) / 15);
    setPanel("evidence");
  };
  const sign = () => {
    setPanel(null);
    void a.start({ kind: "mission", deviation });
  };
  const mismatch = deviation && (reached || (live && available >= EXCEPTION_PROGRESS));
  const paused = w.network?.paused;
  const network = archiveOnly
    ? "Saved Testnet example"
    : w.network?.network === "testnet"
      ? "Stellar Testnet"
      : "Local rehearsal";
  const archiveReceipt = (
    <Link className="btn primary" href={deviation ? "/examples/delivery?revision=1" : "/examples/clean"}>
      {deviation ? "See why 25 XLM was held" : "See the 100 XLM payout"}
      <ArrowRight />
    </Link>
  );
  const routeOption = (
    <fieldset className="flight-choice" aria-label="Choose simulated route">
      <button type="button" aria-pressed={deviation} onClick={() => choose(true)}>
        Off route at 11
      </button>
      <button type="button" aria-pressed={!deviation} onClick={() => choose(false)}>
        Stay inside
      </button>
    </fieldset>
  );
  const canStart = !!w.network && !paused && !w.offline && !a.busy;
  const openReceipt = recent ? (
    <Link className="btn primary" href={"/r/" + recent.publicId}>
      Open public receipt
      <ArrowUpRight />
    </Link>
  ) : null;
  return (
    <div className="flight-page" data-plan-only={planOnly}>
      {planOnly ? (
        <div className="scene">
          <BayScene progress={0} deviation={false} planOnly reducedMotion />
        </div>
      ) : (
        <FlightReplay
          clock={w.clock}
          track={track}
          endsAt={live ? m?.endsAt : undefined}
          deviation={deviation}
          inspect={inspect}
        />
      )}
      <section className="mission-box" aria-label="Flight status and settlement">
        <div className="mission-heading">
          <div>
            <h1>{s ? "Mission " + s.reference.slice(4) : "Cross-bay delivery"}</h1>
            <p>
              Simulated flight
              <span>{s ? " · " + s.reference.substring(0, 3) : " · San Francisco Bay"}</span>
            </p>
          </div>
          <button
            className="icon-btn"
            title={s ? "View agreement" : "View flight terms"}
            aria-label={s ? "View agreement" : "View flight terms"}
            aria-haspopup="dialog"
            type="button"
            onClick={() => setPanel(s ? "records" : "terms")}
          >
            {s ? <History /> : <Info />}
          </button>
        </div>
        {!s ? (
          <div className="preflight">
            <div className="route-pair">
              <span>
                <MapPin size={17} />
                West hub
              </span>
              <ArrowRight size={18} />
              <span>East dock</span>
            </div>
            <Details
              rows={[
                ["Delivery fee", "75 XLM"],
                ["Route bonus", "25 XLM"],
              ]}
            />
            {routeOption}
            <p className="flight-explain" aria-live="polite">
              {archiveOnly
                ? deviation
                  ? "Sample 11 missed the 50 m corridor by 25 m. The delivery still earned 75 XLM."
                  : "All 16 samples stayed inside the corridor. The operator earned the bonus."
                : deviation
                  ? "Point 11 will be 75 m off course. The corridor allows 50 m."
                  : "Keep all 16 samples within 50 m to earn the full bonus."}
            </p>
            {paused && (
              <p role="status" className="warn">
                Sponsorship is paused.
              </p>
            )}
            {w.offline && (
              <button className="text-btn" type="button" onClick={w.retry}>
                Reconnect to service
              </button>
            )}
            {archiveOnly ? (
              archiveReceipt
            ) : (
              <button
                className="btn primary"
                disabled={!canStart}
                type="button"
                aria-haspopup="dialog"
                onClick={() => setPanel("terms")}
              >
                Review and dispatch
                <ArrowRight />
              </button>
            )}
          </div>
        ) : (
          <>
            <div className="flight-events" aria-live="polite" aria-atomic="true">
              <span>
                {reached ? <CheckMark /> : <Route size={18} />}
                {status}
              </span>
              {mismatch ? (
                <button
                  type="button"
                  className="signal"
                  aria-haspopup="dialog"
                  onClick={() => inspect(11)}
                >
                  <TriangleAlert size={19} />
                  Point 11 outside corridor
                  <ChevronRight size={16} />
                </button>
              ) : reached ? (
                <span>
                  <CheckMark />
                  All 16 samples in corridor
                </span>
              ) : planOnly ? (
                <span className="muted">Planned route only · No signed handoff</span>
              ) : enRoute ? (
                <span className="muted">
                  <MapPin size={17} />
                  {deviation ? "Deviation scheduled" : "Following planned route"}
                </span>
              ) : null}
            </div>
            <MissionFees state={s} expired={!!expired} settling={run?.settling} />
            <div className="mission-actions">
              {settling ? (
                <p role="status" className="travel">
                  {settling}
                </p>
              ) : expired ? (
                <button
                  className="btn primary"
                  type="button"
                  disabled={!!a.busy}
                  onClick={() => a.command("close")}
                >
                  Return unearned funds
                </button>
              ) : ready ? (
                <button className="btn primary" disabled={!!a.busy} type="button" onClick={a.claim}>
                  Prove and settle {deviation ? "75" : "100"} XLM
                  <ArrowRight />
                </button>
              ) : live && m && now > m.endsAt + 5 ? (
                <button
                  className="btn primary"
                  type="button"
                  disabled={!!a.busy}
                  onClick={() => a.command("finish")}
                >
                  Check handoff
                </button>
              ) : live && !s.revoked && !deviation && m && now < m.lockAt ? (
                <button
                  type="button"
                  disabled={!!a.busy}
                  className="btn primary"
                  onClick={() => a.command("deviation")}
                >
                  Introduce deviation
                  <ArrowRight />
                </button>
              ) : live ? (
                <p role="status" className="travel">
                  {m && now >= m.endsAt ? "Checking signed handoff…" : "Flight in progress"}
                </p>
              ) : (
                openReceipt
              )}
              {!run?.terminal && !expired && run?.settling !== "refund" && (
                <Deadline state={s} now={now} />
              )}
              <div className="mission-links">
                {availableToRevoke && !settling && (
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    className="text-btn"
                    disabled={!!a.busy || !!settling || w.offline}
                    onClick={() => setPanel("revoke")}
                  >
                    Revoke authority
                  </button>
                )}
                {reached && (
                  <button
                    type="button"
                    className="text-btn"
                    aria-haspopup="dialog"
                    onClick={() => inspect(deviation ? 11 : 16)}
                  >
                    Inspect evidence
                  </button>
                )}
                {!live && (
                  <Link
                    href={deviation && !planOnly ? "/missions?route=clean" : "/missions"}
                    className="text-btn"
                  >
                    {deviation && !planOnly ? "Try clean route" : "New mission"}
                  </Link>
                )}
                {live && (
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    className="text-btn"
                    onClick={() => setPanel("records")}
                  >
                    Review terms
                  </button>
                )}
              </div>
            </div>
          </>
        )}
        {(!settling || a.proving) && feedback(a)}
      </section>
      <Drawer
        title={
          panel === "terms"
            ? "Review flight terms"
            : panel === "evidence"
              ? "Flight evidence"
              : panel === "revoke"
                ? "Revoke mission authority"
                : "Mission agreement"
        }
        open={!!panel}
        onClose={() => setPanel(null)}
        wide={panel === "evidence"}
      >
        {panel === "terms" && (
          <div className="stack">
            <p>
              A dispatch company hires an independent operator to deliver one parcel from West hub to
              East dock. Both sites are fictional.
            </p>
            <Details
              rows={[
                ["Execution", network],
                ["Delivery with dock signature", "75 XLM"],
                ["Route bonus", "25 XLM"],
                ["Total reserve", "100 XLM"],
                ["Work ends", "10 min after funding"],
                ["Claims close", "15 min after funding"],
              ]}
            />
            <p>
              The bonus requires all 16 scheduled samples to be within 50 m of the agreed positions. A
              deviation cannot be erased. The sponsor can recover the unused reserve after the deadline.
            </p>
            {routeOption}
            <p className="muted">
              {deviation
                ? "Point 11 is 75 m from the target. Delivery can still earn 75 XLM."
                : archiveOnly
                  ? "All 16 recorded samples passed the corridor check."
                  : "All points start inside the corridor. You can introduce an exception before point 11."}
            </p>
            <p className="muted">
              {archiveOnly
                ? "This read-only replay illustrates two saved cases. It cannot fund another flight."
                : w.network?.network === "testnet"
                  ? "The sponsor covers Testnet funding and transaction fees."
                  : "This runs the local Soroban contracts with simulated transaction authorization. No Testnet funds move."}{" "}
              The simulated flight takes 18 seconds.
            </p>
            {archiveOnly ? (
              archiveReceipt
            ) : (
              <button className="btn primary" type="button" disabled={!canStart} onClick={sign}>
                Fund and dispatch
                <ArrowRight />
              </button>
            )}
          </div>
        )}
        {panel === "revoke" && s && (
          <div className="stack">
            <p>
              Only a handoff recorded before revocation takes effect can earn a fee. An earlier delivery
              can still be proved. The sponsor can recover unused funds after the claim deadline.
            </p>
            <Details
              rows={[
                ["Mission", s.reference],
                ["Fee reserve", xlm(s.fees.held) + " XLM"],
              ]}
            />
            {availableToRevoke ? (
              <button
                type="button"
                className="btn primary"
                disabled={!!a.busy || !!settling || w.offline}
                onClick={() => {
                  setPanel(null);
                  void a.command("revoke");
                }}
              >
                Revoke this mandate
              </button>
            ) : (
              <p role="status">
                {s.revoked
                  ? "Authority has already been revoked."
                  : "The flight has ended. Check the handoff status before claiming."}
              </p>
            )}
            <button type="button" className="btn ghost" onClick={() => setPanel(null)}>
              {availableToRevoke ? "Keep mandate active" : "Back to mission"}
            </button>
          </div>
        )}
        {panel === "evidence" && planOnly && (
          <p role="status">No signed handoff. The map shows the planned route only.</p>
        )}
        {panel === "evidence" && !planOnly && (
          <Inspector
            available={available}
            state={s}
            point={point}
            deviation={deviation}
            highlight={(p) => {
              lockFrame(track, (p - 1) / 15);
              setPoint(p);
            }}
            focus={() => {
              track.setState({ camera: "exception", zoom: 1 });
              lockFrame(track, EXCEPTION_PROGRESS);
              setPanel(null);
            }}
          />
        )}
        {panel === "records" && s && (
          <div className="stack">
            <CaseRecords s={s} />
            <p>
              {s.revoked
                ? "Future authority has been revoked."
                : reached
                  ? "The recorded handoff is final."
                  : planOnly
                    ? "The authority has expired."
                    : "Authority covers one handoff on this route."}
            </p>
            <p>
              The operator earns 75 XLM for a signed handoff and 25 XLM for all 16 samples within 50 m. A
              held bonus cannot be earned by replaying a flight.
            </p>
            <p className="muted">
              {!planOnly && "The worker continues while playback is paused. "} The map represents a
              fictional delivery, with no flight clearance or navigation instructions.
            </p>
          </div>
        )}
      </Drawer>
    </div>
  );
}
function Inspector({
  available,
  state,
  point,
  deviation,
  highlight,
  focus,
}: {
  state?: DeskState;
  available: number;
  point: number;
  deviation: boolean;
  highlight: (point: number) => void;
  focus: () => void;
}) {
  const w = state?.request?.witness;
  const log = w?.policy === "mission" ? w.samples : missionTrace(deviation);
  const pos = log[point - 1]!;
  const off = sampleDistance(pos, REFERENCE[point - 1]!);
  const m = state?.mission;
  return (
    <div className="stack">
      <p className="muted">
        {m?.dockSignature
          ? "Private operator record · Signed simulation"
          : "Simulated route preview · No signed handoff yet"}
      </p>
      <h2 aria-live="polite" aria-atomic="true">
        Point {point} at {mmss(pos.t)}
        <span className="sr-only">
          . {off.toFixed(1)} metres from plan,{" "}
          {off > 50 ? "outside the corridor" : "inside the corridor"}.
        </span>
      </h2>
      <p>
        {off > 50
          ? "The drone was " +
            Math.round(off) +
            " m from its planned position. That’s " +
            Math.round(off - 50) +
            " m beyond the allowance. The 25 XLM bonus cannot be earned on this flight."
          : "This observation is inside the 50 m allowance. All 16 must qualify to earn the route bonus."}
      </p>
      <Details
        rows={[
          ["Distance from plan", off.toFixed(1) + " m"],
          ["Allowed distance", "50 m"],
          ["Simulated distance", (distanceTravelled(deviation) / 1000).toFixed(2) + " km"],
          [
            "Condition",
            <span key="pass" className={off > 50 ? "warn" : "good"}>
              {off > 50 ? "Outside" : "Inside"}
            </span>,
          ],
        ]}
      />
      {deviation && (
        <button
          className="btn primary"
          type="button"
          disabled={available < EXCEPTION_PROGRESS}
          onClick={focus}
        >
          Focus on point 11
          <ArrowUpRight />
        </button>
      )}
      <h3>{m?.dockSignature ? "Recorded" : "Scheduled"} samples</h3>
      <p className="muted">
        Select a time to review a point. Coordinates are east and north in metres from the Bay frame
        origin.
      </p>
      <table className="sample-table" aria-label="Flight positions and corridor offsets">
        <thead>
          <tr>
            <th scope="col">Point</th>
            <th scope="col">Time</th>
            <th scope="col">East</th>
            <th scope="col">North</th>
            <th scope="col">Offset</th>
          </tr>
        </thead>
        <tbody>
          {log.map((v, i) => {
            const distance = sampleDistance(v, REFERENCE[i]!);
            if (i / (log.length - 1) > available)
              return (
                <tr key={v.index}>
                  <th scope="row">{v.index}</th>
                  <td>{mmss(v.t)}</td>
                  <td colSpan={3}>Pending</td>
                </tr>
              );
            return (
              <tr key={v.index} data-active={v.index === point} className={distance > 50 ? "warn" : ""}>
                <th scope="row">{v.index}</th>
                <td>
                  <button
                    className="text-btn"
                    type="button"
                    aria-label={`Review sample ${v.index} at ${mmss(v.t)}, ${distance > 50 ? "outside" : "inside"} corridor`}
                    aria-pressed={point === v.index}
                    disabled={i / (log.length - 1) > available}
                    onClick={() => highlight(v.index)}
                  >
                    {mmss(v.t)}
                  </button>
                </td>
                <td>{v.x}</td>
                <td>{v.y}</td>
                <td>{distance.toFixed(1)} m</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {m?.dockSignature && m.sensorSignature && state?.evidence && (
        <>
          <h3>Signed handoff</h3>
          <p>
            The device and dock signed one committed record. The contract checked each signature. These
            keys represent a simulator and a fictional receiving site.
          </p>
          <Details
            rows={[
              [
                "Commitment",
                <CopyValue key="root" label="evidence commitment" value={state.evidence.root} />,
              ],
              [
                "Device signature",
                <CopyValue key="sensor" label="device signature" value={m.sensorSignature} />,
              ],
              [
                "Dock signature",
                <CopyValue key="dock" label="dock signature" value={m.dockSignature} />,
              ],
            ]}
          />
          <p className="muted">
            The public receipt shows a commitment and the outcome. Raw coordinates stay in the private
            workspace. On Testnet, the signatures are visible in the transaction.
          </p>
        </>
      )}
    </div>
  );
}
