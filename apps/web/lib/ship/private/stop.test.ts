import { afterEach, beforeEach, expect, test } from "bun:test";
import { browserAnswer, deviceKeys, openBox, orderKey, refOf, seatSecret } from "@steed/sdk/private";
import type { InvitePreview } from "@steed/sdk/shipment-wire";
import { packStatement, statementChallenge } from "@steed/sdk/statement";
import { checkStatement, STOP_ADDRESS_TAG, stopAddressText } from "@steed/sdk/stop-address";
import { WAYBILL_PIN } from "@steed/sdk/waybill-types";
import { asking } from "../asking";
import { fakeSigner } from "../fake";
import type { Seat } from "../types";
import { ON } from "./on";
import { deviceCompany, memoryShelf } from "./pretend-device";
import {
  choiceOf,
  forPress,
  type Made,
  makeStop,
  perPress,
  type StopFault,
  type StopSigner,
  seatIn,
  signAgain,
} from "./stop";

const R = "11".repeat(32);
const ref = refOf(orderKey(R));
const slot = "stop:1";
const secret = seatSecret(R, slot, 1);
const at = { ref, slot };

/** Every request that left the browser, and everything it kept. */
const leaked: string[] = [];
const before = {
  fetch: globalThis.fetch,
  store: Object.getOwnPropertyDescriptor(globalThis, "localStorage"),
};
beforeEach(() => {
  leaked.length = 0;
  globalThis.fetch = Object.assign(
    async (...given: unknown[]) => {
      leaked.push(JSON.stringify(given));
      throw Error("No network in this test.");
    },
    { preconnect() {} },
  );
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: () => null,
      setItem: (key: string, value: string) => void leaked.push(`${key} ${value}`),
      removeItem: () => {},
    },
  });
});
afterEach(() => {
  globalThis.fetch = before.fetch;
  if (before.store) Object.defineProperty(globalThis, "localStorage", before.store);
  else Reflect.deleteProperty(globalThis, "localStorage");
  asking.over();
});

const kindOf = (work: Promise<unknown>) =>
  work.then(
    () => "made",
    (error: StopFault) => error.kind ?? error,
  );
/** A company whose own key this browser made. */
function browserCompany(digit = "7") {
  const own = digit.repeat(64);
  const signer = fakeSigner(own);
  const seat: Seat = { n: 5, name: "South Depot", short: "South", what: "", signer };
  return { own, seat, ...memoryShelf({ [signer.address]: own }) };
}
type Company = Awaited<ReturnType<typeof deviceCompany>>;
const asks = (company: Company, over: Partial<Parameters<typeof makeStop>[0]> = {}) =>
  makeStop(
    { seat: company.seat, ref, slot, round: 1, name: "North Clinic", secret, had: null, ...over },
    company.ground,
  );
/** What the locked text holds, read with the device's own answer. */
const inside = (made: Made, company: string, answer: string) =>
  openBox(
    deviceKeys(answer).kept,
    `kept|${ref}|${company}|${made.kept.mark}`,
    made.kept.box,
  ) as Promise<{
    seed: string;
    [field: string]: unknown;
  }>;
const written = (value: string) => {
  const bytes = Buffer.from(value, "hex");
  return [value, bytes.toString("base64"), bytes.toString("base64url")];
};

