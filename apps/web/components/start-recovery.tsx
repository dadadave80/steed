"use client";

import { ClientError, type PublicSession, type Run } from "@steed/api/client";
import { ArrowRight, RotateCcw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { archiveOnly } from "../lib/mode";
import { pendingStart, recoverStart, reviewStart } from "../lib/start-recovery";
import { runLink, useWorkspace } from "./workspace";
import "./start-recovery.css";

export function StartRecovery() {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(!archiveOnly), []);
  return ready ? <PendingStarts /> : null;
}

function PendingStarts() {
  const { session } = useWorkspace();
  if (!session) return null;
  try {
    return (["mission", "payments"] as const).map((kind) => {
      const intent = pendingStart(sessionStorage, session, kind);
      return intent ? (
        <RecoveryRow
          key={intent.key + intent.requestKey}
          kind={kind}
          intent={intent}
          session={session}
        />
      ) : null;
    });
  } catch {
    return (
      <p className="start-recovery" role="status">
        Tab storage is unavailable. Check your existing runs before starting another.
      </p>
    );
  }
}

const messages = {
  ready: "Check whether funding went through. This check won’t submit another request.",
  busy: "Checking the original funding request…",
  missing: "No matching run yet. Check again or review the terms to retry this request.",
  failed: "Funding failed. Review the terms before starting again.",
  error: "We couldn’t verify the request. Check again before starting another run.",
};

function RecoveryRow({
  session,
  kind,
  intent,
}: {
  session: PublicSession;
  kind: Run["kind"];
  intent: NonNullable<ReturnType<typeof pendingStart>>;
}) {
  const w = useWorkspace();
  const router = useRouter();
  const [step, setStep] = useState<keyof typeof messages>("ready");
  const active = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const current = () => mounted.current && w.isCurrent(session);
  const delivery = kind === "mission";
  const review = () => {
    if (!current() || active.current) return;
    try {
      if (step === "missing" && !reviewStart(sessionStorage, intent)) return w.retry();
      router.push(delivery ? "/missions" : "/payments");
    } catch {
      setStep("error");
    }
  };
  const recover = async () => {
    if (active.current || !current()) return;
    active.current = true;
    setStep("busy");
    try {
      const result = await recoverStart(
        intent,
        kind,
        session,
        sessionStorage,
        current,
        w.api.commands(session).findStart,
        w.api.run,
      );
      if (!current()) return;
      if (result.status === "found") {
        router.push(runLink(result.run));
        setStep("ready");
      } else if (result.status === "changed") {
        setStep("error");
        w.retry();
      } else setStep(result.status);
    } catch (error) {
      if (!current()) return;
      if (error instanceof ClientError && (error.status === 401 || error.detail.code === "NO_SESSION")) {
        w.lostAccess();
        w.manage();
      } else {
        setStep("error");
        if (error instanceof ClientError && error.status === 403) w.retry();
      }
    } finally {
      active.current = false;
    }
  };
  const title = delivery ? "Bay delivery" : "Stipend payments";
  return (
    <section className="start-recovery" aria-label={`${title} funding`}>
      <div>
        <strong>{title}</strong>
        <p role="status">{messages[step]}</p>
      </div>
      <div className="start-recovery-actions">
        {step !== "failed" && (
          <button type="button" className="text-btn" disabled={step === "busy"} onClick={recover}>
            <RotateCcw aria-hidden size={16} />
            {delivery ? "Recover delivery" : "Recover payment run"}
          </button>
        )}
        {(step === "missing" || step === "failed") && (
          <button type="button" className="text-btn" onClick={review}>
            Review terms <ArrowRight aria-hidden size={16} />
          </button>
        )}
      </div>
    </section>
  );
}
