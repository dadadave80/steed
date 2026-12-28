import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as React from "react";
import * as receipts from "../lib/receipts";
import { example, samplePin } from "../lib/samples";
import { Checks } from "./receipt-checks";

// Bun has no DOM. Run the component's own effects and click handler directly, as React would.
// The browser suite covers the rendered result.
type Effect = () => (() => void) | undefined;
const { archive } = example("payments")!;
let mocks: { mockRestore: () => void }[] = [];
let checks: ReturnType<typeof spyOn<typeof receipts, "review">>;
let page: EventTarget;

beforeEach(() => {
  page = new EventTarget();
  Object.assign(globalThis, { window: page });
  checks = spyOn(receipts, "review").mockImplementation(() => new Promise(() => {}));
  mocks = [checks];
});
afterEach(() => {
  for (const mock of mocks) mock.mockRestore();
  Reflect.deleteProperty(globalThis, "window");
  Reflect.deleteProperty(navigator, "onLine");
});

function open(online: boolean, imported = false) {
  Object.defineProperty(navigator, "onLine", { configurable: true, value: online });
  const effects: Effect[] = [];
  mocks.push(
    spyOn(React, "useState").mockImplementation(((value: unknown) => [value, () => {}]) as never),
    spyOn(React, "useRef").mockImplementation(((current: unknown) => ({ current })) as never),
    spyOn(React, "useEffectEvent").mockImplementation(((event: unknown) => event) as never),
    spyOn(React, "useEffect").mockImplementation(((effect: Effect) => effects.push(effect)) as never),
  );
  const { receipt, history: prior } = archive;
  const view = Checks({ receipt, pin: samplePin, prior, complete: true, imported });
  const mount = () => {
    const cleanups = effects.map((effect) => effect());
    return () => {
      for (const clean of cleanups) clean?.();
    };
  };
  // Strict Mode mounts, unmounts and mounts again.
  mount()();
  const leave = mount();
  const button = view.props.children.find((child: React.ReactElement) => child.type === "button");
  return { leave, verify: button.props.onClick as () => void };
}
const later = () => Bun.sleep(5);

test("a public receipt starts one check after mounting, and an imported file starts none", async () => {
  open(true);
  expect(checks).toHaveBeenCalledTimes(0);
  await later();
  expect(checks).toHaveBeenCalledTimes(1);
  open(true, true);
  await later();
  expect(checks).toHaveBeenCalledTimes(1);
});

test("an offline receipt waits for a connection, then checks once", async () => {
  open(false);
  await later();
  expect(checks).toHaveBeenCalledTimes(0);
  page.dispatchEvent(new Event("online"));
  page.dispatchEvent(new Event("online"));
  expect(checks).toHaveBeenCalledTimes(1);
});

test("a returning connection never replaces a check the reader started", () => {
  open(false).verify();
  expect(checks).toHaveBeenCalledTimes(1);
  page.dispatchEvent(new Event("online"));
  expect(checks).toHaveBeenCalledTimes(1);
});

test("a reader who leaves first starts no check, now or when the connection returns", async () => {
  open(true).leave();
  open(false).leave();
  page.dispatchEvent(new Event("online"));
  await later();
  expect(checks).toHaveBeenCalledTimes(0);
});
