import { expect, test } from "bun:test";
import { BayScene } from "@steed/bay-scene";
import { EXCEPTION_SECONDS, FLIGHT_SECONDS } from "@steed/engine/desk";
import { EXCEPTION_PROGRESS } from "@steed/mission";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { SourcePanel } from "../../../packages/bay-scene/src/SourcePanel";
import { missionWindow, pendingLabel } from "../lib/progress";
import { example, samplePin } from "../lib/samples";
import { CaseFooter } from "./cases";
import {
  availableFrame,
  FlightReplay,
  followMotionPreference,
  lockFrame,
  replay,
} from "./flight-replay";
import { PaymentGraph } from "./payment-graph";
import { Statement } from "./receipt";

const buttons = (html: string) => html.match(/<button\b[^>]*>/g) ?? [];

test("the duplicate and its original name distinct fees and control one announced detail", () => {
  const html = render(createElement(PaymentGraph, { preview: true, payment: null }));
  const controls = buttons(html);
  const original = controls.find((s) => s.includes("Invoice row 03, payment 03, 1 XLM fee"));
  const duplicate = controls.find((s) => s.includes("Invoice row 04, payment 03, duplicate, 0 XLM fee"));
  const payment = controls.find((s) =>
    s.includes("Inspect transfer 03, 10 XLM, linked to rows 03 and 04"),
  );
  const inspector = html.match(/id="([^"]+)" class="graph-inspector"/)?.[1];
  expect(inspector).toBeTruthy();
  for (const button of [original, duplicate, payment])
    expect(button).toContain('aria-controls="' + inspector + '"');
  expect(original).toContain('aria-pressed="false"');
  expect(duplicate).toContain('aria-pressed="true"');
  expect(html).toContain("Selected row 04");
  expect(html).toContain("Recipient 04 is still owed 10 XLM");
  expect(html).toContain('aria-live="polite" aria-atomic="true"');
});

test("unverified steps are explicitly incomplete without relying on check icons", () => {
  const pending = render(createElement(CaseFooter, { state: undefined }));
  expect(pending.match(/, incomplete</g)).toHaveLength(3);
  const receipt = example("payments")!.archive.receipt;
  const approved = render(
    createElement(CaseFooter, {
      state: {
        stage: "paid",
        evidence: receipt.evidence,
        fees: receipt.fees,
        receipts: [receipt],
      },
    }),
  );
  expect(approved.match(/, complete</g)).toHaveLength(3);
});

test("the new proof is pending without reversing the first three paid fees", () => {
  const { history, receipt } = example("payments")!.archive;
  const html = render(
    createElement(CaseFooter, {
      state: {
        stage: "provable",
        evidence: receipt.evidence,
        fees: history[0]!.fees,
        receipts: history,
      },
    }),
  );
  expect(html).toContain("3 XLM already paid in revision 1.");
  expect(html).toContain("Extra fee paid");
  expect(html).toContain("New proof verified");
  expect(html.match(/, incomplete</g)).toHaveLength(2);
});

test("a paused replay describes the nearest point and how to inspect it from the keyboard", () => {
  const track = replay(EXCEPTION_PROGRESS, false);
  const html = render(
    createElement(FlightReplay, {
      clock: () => 0,
      track,
      deviation: true,
      inspect: () => {},
    }),
  );
  const range = html.match(/<input type="range"[^>]+>/)?.[0];
  expect(range).toContain('aria-valuetext="05:00. Point 11 of 16, outside corridor"');
  const help = range?.match(/aria-describedby="([^"]+)"/)?.[1];
  expect(html).toContain(
    'id="' +
      help +
      '">Use arrow keys to move between samples, Space to play or pause and Enter to inspect.',
  );
  expect(html).toContain('aria-label="Inspect Point 11 of 16, outside corridor at 05:00"');
  expect(html).toContain("75 metres from the planned position");
});

test("reduced motion pauses the view on entry and on change without resuming on its own", () => {
  const preference = Object.assign(new EventTarget(), { matches: true });
  const track = replay(0.4, true);
  const observed: boolean[] = [];
  const detach = followMotionPreference(preference, track, (reduced) => observed.push(reduced));
  expect(track.getState()).toMatchObject({ mode: "pause", progress: 0.4 });
  preference.matches = false;
  preference.dispatchEvent(new Event("change"));
  expect(track.getState().mode).toBe("pause");
  track.setState({ mode: "replay", progress: 0.7 });
  preference.matches = true;
  preference.dispatchEvent(new Event("change"));
  expect(track.getState()).toMatchObject({ mode: "pause", progress: 0.7 });
  detach();
  preference.dispatchEvent(new Event("change"));
  expect(observed).toEqual([true, false, true]);
});