test("one approval makes an address for the order, and nothing that leaves the function gives its key away", async () => {
  const company = await deviceCompany();
  const made = await asks(company);
  expect(company.own.asked).toHaveLength(1);
  const [asked] = company.own.asked;
  // The device is asked for this company's passkey alone, for the statement's own challenge and for one secret.
  const text = stopAddressText(at, made.statement);
  expect(asked).toMatchObject({
    userVerification: "required",
    allowCredentials: [{ type: "public-key", id: company.own.passkey.credentialId }],
    challenge: Buffer.from(await statementChallenge(text, STOP_ADDRESS_TAG)).toString("base64url"),
  });
  expect(made.address).toStartWith("G");
  expect(made.statement).toMatchObject({
    round: 1,
    company: company.address,
    name: "North Clinic",
    address: made.address,
  });
  expect(await checkStatement(at, made.statement)).toEqual(company.own.passkey);
  const [answer] = company.own.answers as [string];
  const kept = await inside(made, company.address, answer);
  expect(kept).toEqual({ v: 1, seat: secret, seed: kept.seed, address: made.address, slot, round: 1 });
  expect(fakeSigner(kept.seed).address).toBe(made.address);
  expect(made.kept.credentialId).toBe(company.own.passkey.credentialId);
  const out = [JSON.stringify(made), ...leaked].join();
  for (const word of [...written(answer), ...written(kept.seed), ...written(secret)])
    expect(out).not.toContain(word);
  expect(leaked).toEqual([]);
  // Another order, or the same one again, gives another address. Nothing about the passkey can be read from it.
  expect((await asks(company)).address).not.toBe(made.address);
});

test("a company that this browser made is asked for nothing", async () => {
  const { seat, own, shelf } = browserCompany();
  const made = await makeStop({
    seat,
    ref,
    slot,
    round: 2,
    name: " - ",
    secret,
    had: null,
    shelf,
  });
  expect(await checkStatement(at, made.statement)).toBe("key");
  // A name that says nothing is no name.
  expect(made.statement.name).toBeNull();
  expect(made.kept.credentialId).toBeNull();
  const kept = await inside(made, seat.signer.address, browserAnswer(own, `stop|${ref}`));
  expect(kept).toMatchObject({ address: made.address, round: 2 });
  for (const word of [...written(own), ...written(kept.seed)])
    expect(JSON.stringify(made)).not.toContain(word);
  // Its key is gone from this browser, or it was never here.
  const away = memoryShelf().shelf;
  expect(
    await kindOf(makeStop({ seat, ref, slot, round: 1, name: null, secret, had: null, shelf: away })),
  ).toBe("unable");
});

test("a device that gives no whole secret, or is another one, makes nothing", async () => {
  for (const [change, kind] of [
    [{ gives: "nothing" }, "unable"],
    [{ gives: "no-extension" }, "unable"],
    [{ gives: 0 }, "unable"],
    [{ gives: 31 }, "unable"],
    [{ gives: 31, away: true }, "unable"],
    [{ away: true }, "away"],
  ] as const) {
    const company = await deviceCompany();
    Object.assign(company.own, change);
    expect(await kindOf(asks(company))).toBe(kind);
    expect(company.own.asked).toHaveLength(1);
  }
  const closed = await deviceCompany();
  closed.device.cancel = true;
  expect(await kindOf(asks(closed))).toBe("closed");
  // It answered without checking who the person is, so nobody can check the statement.
  const unchecked = await deviceCompany();
  unchecked.device.flags = 1;
  expect(await kindOf(asks(unchecked))).toBe("unable");
  // No passkey of this company is known here. Nobody is asked.
  const stranger = await deviceCompany();
  expect(
    await kindOf(
      makeStop({ ...at, seat: closed.seat, round: 1, name: null, secret, had: null }, stranger.ground),
    ),
  ).toBe("unable");
  expect(stranger.own.asked).toHaveLength(0);
  expect(leaked).toEqual([]);
});

