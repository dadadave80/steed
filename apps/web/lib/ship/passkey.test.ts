import { afterEach, beforeEach, expect, test } from "bun:test";
import { deploymentFor, verifyOwnerAuthorization } from "@steed/accounts/owner";
import type { BrowserPasskeys } from "@steed/accounts/sign";
import { reportText } from "@steed/sdk/shipment";
import { readStatement } from "@steed/sdk/statement";
import { readHalf } from "@steed/sdk/waybill";
import type { Act, Answer, Signer } from "@steed/sdk/waybill-types";
import { Keypair, xdr } from "@stellar/stellar-sdk";
import { type FakeChain, fakeSeats, fakeSigner, fakeWorld, playWorld, type World } from "./fake";
import { type PasskeyGround, passkeySigner } from "./passkey";
import { type Kept, type LivePlay, makePlay, type PlayWorld } from "./play";
import { START } from "./sample";
import { ninthOf, seatsOf } from "./session";
import { change, type Passkey, type Store, stored } from "./store";
import type { Seat } from "./types";
import { signingSeats, walletSeat } from "./wallet";

const XLM = 10_000_000n;
const ORIGIN = "http://localhost:4310";
// The software authenticator lives with the sign-in service's tests. It is loaded when the test runs, because the
// hosted build checks this file's types without that folder.
type Device = BrowserPasskeys & {
  chosen: string;
  cancel: boolean;
  keys: Map<string, { x: Uint8Array; y: Uint8Array; counter: number }>;
};
const { SyntheticAuthenticator } = (await import(
  `${import.meta.dir}/../../../../packages/auth-service/test/authenticator`
)) as { SyntheticAuthenticator: new () => Device };

