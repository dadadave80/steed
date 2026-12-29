import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { fakeSigner, fakeWorld } from "../../lib/ship/fake";
import { DRAFT } from "../../lib/ship/sample";
import { ShipFault } from "../../lib/ship/types";
import { InviteView, inviteFault, keepSeed, takeToken } from "./invite";

const token = "ab".repeat(32);
const seed = "cd".repeat(32);

test("the invite page reads the token from after the # and never puts it in a URL or a log", () => {
  const replaced: unknown[] = [];
  const history = { state: { a: 1 }, replaceState: (...args: unknown[]) => replaced.push(args) };
  const logs: unknown[] = [];
  const { log, info, warn, error, debug } = console;
  Object.assign(
    console,
    Object.fromEntries(
      ["log", "info", "warn", "error", "debug"].map((k) => [k, (...a: unknown[]) => logs.push(a)]),
    ),
  );
  try {
    const place = { pathname: "/invite", search: "", hash: `#${token}.${seed}` };
    expect(takeToken(place, history)).toEqual({ token, seed });
    expect(takeToken({ ...place, hash: `#${token}` }, history)).toEqual({ token, seed: null });
    expect(takeToken({ ...place, hash: "" }, history)).toBeNull();
    expect(takeToken({ ...place, hash: "#abc" }, history)).toBeNull();
  } finally {
    Object.assign(console, { log, info, warn, error, debug });
  }
  expect(logs).toEqual([]);
  expect(replaced[0]).toEqual([{ a: 1 }, "", "/invite"]);
  expect(JSON.stringify(replaced)).not.toContain(token);
  expect(JSON.stringify(replaced)).not.toContain(seed);
});

/** A second shipment with nobody in it yet, so there is an invitation to open. */
async function open(slot: string) {
  const world = await fakeWorld(() => 1800000000);
  const shipper = world.api.as(world.seats[0]!.signer.address);
  const { id } = await shipper.create(DRAFT, "another");
  const [invite] = await shipper.invite(id, [{ slot, label: "them" }]);
  const preview = await world.api.as(world.seats[0]!.signer.address).preview(invite!.token);
  return { world, preview, token: invite!.token };
}
const bare = (html: string) => html.replace(/<\/?(b|span)>/g, "");
const view = (preview: Parameters<typeof InviteView>[0]["preview"]) =>
  render(
    createElement(InviteView, { preview, busy: false, fault: null, accepted: false, onAccept() {} }),
  );

test("a carrier's invitation says the three amounts, the deadlines and that nothing is locked", async () => {
  const { preview } = await open("carrier:2");
  const html = bare(view(preview));
  for (const words of [
    "Alder Vale Medical invites you to carry trip 2 of 3.",
    "From Pier 9 Cold Store, East dock, to Bayline Depot, East shore.",
    "15 XLM when you and Pier 9 Cold Store sign the pickup.",
    "70 XLM when Bayline Depot signs for the box.",
    "30 XLM if the box stays sealed, and between 2 and 8 °C.",
    "Pick up within 25 minutes of the lock. Deliver within 35 minutes.",
    "This money is not locked yet. You will see it locked before you move.",
    "This name is what they call themselves. Check the address.",
    "Simulated logger. Alder Vale Medical made this logger’s key, so it could forge this trip’s record too.",
    preview.shipper.address,
    "Connect a wallet and accept",
    "accept with a key made in this browser",
  ])
    expect(html).toContain(words);
});

test("a stop's invitation says what its signature does", async () => {
  const { preview } = await open("stop:1");
  const html = view(preview);
  expect(html).toContain("Alder Vale Medical invites you to be the stop between trip 1 and trip 2.");
  expect(html).toContain("Your signature pays the carrier. A report you sign moves no money.");
  expect(html).not.toContain("XLM");
});

test("a used invitation says so", async () => {
  const { world, token: used } = await open("carrier:2");
  await world.api.as(fakeSigner("71".repeat(32)).address).accept(used);
  const fault = await world.api
    .as(fakeSigner("72".repeat(32)).address)
    .accept(used)
    .catch((error: unknown) => error);
  expect(inviteFault(fault, "Alder Vale Medical")[0]).toBe(
    "This invitation was already used, or was taken back.",
  );
  expect(inviteFault(new ShipFault(409, "EXPIRED", ""), "Alder Vale Medical")).toEqual([
    "This invitation ran out.",
    "Invitations last 72 hours. Ask Alder Vale Medical for a new one.",
  ]);
  expect(inviteFault(new ShipFault(400, "BAD_REQUEST", ""), "Alder Vale Medical")[0]).toBe(
    "A carrier cannot also be the shipper or a stop on its own trip.",
  );
});

test("an accepted carrier goes to its work and a stop to its arrivals", async () => {
  for (const [slot, words, href] of [
    ["carrier:1", "Go to your work", "/work"],
    ["stop:3", "Go to your arrivals", "/arrivals"],
  ] as const) {
    const { preview } = await open(slot);
    const html = render(
      createElement(InviteView, { preview, busy: false, fault: null, accepted: true, onAccept() {} }),
    );
    expect(html).toContain("You are in.");
    expect(html).toContain("will see your address before it locks any money.");
    expect(html).toContain(words);
    expect(html).toContain(`href="${href}"`);
  }
});

test("a carrier's logger seed is kept under its shipment and trip, and a browser that keeps nothing says so", () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const kept = new Map<string, string>();
  const storage = (setItem: (key: string, value: string) => void) =>
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem: (key: string) => kept.get(key) ?? null, setItem },
    });
  try {
    storage((key, value) => void kept.set(key, value));
    keepSeed("fake-2", 2, seed);
    expect(JSON.parse(kept.get("steed.ship.1")!).loggers).toEqual({ "fake-2/2": seed });
    storage(() => {
      throw Error("full");
    });
    let fault: unknown;
    try {
      keepSeed("fake-2", 3, seed);
    } catch (error) {
      fault = error;
    }
    expect(inviteFault(fault, "Alder Vale Medical")[0]).toBe(
      "This browser cannot keep this trip’s key.",
    );
  } finally {
    if (before) Object.defineProperty(globalThis, "localStorage", before);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