test("a company at a second stop signs with the address that it has in the order already", async () => {
  const company = await deviceCompany();
  const first = await asks(company);
  const had = { address: first.address, kept: first.kept };
  const place = { slot: "stop:2", round: 1, secret: seatSecret(R, "stop:2", 1), had };
  const second = await asks(company, place);
  expect(company.own.asked).toHaveLength(2);
  expect(second.address).toBe(first.address);
  expect(await checkStatement({ ref, slot: "stop:2" }, second.statement)).toEqual(company.own.passkey);
  // Its statement is good for its own place and for no other one.
  expect(await checkStatement(at, second.statement)).toBeNull();
  const kept = await inside(second, company.address, company.own.answers[1] as string);
  expect(kept).toMatchObject({ slot: "stop:2", seat: place.secret, address: first.address });

  // There is no usual address to fall back on now, so everything but a closed prompt says so.
  const fails = async (change: object, over: object = place) => {
    const { own } = company;
    const was = { ...own };
    Object.assign(own, change);
    const kind = await kindOf(asks(company, over));
    Object.assign(own, { ...was, asked: own.asked, answers: own.answers });
    return kind;
  };
  expect(await fails({ gives: "nothing" })).toBe("other");
  expect(await fails({ gives: 31 })).toBe("other");
  expect(await fails({ away: true })).toBe("other");
  expect(await fails({ passkey: await company.enroll(1) })).toBe("other");
  const box = `${first.kept.box.slice(0, -2)}AA`;
  const broken = [
    { ...had, kept: { ...first.kept, mark: "0".repeat(16) } },
    { ...had, kept: { ...first.kept, box } },
    { ...had, address: fakeSigner("5".repeat(64)).address },
  ];
  for (const had of broken) expect(await fails({}, { ...place, had })).toBe("other");
  company.device.cancel = true;
  expect(await fails({})).toBe("closed");
});

/** A company that has accepted, and the shelf that remembers it. */
async function accepted() {
  const company = await deviceCompany();
  const made = await asks(company);
  company.own.asked.length = 0;
  const { shelf, take } = memoryShelf();
  const entry = { company: company.address, slot, round: 1, seat: secret, ...made };
  take(ref, { ...entry, address: made.address, kept: made.kept });
  const seat = () => seatIn(company.seat, ref, shelf, company.ground);
  return { ...company, made, shelf, take, acts: seat };
}

test("a seat signs an order with the address that was made for it, and only that order", async () => {
  const { acts, seat, shelf, ground, made, take, own } = await accepted();
  const inOrder = acts();
  expect(inOrder).toMatchObject({ n: 9, name: "North Clinic", signer: { address: made.address } });
  expect(inOrder.usual).toBe(seat);
  // It pays for itself, so the fee account of this browser has no part in it.
  expect(inOrder.signer.feePayer).toBeUndefined();
  expect(inOrder.signer.entry).toBeUndefined();
  // The same object again, and from itself, so that a page can hold on to it.
  expect(acts()).toBe(inOrder);
  expect(seatIn(inOrder, ref, shelf, ground)).toBe(inOrder);
  // Another order, and another company, are as they were. From this seat it is the company's own one.
  expect(seatIn(seat, `p${"0".repeat(32)}`, shelf, ground)).toBe(seat);
  expect(seatIn(inOrder, `p${"0".repeat(32)}`, shelf, ground)).toBe(seat);
  const other = browserCompany().seat;
  expect(seatIn(other, ref, shelf, ground)).toBe(other);
  // It was removed, and accepted again with its usual address. The newest place decides.
  const place = { company: seat.signer.address, slot, round: 2, seat: secret };
  take(ref, { ...place, address: seat.signer.address, kept: null });
  expect(acts()).toBe(seat);
  take(ref, { ...place, round: 3, address: made.address, kept: made.kept });
  expect(acts().signer.address).toBe(made.address);
  expect(own.asked).toHaveLength(0);
});

test("a press opens the address once, however much it signs, and the page says that the device is asked", async () => {
  const { acts, made, own } = await accepted();
  const steps: string[] = [];
  const stop = asking.watch(() => void steps.push(asking.now()?.step ?? "over"));
  const once = perPress(acts().signer);
  const signer = await forPress(once);
  expect(signer.address).toBe(made.address);
  expect(await forPress(once)).toBe(signer);
  // Also where a page signs without opening it first.
  expect(await once.message("a report")).toBe(await signer.message("a report"));
  expect(own.asked).toHaveLength(1);
  expect(steps).toEqual(["device", "signed"]);
  // It asked for the passkey that accepted, and the same secret question. What is signed there moves nothing.
  expect(own.asked[0]?.allowCredentials).toEqual([{ type: "public-key", id: own.passkey.credentialId }]);
  // The next press asks again.
  await forPress(perPress(acts().signer));
  expect(own.asked).toHaveLength(2);
  const out = [JSON.stringify(acts()), ...leaked].join();
  for (const answer of own.answers) expect(out).not.toContain(answer);
  stop();
});

