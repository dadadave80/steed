import { expect, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { type ComponentProps, createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { example } from "../lib/samples";
import { ExhibitHall } from "./exhibits";
import type { DeskRun } from "./workspace";

type Hall = ComponentProps<typeof ExhibitHall>;
const guest = { workspaceId: "example", principalId: null, csrfToken: "local", expiresAt: 100 };
const pending: DeskRun = {
  runId: "existing_mission",
  kind: "mission",
  terminal: false,
  state: null,
  revision: 0,
  createdAt: 1,
  updatedAt: 1,
};
const initial: Hall["list"] = {
  data: undefined,
  isError: false,
  isFetching: false,
  isPaused: false,
  errorUpdatedAt: 0,
  refetch: async () => {
    throw Error("Unexpected refetch");
  },
};
function page(session: Hall["workspace"]["session"], list = initial, desk = true, asOf = 0) {
  return render(
    createElement(ExhibitHall, {
      desk,
      asOf,
      workspace: {
        session,
        offline: false,
        network: undefined,
        retry() {
          throw Error("Unexpected network reconnect");
        },
      },
      list,
    }),
  );
}

test("session discovery does not flash an empty workspace or another session’s runs", () => {
  const cached = { ...initial, data: [pending] };
  for (const html of [page(undefined, cached), page(guest, { ...initial, isFetching: true })]) {
    expect(html).toContain("Loading your workspace");
    expect(html).not.toContain("No runs yet");
    expect(html).not.toContain("Dispatch a drone");
    expect(html).not.toContain(pending.runId);
  }
  const signedOut = page(null, cached);
  expect(signedOut).toContain("Choose a case");
  expect(signedOut).not.toContain(pending.runId);
  expect(signedOut).not.toContain("No runs yet");
  expect(page(guest, { ...initial, data: [] })).toContain("No runs yet");
  const home = page(undefined, cached, false);
  expect(home).toContain("Dispatch a drone");
  expect(home).toContain("Run payment agent");
  expect(home).not.toContain("Loading your workspace");
});

test("a paused read keeps cached cases visibly stale until the connection returns", () => {
  const paused = { ...initial, isPaused: true };
  expect(page(guest, paused)).toContain("when you reconnect");
  const html = page(guest, { ...paused, data: [pending] });
  expect(html).toContain("may be out of date");
  expect(html).toContain('href="/missions/existing_mission"');
  expect(html).not.toContain("No runs yet");
});

for (const cached of [undefined, [], [pending]]) {
  test(
    "the list can fail and retry with " +
      (cached ? cached.length + " cached runs" : "no cached response"),
    async () => {
      const client = new QueryClient();
      const result = Promise.withResolvers<DeskRun[]>();
      let attempts = 0;
      const list = new QueryObserver<DeskRun[]>(client, {
        queryKey: ["private", guest.workspaceId, "runs"],
        enabled: false,
        retry: false,
        gcTime: Infinity,
        initialData: cached,
        queryFn: async () => {
          if (++attempts === 1) throw Error("Run list unavailable");
          return result.promise;
        },
      });
      const detach = list.subscribe(() => {});
      try {
        await list.refetch();
        const failed = page(guest, list.getCurrentResult());
        expect(failed).toContain('role="alert"');
        expect(failed).toContain(cached?.length ? "may be out of date" : "couldn’t load your runs");
        expect(failed).toContain("Retry loading runs");
        const retry = list.refetch({ cancelRefetch: false });
        const pendingRead = page(guest, list.getCurrentResult());
        expect(pendingRead).toContain('role="status"');
        expect(pendingRead).toContain('aria-disabled="true">Retry loading runs');
        for (const html of [failed, pendingRead]) {
          expect(html).not.toContain("No runs yet");
          expect(html).toContain('href="/payments"');
          expect(html).toContain("Review payment terms");
          expect(html).not.toContain("Run payment agent");
          if (cached?.length) {
            expect(html).toContain("Resume");
            expect(html).toContain('href="/missions/existing_mission"');
            expect(html).toContain("New run");
          }
        }
        result.resolve([pending]);
        await retry;
        const restored = page(guest, list.getCurrentResult());
        expect(restored).toContain("Resume a case");
        expect(restored).not.toContain("Retry loading runs");
        expect(restored).not.toContain("out of date");
        expect(attempts).toBe(2);
      } finally {
        detach();
        client.clear();
      }
    },
  );
}

for (const slug of ["delivery", "payments"] as const) {
  test(slug + " shows closed claims on the desk without assuming a refund", () => {
    const r = example(slug, "1")!.archive.receipt;
    const run: DeskRun = {
      ...pending,
      runId: "held_case",
      kind: r.agreement.kind,
      state: {
        agreement: r.agreement,
        reference: "CASE-41",
        owner: "guest",
        stage: "held",
        revision: r.revision,
        revoked: false,
        fees: r.fees,
        principal: r.principal,
        history: [],
        receipts: [r],
        evidence: r.evidence,
        request: null,
        mission: null,
        payment: null,
      },
    };
    const end = r.agreement.claimEnd;
    const pendingCopy = { ...pending, kind: run.kind, runId: "newer_run" };
    const list = { ...initial, data: [run] };
    const cue = "Claims closed · Check settlement";
    expect(page(guest, list, true, end - 1)).not.toContain(cue);
    const due = page(guest, list, true, end);
    expect(due).toContain(cue);
    expect(due).toContain("Resume");
    expect(due).toContain("check for a refund");
    expect(due).not.toContain("XLM returned");
    const earlier = page(guest, { ...list, data: [pendingCopy, run] }, true, end + 1);
    expect(earlier).toContain("Earlier runs");
    expect(earlier).toContain(cue);
    expect(earlier).toContain((slug === "delivery" ? "/missions/" : "/payments/") + run.runId);
    expect(page(null, list, true, end)).not.toContain(cue);
    expect(page(guest, list, false, end)).not.toContain(cue);
    for (const state of [
      { ...list, isPaused: true },
      { ...list, isError: true },
      { ...list, data: [{ ...run, terminal: true }] },
    ])
      expect(page(guest, state, true, end)).not.toContain(cue);
  });
}
