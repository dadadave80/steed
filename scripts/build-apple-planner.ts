import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import type { Action, PlannerView } from "@steed/payment-agent";
import { applePlanner, executable } from "../apps/runtime/src/apple";

if (process.platform !== "darwin")
  throw Error(
    "This optional planner requires macOS with the on-device Apple Intelligence model enabled.",
  );
mkdirSync(resolve(executable, ".."), { recursive: true, mode: 0o700 });
const compile = Bun.spawn(
  [
    "swiftc",
    "-module-cache-path",
    resolve(".cache/swift"),
    "-parse-as-library",
    resolve("tools/apple-planner/Planner.swift"),
    "-o",
    executable,
  ],
  { stdout: "inherit", stderr: "inherit" },
);
if ((await compile.exited) !== 0) throw Error("Unable to compile the optional native planner");
const planner = applePlanner();
for (const choices of [
  ["dispatch"],
  ["report", "inspect"],
  ["inspect"],
  ["report"],
  ["propose-repair"],
  ["prepare-proof"],
] as Action[][]) {
  const view: PlannerView = {
    step: crypto.randomUUID(),
    confirmedCount: 3,
    remainingStroops: "100000000",
    toolLimitStroops: "100000",
    actions: choices.map((action) => ({ action, id: crypto.randomUUID() })),
  };
  const started = performance.now();
  const result = (await planner(view, AbortSignal.timeout(10000))) as { actionId?: string } | null;
  const picked = view.actions.find((a) => a.id === result?.actionId);
  if (!picked)
    throw Error("The on-device model did not select a permitted action from " + choices.join(" / "));
  console.log(choices.join(" / "), "→", picked.action, Math.round(performance.now() - started), "ms");
}
