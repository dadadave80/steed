import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Planner, PlannerView } from "@steed/payment-agent";

export const executable = resolve(import.meta.dir, "../../../.steed/steed-planner");
export function modelInput(view: PlannerView) {
  return JSON.stringify({
    confirmedCount: view.confirmedCount,
    remainingStroops: view.remainingStroops,
    toolLimitStroops: view.toolLimitStroops,
    actions: view.actions.map(({ action }) => action),
  });
}
export function decision(view: PlannerView, choice: string) {
  const eligible = view.actions.filter((option) => option.action === choice.trim());
  if (eligible.length !== 1) return null;
  return { step: view.step, actionId: eligible[0]!.id };
}
/** This adapter is opt-in, Mac only. Never pass the runtime's environment or any signing data to a model process. */
export function applePlanner(): Planner {
  if (process.platform !== "darwin" || !existsSync(executable))
    throw Error("Build the optional Apple planner first");
  return async (view, signal) => {
    signal.throwIfAborted();
    const child = Bun.spawn([executable], {
      stdin: new TextEncoder().encode(modelInput(view)),
      stdout: "pipe",
      stderr: "ignore",
      env: { HOME: process.env.HOME ?? "", TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: "en_US.UTF-8" },
    });
    const stop = () => child.kill("SIGTERM");
    signal.addEventListener("abort", stop, { once: true });
    try {
      const [code, choice] = await Promise.all([child.exited, new Response(child.stdout).text()]);
      if (code !== 0 || choice.length > 32 || signal.aborted) return null;
      return decision(view, choice);
    } finally {
      signal.removeEventListener("abort", stop);
    }
  };
}
