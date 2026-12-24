import assert from "node:assert/strict";
import { resolve } from "node:path";
import { parseArchive } from "@steed/sdk/check";
import { FlightReplay, replay } from "../../../apps/web/components/flight-replay";
import { PaymentGraph } from "../../../apps/web/components/payment-graph";
import { duplicate, original, shared, timeline } from "./controls";
import { apiPort, planner, web } from "./host";
import { checkPublicReads } from "./testnet-read";
import { walletBundle } from "./wallet";

// This mode deliberately works before the local host is built or Chromium is installed.
export async function check() {
  assert.equal(apiPort("http://127.0.0.1:4311/api/v1/:path*"), 4311);
  for (const bad of [
    "http://example.org:4311/api/v1/:path*",
    "http://127.0.0.1:4311/api/v1/:path*?live",
    "http://127.0.0.1:80/api/v1/:path*",
  ])
    assert.throws(() => apiPort(bad));
  const view = {
    step: crypto.randomUUID(),
    confirmedCount: 0,
    remainingStroops: "400000000",
    toolLimitStroops: "100000",
    actions: [{ action: "dispatch" as const, id: crypto.randomUUID() }],
  };
  const signal = new AbortController().signal;
  assert.deepEqual(await planner(view, signal), { step: view.step, actionId: view.actions[0]!.id });
  assert.deepEqual(await planner({ ...view, confirmedCount: 1 }, signal), {
    step: view.step,
    actionId: "unavailable",
  });
  const { createElement } = (await import(Bun.resolveSync("react", web))) as typeof import("react");
  const { renderToStaticMarkup } = (await import(
    Bun.resolveSync("react-dom/server", web)
  )) as typeof import("react-dom/server");
  const graph = renderToStaticMarkup(createElement(PaymentGraph, { preview: true, payment: null }));
  for (const label of [duplicate, original, shared])
    assert(graph.includes(`aria-label="${label}"`), label);
  const flight = renderToStaticMarkup(
    createElement(FlightReplay, {
      clock: () => 0,
      track: replay(10 / 15, false),
      deviation: true,
      inspect: () => {},
    }),
  );
  assert(flight.includes(`aria-label="${timeline}"`));
  assert(flight.includes("05:00. Point 11 of 16, outside corridor"));
  const archive = await Bun.file(resolve(web, "lib/samples/payments.json")).json();
  const { receipt } = parseArchive(archive);
  assert.equal(receipt.agreement.network, "testnet");
  archive.receipt.fees.paid = "50000000";
  assert.throws(() => parseArchive(archive));
  await checkPublicReads();
  await walletBundle();
  console.info(
    "Local rewrite, planner, selectors, receipt input, offline budget, four refunds and wallet bundle passed. No browser launched.",
  );
}