test("mission revocation stops future work without hiding an earlier handoff", () => {
  const run = { stage: "executing", revoked: false, mission: { endsAt: 118 } } as const;
  expect(missionWindow(undefined, 0).planOnly).toBeFalse();
  expect(missionWindow(run, 110).availableToRevoke).toBeTrue();
  expect(missionWindow(run, 118).availableToRevoke).toBeFalse();
  expect(missionWindow({ ...run, revoked: true }, 120)).toEqual({
    live: true,
    reached: false,
    availableToRevoke: false,
    planOnly: false,
  });
  for (const stage of ["revoked", "returned"] as const) {
    expect(missionWindow({ ...run, stage, revoked: true }, 122)).toEqual({
      live: false,
      reached: false,
      availableToRevoke: false,
      planOnly: true,
    });
  }
  const prior = { ...run, revoked: true, mission: { ...run.mission, dockSignature: "record" } };
  for (const stage of ["provable", "held", "returned", "paid"] as const) {
    expect(missionWindow({ ...prior, stage }, 120)).toEqual({
      live: false,
      reached: true,
      availableToRevoke: false,
      planOnly: false,
    });
  }
  const plan = render(createElement(BayScene, { planOnly: true, deviation: true, progress: 1 }));
  expect(plan).toContain("No signed handoff");
  expect(plan).not.toContain("outside the 50 metre allowance");
  expect(plan).not.toContain("inside the allowance");
});

test("the live map and text alternative label future measurements as pending", () => {
  const props = { deviation: true, progress: 0.2, availableProgress: 0.3 };
  const scene = render(createElement(BayScene, props));
  expect(scene).toContain("observations are pending");
  expect(scene).not.toContain("75 metres");
  const info = {
    ...props,
    reserved: 0,
    airspace: false,
    onAirspace: () => {},
    onSeek: () => {},
    state: "flat",
    flat: true,
    onFlat: () => {},
  } as const;
  const details = render(createElement(SourcePanel, info));
  expect(details).not.toContain("75.0 metres");
  expect(details.match(/<td>Pending<\/td>/g)).toHaveLength(11);
  expect(details).toContain("Inspect point 11, pending");
  const ended = render(createElement(SourcePanel, { ...info, planOnly: true }));
  expect(ended).toContain("Planned corridor");
  expect(ended).not.toContain("<table");
});

test("live replay and flat map offer only samples that have arrived", () => {
  const endsAt = 100 + FLIGHT_SECONDS;
  const renderAt = (now: number) => {
    const track = replay(availableFrame(now, endsAt), true);
    return buttons(
      render(
        createElement(FlightReplay, {
          clock: () => now,
          track,
          deviation: true,
          inspect: () => {},
          endsAt,
        }),
      ),
    ).find((button) => button.includes('aria-label="Focus on point 11"'));
  };
  const running = replay(0, true);
  lockFrame(running, EXCEPTION_PROGRESS);
  expect(running.getState()).toMatchObject({ progress: EXCEPTION_PROGRESS, mode: "pause" });
  const point11 = 100 + EXCEPTION_SECONDS;
  expect(availableFrame(0, endsAt)).toBe(0);
  expect(availableFrame(point11, endsAt)).toBe(EXCEPTION_PROGRESS);
  expect(availableFrame(endsAt + 1, endsAt)).toBe(1);
  expect(renderAt(point11 - 0.1)).toContain("disabled");
  expect(renderAt(point11)).not.toContain("disabled");
  const html = render(
    createElement(SourcePanel, {
      deviation: true,
      reserved: 0,
      airspace: false,
      onAirspace: () => {},
      onSeek: () => {},
      availableProgress: EXCEPTION_PROGRESS,
      state: "flat",
      flat: true,
      onFlat: () => {},
    }),
  );
  const points = buttons(html).filter((s) => s.includes('aria-label="Inspect point'));
  expect(points).toHaveLength(16);
  expect(points.filter((s) => !s.includes("disabled"))).toHaveLength(11);
  expect(points[10]).toContain("Inspect point 11, 75.0 metres from plan");
  expect(points[10]).toContain('aria-haspopup="dialog"');
  expect(html).toContain("<td>Outside</td>");
});

test("an imported statement has a focusable heading tied to its warning and Testnet opt-in", () => {
  const archive = example("delivery", "1")!.archive;
  const statement = (pin: typeof samplePin | null) =>
    render(
      createElement(Statement, {
        archive,
        pin,
        imported: true,
        headingRef: { current: null },
      }),
    );
  const html = statement(samplePin);
  const heading = html.match(/<h1[^>]*>/)?.[0];
  const warning = heading?.match(/aria-describedby="([^"]+)"/)?.[1];
  expect(heading).toContain('tabindex="-1"');
  expect(html).toContain('id="' + warning + '">Imported archive.');
  const checkbox = html.match(/<input type="checkbox"[^>]*>/)?.[0];
  expect(checkbox).toBeDefined();
  expect(checkbox).not.toContain("checked");
  expect(html).toContain("Proof checks alone cannot establish ledger settlement.");
  expect(html).toContain('aria-disabled="false"');
  expect(statement(null)).toContain('aria-disabled="true"');
});
test("queued work has an explicit status without claiming the transfer is complete", () => {
  expect(pendingLabel("handoff")).toBe("Checking signed handoff…");
  expect(pendingLabel("claim")).toBe("Confirming fee claim…");
  expect(pendingLabel("refund")).toBe("Returning unearned funds…");
  expect(pendingLabel(undefined)).toBeNull();
});