test("the passkey that accepted is asked, not the one that is signed in now", async () => {
  const { acts, made, own, enroll } = await accepted();
  const first = own.passkey.credentialId;
  own.passkey = await enroll(1);
  const signer = await forPress(acts().signer);
  expect(signer.address).toBe(made.address);
  expect(own.asked[0]?.allowCredentials).toEqual([{ type: "public-key", id: first }]);
});

test("a device that does not open the address signs nothing, and says why", async () => {
  const { acts, own, device, shelf, take, made, address } = await accepted();
  const open = () => kindOf((acts().signer as StopSigner).open());
  own.gives = "nothing";
  expect(await open()).toBe("unable");
  own.gives = 31;
  expect(await open()).toBe("unable");
  // A phone that answers through a QR code can give another secret than the one it gave on itself, or none.
  own.away = true;
  expect(await open()).toBe("away");
  own.gives = "right";
  expect(await open()).toBe("made");
  own.away = false;
  device.cancel = true;
  expect(await open()).toBe("closed");
  device.cancel = false;
  const again = (kept: Made["kept"], at = made.address) => {
    take(ref, { company: address, slot, round: 1, seat: secret, address: at, kept });
    return open();
  };
  // The box says which answer locked it, so another answer is known before anything is opened.
  expect(await again({ ...made.kept, mark: "0".repeat(16) })).toBe("other");
  expect(await again({ ...made.kept, box: `${made.kept.box.slice(0, -2)}AA` })).toBe("other");
  expect(await again(made.kept, fakeSigner("5".repeat(64)).address)).toBe("other");
  // This browser has no locked key of it.
  shelf.change((book) => {
    for (const entry of book.taken[ref] ?? []) entry.kept = null;
  });
  const prompts = own.asked.length;
  expect(await open()).toBe("unable");
  expect(own.asked).toHaveLength(prompts);
});

test("a company that this browser made signs with its order's address, and nobody is asked", async () => {
  const { seat, shelf, take } = browserCompany();
  const made = await makeStop({ seat, ref, slot, round: 1, name: null, secret, had: null, shelf });
  const company = seat.signer.address;
  take(ref, { company, slot, round: 1, seat: secret, address: made.address, kept: made.kept });
  const steps: unknown[] = [];
  const stop = asking.watch(() => void steps.push(asking.now()));
  const signer = await forPress(seatIn(seat, ref, shelf).signer);
  expect(signer.address).toBe(made.address);
  expect(steps).toEqual([]);
  stop();
});

test("a company signs for its address again with the passkey that opens it now", async () => {
  const { seat, ground, made, own, enroll, device } = await accepted();
  own.passkey = await enroll(1);
  const again = await signAgain(seat, at, made.statement, ground);
  expect(own.asked).toHaveLength(1);
  // No secret is asked for: the address has signed already, and its key stays locked.
  expect(own.asked[0]?.extensions).toBeUndefined();
  expect(own.answers).toHaveLength(1);
  expect(again).toEqual({ ...made.statement, byCompany: again.byCompany });
  expect(await checkStatement(at, again)).toEqual(own.passkey);
  expect(await signAgain(seatIn(seat, ref), at, made.statement, ground)).toMatchObject({ round: 1 });

  device.cancel = true;
  expect(await kindOf(signAgain(seat, at, made.statement, ground))).toBe("closed");
  device.cancel = false;
  // A statement of another company, or one that never checked, is not signed.
  const prompts = own.asked.length;
  const stranger = browserCompany();
  for (const [place, statement] of [
    [at, { ...made.statement, company: stranger.seat.signer.address }],
    [{ ref, slot: "stop:2" }, made.statement],
    [at, { ...made.statement, name: "Another name" }],
  ] as const)
    expect(await kindOf(signAgain(seat, place, statement, ground))).toBe("other");
  expect(own.asked).toHaveLength(prompts);
});