const kept = new Map<string, string>();
const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
beforeEach(() => {
  kept.clear();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
      removeItem: (key: string) => void kept.delete(key),
    },
  });
});
afterEach(() => {
  if (before) Object.defineProperty(globalThis, "localStorage", before);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

type Asked = { faucet: string[]; waited: number };
/** A device with one passkey, the company that passkey made, and Stellar and the faucet in memory. */
async function company(over: Partial<PasskeyGround> = {}) {
  const device = new SyntheticAuthenticator();
  await device.register({ challenge: "AAAA" } as Parameters<Device["register"]>[0]);
  const { x, y } = device.keys.get(device.chosen)!;
  const passkey: Passkey = {
    credentialId: device.chosen,
    publicKey: Buffer.concat([Buffer.of(4), x, y]).toString("base64url"),
    ruleId: 0,
  };
  const { address } = deploymentFor(passkey);
  const asked: Asked = { faucet: [], waited: 0 };
  const money = new Map<string, bigint>();
  const ground: PasskeyGround = {
    origin: () => ORIGIN,
    balanceOf: async (at) => money.get(at) ?? null,
    async askFaucet(at) {
      asked.faucet.push(at);
      money.set(at, 10_000n * XLM);
    },
    wait: async () => void asked.waited++,
    passkeys: device,
    ...over,
  };
  const signer = passkeySigner(address, passkey, ground);
  const prompts = () => device.keys.get(device.chosen)!.counter;
  return { address, asked, device, money, passkey, prompts, signer };
}
const signedIn = (wallet: Store["wallet"], acting: Store["acting"] = 9) =>
  change((store) => {
    store.wallet = wallet;
    store.acting = acting;
  });

test("the fee account is made once, kept before the faucet is asked, and filled when it is low", async () => {
  let keptFirst = false;
  const { signer, asked, money } = await company({
    balanceOf: async (at) => {
      keptFirst ||= stored().feeKey !== null;
      return money.get(at) ?? null;
    },
  });
  expect(stored().feeKey).toBeNull();
  const payer = await signer.feePayer!();
  expect(keptFirst).toBe(true);
  expect(stored().feeKey).toMatch(/^[0-9a-f]{64}$/);
  expect(payer).toBe(fakeSigner(stored().feeKey as string).address);
  expect(asked.faucet).toEqual([payer]);
  // The next call finds it full. Below 20 XLM the faucet fills it again.
  expect(await signer.feePayer!()).toBe(payer);
  expect(asked.faucet).toHaveLength(1);
  money.set(payer, 19n * XLM);
  expect(await signer.feePayer!()).toBe(payer);
  expect(asked.faucet).toEqual([payer, payer]);
  // Another company in this browser pays with the same account. It is a company's in no case.
  expect(await (await company()).signer.feePayer!()).toBe(payer);
  expect(payer).not.toBe(signer.address);

  // Storage cleared, or a second device: a new one is made, and the company is the same.
  kept.clear();
  const next = await signer.feePayer!();
  expect(next).not.toBe(payer);
  expect(asked.faucet.at(-1)).toBe(next);
});

test("a silent faucet stops the call only when the fee account cannot pay for it", async () => {
  const no = () => Promise.reject(Error("The faucet did not pay."));
  let has: bigint | null = null;
  const { signer, asked } = await company({ balanceOf: async () => has, askFaucet: no });
  await expect(signer.feePayer!()).rejects.toThrow("did not pay");
  has = 6n * XLM;
  await expect(signer.feePayer!()).rejects.toThrow("did not pay");
  has = 7n * XLM;
  expect(await signer.feePayer!()).toMatch(/^G/);
  // The faucet said yes and the ledger never shows it.
  const late = await company({ balanceOf: async () => null, askFaucet: async () => {} });
  await expect(late.signer.feePayer!()).rejects.toThrow("still empty");
  expect(late.asked.waited).toBe(40);
  // Stellar is silent. That is not an empty account, and the faucet is not asked.
  const quiet = await company({ balanceOf: no });
  expect(await quiet.signer.feePayer!()).toMatch(/^G/);
  expect([quiet.asked.faucet, asked.faucet]).toEqual([[], []]);
});

test("a passkey signs a report of its own company and no other words, with one prompt", async () => {
  const { signer, address, passkey, prompts, device } = await company();
  const words = (stop: string) =>
    reportText({
      waybill: "ab".repeat(32),
      stop,
      role: "receiver",
      expected: 400,
      counted: 380,
      condition: "opened",
      note: "0".repeat(64),
      time: START,
    });
  const text = words(address);
  const signature = await signer.message(text);
  expect(prompts()).toBe(1);
  expect(signature).toMatch(/^p1\.[\w-]{400,3000}$/);
  expect(await readStatement(text, signature)).toEqual(passkey);
  const other = await company();
  for (const wrong of [
    "hello",
    "",
    words(other.address),
    words(Keypair.random().publicKey()),
    `${text}\n`,
  ])
    await expect(signer.message(wrong)).rejects.toThrow("does not sign this");
  expect(prompts()).toBe(1);
  // The person closes the prompt, and a device that answers for somebody else.
  device.cancel = true;
  await expect(signer.message(text)).rejects.toMatchObject({ code: "CANCELLED" });
  device.cancel = false;
  const { assert } = device;
  device.assert = async (options) => ({ ...(await assert(options)), id: "x", rawId: "x" });
  await expect(signer.message(text)).rejects.toMatchObject({ code: "SIGN_IN" });
  device.assert = (options) => assert({ ...options, challenge: "AAAA" });
  await expect(signer.message(text)).rejects.toThrow("does not check");
});

test("a passkey signs whole permissions and nothing else, and the fee account signs the transaction", async () => {
  const { signer } = await company();
  await expect(signer.authorize("AAAA")).rejects.toThrow("does not sign this");
  await expect(signer.message("hello")).rejects.toThrow();
  await expect(signer.entry!("AAAA", 5)).rejects.toMatchObject({ code: "SCOPE" });
  await signer.feePayer!();
  const envelope = Keypair.random();
  await expect(signer.transaction(envelope.publicKey())).rejects.toThrow();
});

test("the company that signed in holds seat 9 on every screen that signs", async () => {
  const { address, passkey } = await company();
  const wallet = fakeSigner("e1".repeat(32)).address;
  const seats = () =>
    signingSeats(fakeSigner).map((s) => [s.n, s.what, s.name, s.signer.address, !!s.signer.entry]);
  change((store) => {
    for (const seat of [1, 9] as const)
      store.companies.push({ seat, secret: `${seat}${seat}`.repeat(32) });
  });
  const made = fakeSigner("99".repeat(32)).address;
  expect(seats().at(-1)?.[3]).toBe(made);
  signedIn({ address: wallet, name: "Acme" });
  expect(seats()).toHaveLength(2);
  expect(seats().at(-1)).toEqual([9, "Connected wallet", "Acme", wallet, false]);
  signedIn({ address, name: null, passkey });
  expect(seats().at(-1)).toEqual([
    9,
    "Company with a passkey",
    `${address.slice(0, 4)}…${address.slice(-4)}`,
    address,
    true,
  ]);
  // Without its passkey the company cannot sign, so it is on no screen that does.
  signedIn({ address, name: null });
  expect(seats().at(-1)?.[3]).toBe(made);
  signedIn(null);
  expect(seats().at(-1)?.[3]).toBe(made);
});

test("a company with a passkey is signed in only where this browser knows its passkey", async () => {
  const { address, passkey } = await company();
  const wallet = fakeSigner("e1".repeat(32)).address;
  expect([wallet, address, null, undefined, "", "guest"].map(ninthOf)).toEqual([
    wallet,
    null,
    null,
    null,
    null,
    null,
  ]);
  signedIn({ address, name: "Acme", passkey });
  expect(ninthOf(address)).toBe(address);
  expect(ninthOf((await company()).address)).toBeNull();
  const { api } = await fakeWorld(() => START);
  await api.as(address).nameCompany("Acme Cold");
  const { seats } = await seatsOf({
    made: async () => [],
    api: (seat) => api.as(seat.signer.address),
    ninth: async () => ninthOf(address),
  });
  expect(seats.map((s) => [s.n, s.name, s.what, !!s.signer.entry])).toEqual([
    [9, "Acme Cold", "Company with a passkey", true],
  ]);
  // The name is new and the passkey stays.
  expect(stored().wallet).toEqual({ address, name: "Acme Cold", passkey });
});

const code = (answer: Answer<unknown>) => (answer.kind === "refused" ? answer.code : answer.kind);
const count = (chain: FakeChain, kind: Act["kind"]) =>
  chain.sent.filter((act) => act.kind === kind).length;
/** The sample's shipment, with these signers in place of some of its companies, and one ledger for every device. */
async function shipment(own: Partial<Record<Seat["n"], Signer>>) {
  let now = START;
  const seats = fakeSeats().map((s) => ({ ...s, signer: own[s.n] ?? s.signer }));
  const world = await fakeWorld(() => now, {}, seats);
  /** One device: the seats whose keys it holds, and its own store. A carrier's has its logger from the logger link. */
  const device = (held: Seat[], whole = true, over: Partial<PlayWorld> = {}) => {
    const runs: ReturnType<Kept["runs"]> = {};
    const apart: Kept = {
      shipment: () => undefined,
      saveShipment: () => {},
      seed: world.kept.seed,
      saveSeed: () => {},
      run: (id) => runs[id],
      runs: () => runs,
      saveRun: (id, run) => {
        runs[id] = run;
      },
    };
    return makePlay(
      {
        ...playWorld(world),
        seats: held,
        ...(whole ? {} : { kept: apart }),
        wait: async (ms) => {
          now += Math.ceil(ms / 1000);
        },
        ...over,
      },
      world.id,
    );
  };
  const pass = (seconds: number) => {
    now += seconds;
  };
  return { world, seats, device, pass };
}
const nine = (signer: Signer): Seat => ({
  ...walletSeat(signer.address, null, { credentialId: "a", publicKey: "", ruleId: 0 }),
  signer,
});
const states = (play: LivePlay) => play.shipment.trips.map((t) => t.status);

for (const kind of ["passkey", "wallet"] as const)
  test(`a carrier with a ${kind} picks up, files a proof and returns money from the trip screen`, async () => {
    const made = await company();
    const signer = kind === "passkey" ? made.signer : fakeSigner("e1".repeat(32));
    signedIn({
      address: signer.address,
      name: null,
      ...(kind === "passkey" && { passkey: made.passkey }),
    });
    // The demo's companies are in this browser too, but for the carrier, which is the person's own.
    const { world, seats, device, pass } = await shipment({ 2: signer, 3: signer });
    const play = device([...seats.filter((s) => s.n !== 2 && s.n !== 3), nine(signer)]);
    await play.ready;
    expect(code(await play.get().press("lock", 1))).toBe("ok");
    expect(code(await play.get().press("pickup", 1))).toBe("ok");
    expect(states(play.get())[0]).toBe("moving");
    pass(20);
    expect(code(await play.get().press("deliver", 1))).toBe("ok");
    expect(code(await play.get().press("prove", 1))).toBe("ok");
    expect(states(play.get())[0]).toBe("cold");
    expect(world.chain.balance(signer.address)).toBe(80n * XLM);
    // One prompt, for the pickup. A proof needs nobody's yes.
    if (kind === "passkey") expect(made.prompts()).toBe(1);

    // Alone on another device, after the deadline, it returns the shipper's money of a trip that never started.
    pass(8 * 86_400);
    const alone = device([nine(signer)], false);
    await alone.ready;
    expect(alone.get().fault).toBeNull();
    expect(alone.get().me.signer.address).toBe(signer.address);
    const held = world.chain.held();
    expect(code(await alone.get().press("refund", 2))).toBe("ok");
    expect(world.chain.held()).toBeLessThan(held);
    if (kind === "passkey") expect(made.prompts()).toBe(1);
  });

test("a shipper with a passkey locks, takes money back and signs for its box", async () => {
  const { signer, address, passkey, prompts } = await company();
  signedIn({ address, name: "Acme", passkey });
  // The shipper is the first stop too, and the last one.
  const { world, seats, device, pass } = await shipment({ 1: signer, 5: signer, 8: signer });
  const play = device([...seats.filter((s) => ![1, 5, 8].includes(s.n)), nine(signer)]);
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  // One prompt for each trip.
  expect([states(play.get()), prompts()]).toEqual([["open", "open", "open"], 3]);
  expect(code(await play.get().press("pickup", 1))).toBe("ok");
  expect(prompts()).toBe(4);
  const held = world.chain.held();
  expect(code(await play.get().press("withdraw", 3))).toBe("ok");
  expect(prompts()).toBe(5);
  expect(held - world.chain.held()).toBeGreaterThan(0n);
  expect(states(play.get())[2]).toBe("refunded");
  pass(1);
});

test("the page never plays a trip by itself where a person's own company signs", async () => {
  const { signer, address, passkey, prompts } = await company();
  signedIn({ address, name: null, passkey });
  const { world, seats, device } = await shipment({ 2: signer });
  const play = device([...seats.filter((s) => s.n !== 2), nine(signer)]);
  await play.ready;
  await play.get().press("lock", 1);
  await play.get().playItself(1);
  expect([play.get().pagePlays, states(play.get())[0], prompts()]).toEqual([null, "open", 0]);
  // Nor after a reload, whatever a note in this browser says.
  const id = play.get().shipment.trips[0]?.waybillId as string;
  world.kept.saveRun(id, { readings: [], salt: "", refusals: [], byPage: true });
  const again = device([...seats.filter((s) => s.n !== 2), nine(signer)]);
  await again.ready;
  await new Promise((done) => setTimeout(done, 20));
  expect([states(again.get())[0], prompts(), count(world.chain, "pickup")]).toEqual(["open", 0, 0]);
});

test("a demo's shipper beside a person's own company does not hide the own shipment", async () => {
  const { signer, address, passkey } = await company();
  signedIn({ address, name: null, passkey });
  const { device } = await shipment({ 1: signer });
  const demo = { ...(fakeSeats()[0] as Seat) };
  const play = device([demo, nine(signer)]);
  await play.ready;
  expect([play.get().fault, play.get().me.signer.address]).toEqual([null, address]);
  // Nobody of this browser is on it.
  const stranger = device([demo], false);
  await stranger.ready;
  expect(stranger.get().fault).toBe("There is no shipment here for this company.");
  const nobody = device([], false);
  await nobody.ready;
  expect(nobody.get().fault).toBe("Sign in to see this.");
});

for (const first of ["carrier", "giver"] as const)
  test(`two devices: the ${first} signs its half and the other company finishes the pickup`, async () => {
    const [carrier, giver] = [await company(), fakeSigner("e2".repeat(32))];
    // The two are on trips 1 and 2 alike, so that one trip's link can be opened on the other.
    const own = { 2: carrier.signer, 3: carrier.signer, 5: giver, 6: giver };
    const { world, seats, device, pass } = await shipment(own);
    signedIn({ address: carrier.address, name: null, passkey: carrier.passkey });
    const shipper = device(seats.filter((s) => s.n === 1 || s.n === 9));
    await shipper.ready;
    // The plan locks for companies that are not here. This screen needs their keys, so the lock is made with them.
    const whole = device(seats);
    await whole.ready;
    expect(code(await whole.get().press("lock", 1))).toBe("ok");
    const [a, b] = [
      device([nine(carrier.signer)], false),
      device([{ ...(seats[4] as Seat), n: 9 }], false),
    ];
    await Promise.all([a.ready, b.ready]);
    const [signs, ends] = first === "carrier" ? [a, b] : [b, a];
    // Alone, neither can do it.
    expect(code(await signs.get().press("pickup", 1))).toBe("failed");
    expect(signs.get().next).toMatchObject({ press: "pickup", away: [{}] });
    const from = world.chain.sent.length;

    const half = await signs.get().half.sign(1);
    if (half.kind !== "ok") throw Error(signs.get().done ?? "");
    expect(half.value.hash).toMatch(/^h1\.[\w-]+$/);
    // Good for about 8 minutes, on the ledger's clock.
    expect(Math.abs(half.value.until / 1000 - (START + 500))).toBeLessThan(10);
    expect(signs.get().done).toMatch(/^Done as .+: half of the pickup is signed\. Nothing was sent\.$/);
    expect([world.chain.sent.length - from, states(signs.get())[0]]).toEqual([0, "open"]);
    expect(carrier.prompts()).toBe(first === "carrier" ? 1 : 0);

    const link = `#${half.value.hash}`;
    const name = first === "carrier" ? carrier.address : giver.address;
    expect(ends.get().half.read(1, link)).toMatchObject({ from: { address: name } });
    // Its own link is not for its own device, another trip's link is no use here, and other text is no half at all.
    expect(signs.get().half.read(1, link)).toBe("other");
    expect(ends.get().half.read(2, link)).toBe("other");
    expect(ends.get().half.read(1, "#h1.AAAA")).toBeNull();
    expect(ends.get().half.read(1, `#h1.${"A".repeat(200)}`)).toBe("other");
    expect(ends.get().half.read(1, "")).toBeNull();
    expect(code(await ends.get().half.finish(2, link))).toBe("failed");
    expect(ends.get().done).toBe("This link does not fit this pickup. Nothing was sent.");
    expect(world.chain.sent.length).toBe(from);

    expect(code(await ends.get().half.finish(1, link))).toBe("ok");
    expect(states(ends.get())[0]).toBe("moving");
    // The device that signed first does not go on saying that nothing was sent.
    await signs.refresh();
    expect([states(signs.get())[0], signs.get().done]).toEqual(["moving", null]);
    expect(world.chain.balance(carrier.address)).toBe(10n * XLM);
    expect(carrier.prompts()).toBe(1);
    // A used link offers nothing, and pressing it again sends nothing.
    expect(ends.get().half.read(1, link)).toBeNull();
    const sent = world.chain.sent.length;
    expect(code(await ends.get().half.finish(1, link))).toBe("failed");
    expect(world.chain.sent.length).toBe(sent);
    pass(1);
  });

test("a half that has run out, a closed prompt and a trip with other terms finish nothing", async () => {
  const [carrier, giver] = [await company(), fakeSigner("e2".repeat(32))];
  const { world, seats, device, pass } = await shipment({ 2: carrier.signer, 5: giver });
  const whole = device(seats);
  await whole.ready;
  await whole.get().press("lock", 1);
  const [a, b] = [
    device([nine(carrier.signer)], false),
    device([{ ...(seats[4] as Seat), n: 9 }], false),
  ];
  await Promise.all([a.ready, b.ready]);
  carrier.device.cancel = true;
  expect(await a.get().half.sign(1)).toEqual({ kind: "failed", why: "wallet" });
  expect(a.get().done).toBe("The signing prompt was closed. Nothing was signed.");
  carrier.device.cancel = false;
  // The second trip waits for the box, and this carrier is not on it.
  expect((await a.get().half.sign(2)).kind).toBe("failed");
  const half = await a.get().half.sign(1);
  if (half.kind !== "ok") throw Error("no half");
  pass(499);
  await b.refresh();
  expect(b.get().half.read(1, half.value.hash)).toMatchObject({ from: { address: carrier.address } });
  pass(6);
  await b.refresh();
  expect(b.get().half.read(1, half.value.hash)).toBe("late");
  const sent = world.chain.sent.length;
  expect(code(await b.get().half.finish(1, half.value.hash))).toBe("failed");
  expect(b.get().done).toBe(
    "The other company's half has run out. Ask it for a new link. Nothing was sent.",
  );
  // A ledger whose terms are not this trip is never signed for.
  const lying: World["chain"]["read"] = async (ids) => {
    const read = await world.chain.read(ids);
    return read.kind === "ok"
      ? { ...read, value: read.value.map((w) => w && { ...w, terms: { ...w.terms, bonus: 1n } }) }
      : read;
  };
  const lied = device([nine(carrier.signer)], false, { chain: { ...world.chain, read: lying } });
  await lied.ready;
  const prompts = carrier.prompts();
  expect((await lied.get().half.sign(1)).kind).toBe("failed");
  expect([carrier.prompts(), world.chain.sent.length]).toEqual([prompts, sent]);
});

test("what a link carries is the passkey's own permission for that one pickup", async () => {
  const carrier = await company();
  const { seats, device, world } = await shipment({ 2: carrier.signer });
  const whole = device(seats);
  await whole.ready;
  await whole.get().press("lock", 1);
  const play = device([nine(carrier.signer)], false);
  await play.ready;
  const half = await play.get().half.sign(1);
  if (half.kind !== "ok") throw Error("no half");
  const text = half.value.hash.slice(3).replaceAll("-", "+").replaceAll("_", "/");
  const entry = text.padEnd(Math.ceil(text.length / 4) * 4, "=");
  expect(readHalf(entry)).toMatchObject({
    address: carrier.address,
    id: play.get().shipment.trips[0]?.waybillId as string,
  });
  await verifyOwnerAuthorization(
    xdr.SorobanAuthorizationEntry.fromXdr(entry, "base64"),
    { ...carrier.passkey, address: carrier.address },
    ORIGIN,
  );
  expect(count(world.chain, "pickup")).toBe(0);
});