test("a statement is good for one network, contract, order, place, website and person", async () => {
  const { made, own, passkeys, device, ground } = await accepted();
  const text = stopAddressText(at, made.statement);
  const { signChallenge } = await import("@steed/accounts/sign");
  /** The right passkey signs these words, under this tag. */
  const signs = async (words: string, tag = STOP_ADDRESS_TAG) => {
    const said = await signChallenge(await statementChallenge(words, tag), own.passkey, {
      origin: ground.origin(),
      passkeys,
    });
    return checkStatement(at, {
      ...made.statement,
      byCompany: packStatement({ ...own.passkey, ...said }),
    });
  };
  expect(await signs(text)).toEqual(own.passkey);
  expect(await signs(text.replace(WAYBILL_PIN.passphrase, "Public Global Stellar Network"))).toBeNull();
  expect(await signs(text.replace(WAYBILL_PIN.contract, own.passkey.credentialId))).toBeNull();
  expect(await signs(text.replace(`Order ${ref}`, `Order p${"0".repeat(32)}`))).toBeNull();
  expect(await signs(text.replace(`Place ${slot}`, "Place stop:2"))).toBeNull();
  expect(await signs(text.replace("Invitation 1", "Invitation 2"))).toBeNull();
  expect(await signs(text, "steed/stop-report/passkey/1")).toBeNull();
  device.flags = 1;
  expect(await signs(text)).toBeNull();
  device.flags = 5;
  device.origin = "https://steed.example";
  expect(await signs(text)).toBeNull();
});

test("what a company can choose hangs on what it has in the order already", async () => {
  const company = await deviceCompany();
  const browser = browserCompany();
  const invited = (role: "carrier" | "stop", over: Partial<InvitePreview> = {}): InvitePreview => ({
    ref,
    shipper: { address: fakeSigner("4".repeat(64)).address, name: "Shipper" },
    label: "",
    role,
    position: 1,
    tripCount: 3,
    from: null,
    to: null,
    terms: null,
    expiresAt: 0,
    ...over,
  });
  const choose = (preview: InvitePreview, seat = company.seat, stops = true) => {
    const was = { ...ON };
    Object.assign(ON, { stops });
    const choice = choiceOf(seat, preview, browser.shelf, company.ground);
    Object.assign(ON, was);
    return choice;
  };
  const made = { slot: "stop:2", made: true };
  const usual = { slot: "stop:2", made: false };
  const carries = { slot: "carrier:3", made: false };
  const own = { address: company.address, name: null };

  expect(choose(invited("carrier"))).toBe("plain");
  expect(choose(invited("carrier", { mine: [usual, carries] }))).toBe("plain");
  expect(choose(invited("carrier", { mine: [carries, made] }))).toBe("barred");
  // The carrier's place is barred also in a build that makes no new address.
  expect(choose(invited("carrier", { mine: [made] }), company.seat, false)).toBe("barred");

  expect(choose(invited("stop"))).toBe("made");
  expect(choose(invited("stop"), browser.seat)).toBe("made");
  expect(choose(invited("stop", { mine: [made] }))).toBe("made");
  expect(choose(invited("stop"), company.seat, false)).toBe("plain");
  expect(choose(invited("stop", { shipper: own, mine: [carries] }))).toBe("shipper");
  expect(choose(invited("stop", { mine: [usual, carries] }))).toBe("carrier");
  expect(choose(invited("stop", { mine: [usual] }))).toBe("plain");
  const wallet: Seat = { ...browser.seat, signer: fakeSigner("3".repeat(64)) };
  expect(choose(invited("stop", { mine: [usual] }), wallet)).toBe("wallet");
  // An older order has no addresses of its own.
  expect(choose({ ...invited("stop"), ref: undefined })).toBe("plain");
});
