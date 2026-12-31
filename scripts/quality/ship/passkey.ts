// Companies with a passkey in every role, on Stellar Testnet. It runs the app's own code: the sign-in, the lock, the
// trip's engine and the reports. A software authenticator stands in for each person's device, and nothing else is made
// up: the accounts, the money and the proofs are real Testnet ones. Every key is gone when the run ends. A part that
// begins with "older" plays an order from before private orders.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { proofRequest, type Raw, sealRecord, toFiling } from "@steed/mission/waybill";
import { type ProvingAssets, prove } from "@steed/prover/engine";
import { isRef } from "@steed/sdk/private";
import { carrierSeed, decodeLink, loggerSeed } from "@steed/sdk/shipment";
import { checkShipment } from "@steed/sdk/shipment-check";
import type { Company, Shipment, Trip } from "@steed/sdk/shipment-wire";
import { reportSigner } from "@steed/sdk/statement";
import { heldHalf, keySigner, readHalf, waybillChain, waybillId } from "@steed/sdk/waybill";
import type { Act, Chain, Filing, Signer, Waybill, WaybillTerms } from "@steed/sdk/waybill-types";
import { rpc, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import { shareLink } from "../../../apps/web/components/ship/shipment";
import { passkeyRecovery } from "../../../apps/web/lib/access";
import { shipClient } from "../../../apps/web/lib/ship/client";
import { type Desk, lock } from "../../../apps/web/lib/ship/lock";
import {
  type Again,
  giveBack,
  handTo,
  inviteTo,
  keep,
  loggerIn,
  type Office,
  planAgain,
  storeNotes,
  storeSealed,
  takeBack,
  takeOff,
  waybillsOf,
} from "../../../apps/web/lib/ship/office";
import { type PasskeyGround, passkeySigner } from "../../../apps/web/lib/ship/passkey";
import { makePlay, storeKept, type Trace } from "../../../apps/web/lib/ship/play";
import { browserShelf } from "../../../apps/web/lib/ship/private/book";
import { fill, START_WITH, short } from "../../../apps/web/lib/ship/private/fund";
import { withSecrets } from "../../../apps/web/lib/ship/private/pretend-device";
import { type Looks, readyToLock } from "../../../apps/web/lib/ship/private/ready";
import { forPress, makeStop, type StopGround, seatIn } from "../../../apps/web/lib/ship/private/stop";
import { vouch } from "../../../apps/web/lib/ship/private/vouch";
import { invented, readings } from "../../../apps/web/lib/ship/prove";
import { deliverBox, draftReport, fileReport, onLedger } from "../../../apps/web/lib/ship/report";
import { DRAFT } from "../../../apps/web/lib/ship/sample";
import { noting } from "../../../apps/web/lib/ship/sent";
import { ownOf } from "../../../apps/web/lib/ship/session";
import { makeSignIn } from "../../../apps/web/lib/ship/sign-in";
import { type SignedIn, SignInFault } from "../../../apps/web/lib/ship/sign-in-types";
import { change, type Passkey, passkeyFor, stored } from "../../../apps/web/lib/ship/store";
import { askFaucet, balanceOf } from "../../../apps/web/lib/ship/testnet";
import type { Seat, ShipApi } from "../../../apps/web/lib/ship/types";
import { walletSeat } from "../../../apps/web/lib/ship/wallet";
import { ownsNow, passkeysOf } from "../../../packages/accounts/src/owned";
import { deploymentFor } from "../../../packages/accounts/src/owner";
import { TESTNET } from "../../../packages/accounts/src/protocol";
import { SyntheticAuthenticator } from "../../../packages/auth-service/test/authenticator";
import { ORIGIN } from "../../../packages/auth-service/test/harness";
import { loadProver } from "../../waybill-finish";
import { steed, throwawaySponsor } from "./serve";

const usage =
  "Usage: bun --no-env-file scripts/quality/ship/passkey.ts --testnet [roles | mixed | back | again | swap | stops | older-roles | older-again | older-swap]";
const XLM = 10_000_000n;
const started = Date.now();
const hex = (bytes = 32) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("hex");

/** Each device has its own store. The app reads the one of the device whose turn it is. */
const turn = new AsyncLocalStorage<Map<string, string>>();
const shelf = (map: Map<string, string>) => ({
  getItem: (key: string) => map.get(key) ?? null,
  setItem: (key: string, value: string) => void map.set(key, value),
  removeItem: (key: string) => void map.delete(key),
});
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  get: () => shelf(turn.getStore() as Map<string, string>),
});

/** The faucet pays one address at a time for a run, and now and then it is busy. */
async function faucet(address: string) {
  for (let left = 4; ; left--)
    try {
      return await askFaucet(address);
    } catch (error) {
      if (!left) throw error;
      await Bun.sleep(1500);
    }
}
const money = async (address: string) => (await balanceOf(address)) ?? 0n;

type Part = { say(words: string): void; chain: Chain; sent: string[] };
/** The chain of one part of the run. Every transaction that lands is told with its hash. */
function part(name: string): Part {
  const sent: string[] = [];
  const say = (words: string) =>
    console.info(`${((Date.now() - started) / 1000).toFixed(1).padStart(6)} s  ${name}  ${words}`);
  const chain = waybillChain(TESTNET.rpcUrl);
  return {
    say,
    sent,
    chain: {
      ...chain,
      async send(act, by) {
        const answer = await chain.send(act, by);
        if (answer.kind === "ok") {
          sent.push(answer.value.hash);
          const kinds = [by.payer, ...by.signers].map((s) =>
            s.address.startsWith("C") ? "passkey" : "key",
          );
          say(`${act.kind} by ${kinds.join(" and ")}  ${answer.value.hash}`);
        } else say(`${act.kind}: ${JSON.stringify(answer)}`);
        return answer;
      },
    },
  };
}

/** One person's browser. The passkeys are the device's, and outlive a store that was cleared. */
function browser(
  api: string,
  { chain, say }: Part,
  assets: ProvingAssets,
  passkeys = new SyntheticAuthenticator(),
) {
  const kept = new Map<string, string>();
  const jar = new Map<string, string>();
  const as = <T>(run: () => Promise<T>) => turn.run(kept, run);
  async function ask(url: string, init: RequestInit) {
    const headers = new Headers(init.headers);
    headers.set("Origin", ORIGIN);
    if (jar.size) headers.set("Cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const response = await fetch(url.replace(ORIGIN, api), { ...init, headers });
    for (const line of response.headers.getSetCookie()) {
      const [name = "", value = ""] = (line.split(";")[0] ?? "").split("=");
      if (value) jar.set(name, value);
      else jar.delete(name);
    }
    return response;
  }
  const client = shipClient({
    fetch: ask,
    origin: () => ORIGIN,
    wait: Bun.sleep,
    // Seat 9 has the passkey. A company with a key of this browser signs in by itself.
    own: (seat) => seat.n !== 9,
  });
  const ground: PasskeyGround = {
    origin: () => ORIGIN,
    balanceOf,
    askFaucet: faucet,
    wait: Bun.sleep,
    passkeys,
  };
  const signIn = makeSignIn({
    origin: ground.origin,
    fetch: ask,
    passkeys,
    recovery: passkeyRecovery({ network: "testnet", epoch: "run", core: "run" }, () => shelf(kept)),
    api: client.shipApi,
    signIn: client.signIn,
    signOut: client.signOut,
    connect: () => Promise.reject(Error("There is no wallet here.")),
    walletSeat,
    onTestnet: async () => true,
    balanceOf,
    askFaucet: faucet,
    owned: { ownsNow, passkeysOf },
    wait: Bun.sleep,
    callPasskey() {},
  });
  const stopGround: StopGround = { origin: ground.origin, passkeys, passkeyFor };
  let seat: Seat | undefined;
  const mine = () => seat as Seat;
  const enter = async (made: SignedIn) => {
    const { address } = made.seat.signer;
    const passkey = passkeyFor(address);
    assert(passkey && deploymentFor(passkey).address === address, "The passkey makes this address");
    assert.equal(made.money, "there");
    seat = { ...made.seat, signer: passkeySigner(address, passkey, ground) };
    return address;
  };
  /** Testnet is busy at times. This person then presses what the words on the screen lead to. */
  async function follow(press: typeof signIn.createPasskey): Promise<SignedIn> {
    for (let left = 8; ; left--)
      try {
        return await press(() => {});
      } catch (error) {
        if (!(error instanceof SignInFault) || !left) throw error;
        say(`${error.head} ${error.line}`);
        if (error.next === "enter") press = signIn.continueWithPasskey;
        else if (error.next === "check") press = signIn.checkCreation;
        else if (error.next === "create") press = signIn.createPasskey;
        else assert.equal(error.next, "again", error.head);
        await Bun.sleep(4000);
      }
  }
  return {
    as,
    passkeys,
    seat: mine,
    signer: () => mine().signer,
    /** Signs for any account with this person's passkey. Only the account itself can say that it is not its own. */
    posingAs: (address: string) =>
      passkeySigner(address, passkeyFor(mine().signer.address) as Passkey, ground),
    address: () => mine().signer.address,
    api: () => client.shipApi(mine()),
    /** Writes an order as a page of the release before private orders does: the server gets all of it. */
    async writeOlder(draft: Draft): Promise<Shipment> {
      const open = await client.resume(mine());
      assert(open, "Nobody is signed in here");
      const answer = await ask(`${ORIGIN}/api/v1/shipments`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": hex(),
          "Steed-Seat": String(mine().n),
          "X-CSRF-Token": open.csrf,
        },
        body: JSON.stringify(draft),
      });
      assert(answer.ok, await answer.clone().text());
      return (await answer.json()) as Shipment;
    },
    /** The server's answers for another company of this browser. */
    apiFor: (other: Seat) => client.shipApi(other),
    ground: stopGround,
    inOrder: (id: string) => seatIn(mine(), id, browserShelf, stopGround),
    /** A company with an ordinary key, which this browser makes and keeps as the demo's are kept. */
    demo: (name: string) =>
      as(async () => {
        const secret = hex();
        change((store) => {
          store.companies.push({ seat: 6, secret });
        });
        seat = { n: 6, name, short: name, what: "", signer: keySigner(secret) };
        await faucet(seat.signer.address);
        return seat.signer.address;
      }),
    create: () => as(async () => enter(await follow(signIn.createPasskey))),
    comeBack: () => as(async () => enter(await follow(signIn.continueWithPasskey))),
    feeAccount: () => as(async () => keySigner(stored().feeKey as string).address),
    /** How often the device has asked its person. */
    prompts: () => [...passkeys.keys.values()].reduce((sum, key) => sum + key.counter, 0),
    play: (id: string, api = client.shipApi) =>
      as(async () => {
        const play = makePlay(
          {
            chain,
            half: { read: readHalf, held: heldHalf },
            seats: [mine()],
            api,
            seatIn: (seat, at) => seatIn(seat, at, browserShelf, stopGround),
            kept: storeKept,
            logger: {
              ...readings,
              file: (trace) => filed(trace, trace.readings, assets),
              forge: (trace, cold) => filed(trace, invented(trace, cold), assets),
            },
            waybillId,
            clock: Date.now,
            wait: Bun.sleep,
            alone: (_, work) => work(),
          },
          id,
        );
        await play.ready;
        return play;
      }),
  };
}
type Browser = ReturnType<typeof browser>;

async function filed(
  trace: Omit<Trace, "readings">,
  raw: readonly Raw[],
  assets: ProvingAssets,
): Promise<Filing> {
  const { id, seed: loggerSeed, pickedAt, deliveredAt, salt } = trace;
  const record = sealRecord({ id, loggerSeed, raw, pickedAt, deliveredAt, salt });
  return toFiling(record, await prove(proofRequest(record), assets));
}

/** older: the order is one from before private orders. */
type Run = { api: string; part: Part; assets: ProvingAssets; older?: boolean };
type Draft = typeof DRAFT;
/** Writes the order as this run's kind, and keeps in the shipper's browser what it alone has. */
async function write(shipper: Browser, draft: Draft, older?: boolean) {
  const api = shipper.api();
  await api.nameCompany("Passkey shipper");
  const made = await (older ? shipper.writeOlder(draft) : api.create(draft, hex()));
  assert.equal(made.privacy, older ? undefined : "open");
  assert.equal(isRef(made.id), !older);
  const { box } = keep(made.id, made, draft.orderFile);
  return { id: made.id, box };
}

/** What the shipper's own pages have to work with. */
const officeOf = (shipper: Browser, { chain }: Part): Office => ({
  me: shipper.seat(),
  seats: [shipper.seat()],
  spare: null,
  api: shipper.api(),
  chain,
  secrets: keep,
  held: (at) => stored().shipments[at],
  signed: storeNotes,
  sealed: storeSealed,
});
/** What an invitation's link gives the company that opens it: a private order's own secret, or an older one's token. */
const tokenOf = (link?: string) => {
  const token = /\/invite#([0-9a-f]{64}|i2\..+)$/.exec(link ?? "")?.[1];
  assert(token, "This is no invitation's link");
  return token;
};
/**
 * The carrier opens trip 1 and has the key of its logger. In a private order the key stands in the carrier's own page.
 * In an older one it comes in the link that the shipper's page copies after the lock.
 */
async function hand(id: string, part: Part, shipper: Browser, who: Browser) {
  if (isRef(id)) {
    const play = await who.play(id);
    assert.equal(play.get().logger.keys[1], "here", "The carrier's page has no key");
    return play;
  }
  const handed = await shipper.as(async () => {
    const office = officeOf(shipper, part);
    const { trips } = await office.api.get(id);
    const trip = trips.find((t) => t.live && t.position === 1) as Trip;
    return handTo(office, ORIGIN, id, trip, (await waybillsOf(office, id, trips)) ?? new Map());
  });
  assert(handed, "The shipper's page has no logger link");
  assert.equal(handed.address, who.address());
  const play = await who.play(id);
  const seed = loggerIn(new URL(handed.link).hash) as string;
  assert.equal(await who.as(async () => play.get().logger.keep(1, seed)), "kept");
  return play;
}

/**
 * Four people on four devices, each with a passkey. One press locks two trips. The first goes from the order to the
 * stop's report, and the money of the second goes back.
 */
async function roles({ api, part, assets, older }: Run) {
  const { say, chain, sent } = part;
  const people = Array.from({ length: 4 }, () => browser(api, part, assets));
  const [shipper, giver, carrier, receiver] = people as [Browser, Browser, Browser, Browser];
  // The server makes three companies at a time and tells a fourth to wait.
  await Promise.all(people.slice(0, 3).map((p) => p.create()));
  await receiver.create();
  for (const [n, p] of people.entries())
    say(`${["shipper", "giver", "carrier", "receiver"][n]} is ${p.address()}`);
  const { id, token } = await shipper.as(async () => {
    const api = shipper.api();
    const draft = { ...DRAFT, stops: DRAFT.stops.slice(0, 3), trips: DRAFT.trips.slice(0, 2) };
    const made = await write(shipper, draft, older);
    const slots = ["stop:0", "carrier:1", "stop:1", "carrier:2", "stop:2"];
    const invites = await api.invite(
      made.id,
      slots.map((slot) => ({ slot, label: slot })),
    );
    const token = (slot: string) => invites.find((i) => i.slot === slot)?.token as string;
    return { id: made.id, token };
  });
  await giver.as(() => giver.api().accept(token("stop:0")));
  await receiver.as(() => receiver.api().accept(token("stop:1")));
  await shipper.as(() => shipper.api().accept(token("stop:2")));
  await carrier.as(async () => {
    await carrier.api().accept(token("carrier:1"));
    await carrier.api().accept(token("carrier:2"));
  });

  // The lock takes exactly the two trips' money, 80 and 115 XLM, from the smart account. The fees come from the
  // browser's other account.
  let before = await money(shipper.address());
  let asked = shipper.prompts();
  await shipper.as(async () => {
    const me = shipper.seat();
    const api = shipper.api();
    const desk = {
      me,
      api,
      chain,
      held: (at: string) => stored().shipments[at],
      signed: storeNotes,
      sealed: storeSealed,
    };
    const done = await lock(desk, id, await api.get(id));
    assert.deepEqual([done.answer.kind, done.locked], ["ok", [1, 2]], JSON.stringify(done));
  });
  assert.equal(before - (await money(shipper.address())), 195n * XLM);
  assert.equal(shipper.prompts() - asked, 2, "One prompt for each trip");

  // The carrier signs its half on its own device, and the giver's device sends the pickup.
  const [drives, gives] = [await hand(id, part, shipper, carrier), await giver.play(id)];
  before = await money(carrier.address());
  let count = sent.length;
  const half = await carrier.as(() => drives.get().half.sign(1));
  assert(half.kind === "ok", drives.get().done ?? "No half");
  assert.equal(sent.length, count);
  const link = `#${half.value.hash}`;
  asked = giver.prompts();
  const finished = await giver.as(() => gives.get().half.finish(1, link));
  assert.equal(finished.kind, "ok", gives.get().done ?? "");
  assert.equal(giver.prompts() - asked, 1);
  assert.equal((await money(carrier.address())) - before, 10n * XLM);
  count = sent.length;
  assert.equal((await giver.as(() => gives.get().half.finish(1, link))).kind, "failed");
  assert.equal(sent.length, count, "A used link sends nothing");
  say("the pickup link is used up, and a second press sent nothing");

  // The logger needs a few seconds for its readings.
  await carrier.as(() => drives.get().refresh());
  await Bun.sleep(16_000);
  const signs = await receiver.play(id);
  const delivered = await receiver.as(() => signs.get().press("deliver", 1));
  assert.equal(delivered.kind, "ok", signs.get().done ?? "");
  assert.equal((await money(carrier.address())) - before, 60n * XLM);
  await carrier.as(() => drives.get().refresh());
  asked = carrier.prompts();
  const proved = await carrier.as(() => drives.get().press("prove", 1));
  assert.equal(proved.kind, "ok", drives.get().done ?? "");
  assert.equal(carrier.prompts(), asked, "A proof asks nobody");
  assert.equal((await money(carrier.address())) - before, 80n * XLM);

  // The giver's report: the server takes it, and a reader checks it alone.
  const { goods, trips } = await giver.as(() => giver.api().get(id));
  const trip = trips[0];
  assert(trip?.waybillId && trip.receiver);
  assert.equal((await waybill(part, trip.waybillId)).state, "Cold");
  const expected = goods.reduce((sum, { quantity }) => sum + quantity, 0);
  const text = draftReport({
    trip,
    stop: giver.address(),
    expected,
    entry: { how: "intact", counted: expected, note: "" },
    time: Math.floor(Date.now() / 1000),
  });
  const signature = await giver.as(() => giver.signer().message(text));
  const saved = await giver.as(() => giver.api().report(id, { text, signature, note: "" }));
  assert.equal(saved.signer.address, giver.address());
  const by = await reportSigner(text, signature);
  assert(by && by !== "key");
  assert.equal(await ownsNow({ address: giver.address(), ...by }), "yes");
  assert.equal(await ownsNow({ address: carrier.address(), ...by }), "no");
  const whole = await shipper.as(() => shipper.api().get(id));
  const second = whole.trips.find((t) => t.position === 2);
  assert(second);
  before = await money(shipper.address());
  const returned = await shipper.as(() =>
    takeBack(
      { me: shipper.seat(), chain, held: (at) => stored().shipments[at], signed: storeNotes },
      id,
      whole,
      second,
    ),
  );
  assert.equal(returned.answer.kind, "ok", returned.answer.kind);
  assert.equal((await money(shipper.address())) - before, 115n * XLM);
  say("the giver's report checks, and its passkey owns the giver's company and not the carrier's");
}

const TRIP = { pickup_fee: 10n * XLM, delivery_fee: 50n * XLM, bonus: 20n * XLM };
type Four = Record<"sponsor" | "giver" | "carrier" | "receiver", string>;
/** The contract takes no delivery in the first 15 seconds of a trip, one for each reading after the first. */
async function longEnough(part: Part, id: string) {
  const { picked_at } = await waybill(part, id);
  await ledgerAt(part, picked_at + 15);
}
/** Waits until the ledger's own clock has reached a time. */
async function ledgerAt({ chain }: Part, at: number) {
  for (;;) {
    const time = await chain.time();
    if (time.kind === "ok" && time.value.at >= at) return;
    await Bun.sleep(1000);
  }
}
type Times = { pickup: number; trip?: number; prove?: number };
async function open(part: Part, shipper: Signer, who: Four, times: Times) {
  const time = await part.chain.time();
  assert(time.kind === "ok");
  const seed = hex();
  const pickup_by = time.value.at + times.pickup;
  const terms: WaybillTerms = {
    ...TRIP,
    ...who,
    logger: readings.key(seed),
    pickup_by: BigInt(pickup_by),
    deliver_by: BigInt(pickup_by + (times.trip ?? 600)),
    prove_secs: times.prove ?? 600,
    nonce: hex(),
  };
  await send(part, { kind: "open", terms }, shipper);
  return { id: waybillId(terms), seed, terms };
}
/** Sends one call. A call that a busy node left open is sent again: the contract takes each step once. */
async function send(part: Part, act: Act, payer: Signer, ...signers: Signer[]) {
  for (let left = 4, open = false; ; left--) {
    const answer = await part.chain.send(act, { payer, signers });
    if (answer.kind === "ok") return;
    if (open && answer.kind === "refused" && (answer.code === 302 || answer.code === 304)) return;
    assert(answer.kind === "silent" && left, `${act.kind}: ${JSON.stringify(answer)}`);
    open = true;
    await Bun.sleep(5000);
  }
}
async function waybill({ chain }: Part, id: string): Promise<Waybill> {
  const read = await chain.read([id]);
  assert(read.kind === "ok" && read.value[0]);
  return read.value[0];
}
/** A company with an ordinary key, as the demo makes them. */
async function ordinary() {
  const signer = keySigner(hex());
  await faucet(signer.address);
  return signer;
}

/** Companies with a passkey and with ordinary keys on the same trip, both ways round. */
async function mixed({ api, part, assets }: Run) {
  const { chain } = part;
  const [one, two] = [browser(api, part, assets), browser(api, part, assets)];
  const [driver, stop] = await Promise.all([ordinary(), ordinary(), one.create(), two.create()]);

  // The shipper and the giver have a passkey. The carrier and the receiver have keys, and the carrier pays the fees.
  const here = {
    sponsor: one.address(),
    giver: one.address(),
    carrier: driver.address,
    receiver: stop.address,
  };
  const a = await one.as(() => open(part, one.signer(), here, { pickup: 600 }));
  const before = await money(driver.address);
  await one.as(() => send(part, { kind: "pickup", id: a.id }, driver, one.signer()));
  const first = await waybill(part, a.id);
  assert.equal(first.state, "Moving");

  // The other way round: the shipper and the giver have keys, and the carrier and the receiver a passkey each.
  const there = {
    sponsor: stop.address,
    giver: driver.address,
    carrier: two.address(),
    receiver: one.address(),
  };
  const b = await open(part, stop, there, { pickup: 600 });
  // The giver's half is signed with a key, and the passkey's device sends the pickup.
  const act = { kind: "pickup", id: b.id } as const;
  const half = await chain.half(act, driver);
  assert(half.kind === "ok");
  assert.equal(readHalf(half.value.entry)?.address, driver.address);
  const held = heldHalf(half.value.entry);
  const mineBefore = await money(two.address());
  await two.as(() => send(part, act, two.signer(), held));
  assert.equal((await money(two.address())) - mineBefore, 10n * XLM);

  await longEnough(part, b.id);
  await send(part, { kind: "deliver", id: a.id }, stop);
  await one.as(() => send(part, { kind: "deliver", id: b.id }, one.signer()));
  const proof = async (at: typeof a, cold: boolean) => {
    const { picked_at: pickedAt, delivered_at: deliveredAt } = await waybill(part, at.id);
    const trace = { id: at.id, seed: at.seed, pickedAt, deliveredAt, salt: hex(31).padStart(64, "0") };
    return filed(trace, invented(trace, cold), assets);
  };
  await send(part, { kind: "prove", id: a.id, ...(await proof(a, true)) }, driver);
  assert.equal((await waybill(part, a.id)).state, "Cold");
  // The box was opened on the second trip, so its last money goes back to the shipper and not to the passkey.
  const answer = await proof(b, false);
  await two.as(() => send(part, { kind: "prove", id: b.id, ...answer }, two.signer()));
  assert.equal((await waybill(part, b.id)).state, "Warm");
  assert.equal((await money(two.address())) - mineBefore, 60n * XLM);
  // An ordinary account also pays its own fees, so its part is a little under 80 XLM.
  const got = (await money(driver.address)) - before;
  assert(got > 78n * XLM && got <= 80n * XLM, String(got));

  // Another person's passkey signs for the giver. The giver's own account refuses it, and nothing is sent.
  const c = await one.as(() => open(part, one.signer(), here, { pickup: 600 }));
  const [count, asked] = [part.sent.length, two.prompts()];
  const refused = await two.as(() =>
    chain.send({ kind: "pickup", id: c.id }, { payer: driver, signers: [two.posingAs(one.address())] }),
  );
  assert.deepEqual(refused, { kind: "failed", why: "signature" });
  assert.deepEqual([part.sent.length - count, two.prompts() - asked], [0, 1]);
  assert.equal((await waybill(part, c.id)).state, "Open");
  await one.as(() => send(part, { kind: "refund", id: c.id }, one.signer()));
}

/** Every way that a shipper with a passkey gets its money back, also from a browser that was cleared. */
async function back({ api, part, assets }: Run) {
  const { say } = part;
  const old = browser(api, part, assets);
  const [driver] = await Promise.all([ordinary(), old.create()]);
  const address = old.address();
  const who = { sponsor: address, giver: address, carrier: driver.address, receiver: address };
  const start = await money(address);
  const [early, late, lost, silent] = await old.as(async () => {
    const lost = await open(part, old.signer(), who, { pickup: 30, trip: 60 });
    await send(part, { kind: "pickup", id: lost.id }, driver, old.signer());
    const late = await open(part, old.signer(), who, { pickup: 15 });
    const silent = await open(part, old.signer(), who, { pickup: 600, prove: 60 });
    await send(part, { kind: "pickup", id: silent.id }, driver, old.signer());
    const early = await open(part, old.signer(), who, { pickup: 600 });
    assert.equal(start - (await money(address)), 320n * XLM);
    await longEnough(part, silent.id);
    await send(part, { kind: "deliver", id: silent.id }, old.signer());
    return [early, late, lost, silent] as const;
  });

  // The browser's store is cleared. The same passkey comes back to the same company, with a new account for the fees.
  const spent = await old.feeAccount();
  const now = browser(api, part, assets, old.passkeys);
  assert.equal(await now.comeBack(), address);
  let before = await money(address);
  let asked = now.prompts();
  await now.as(() => send(part, { kind: "refund", id: early.id }, now.signer()));
  assert.notEqual(await now.feeAccount(), spent);
  assert.equal((await money(address)) - before, 80n * XLM);
  assert.equal(now.prompts() - asked, 1, "Taking the money back before the pickup time is signed for");
  say("a cleared browser came back to the same company and took 80 XLM back");

  // After a deadline nobody has to sign, and the money still goes to the shipper.
  asked = now.prompts();
  for (const [{ id, terms }, due] of [
    [late, 80n],
    [lost, 70n],
    [silent, 20n],
  ] as const) {
    const w = await waybill(part, id);
    const until =
      w.state === "Open"
        ? terms.pickup_by
        : w.state === "Moving"
          ? terms.deliver_by
          : w.delivered_at + terms.prove_secs;
    await ledgerAt(part, Number(until));
    before = await money(address);
    await now.as(() => send(part, { kind: "refund", id }, now.signer()));
    assert.equal((await money(address)) - before, due * XLM);
    assert.equal((await waybill(part, id)).state, "Refunded");
  }
  assert.equal(now.prompts(), asked, "After a deadline nobody is asked");
  // The carrier kept what it had earned: two pickups and one delivery.
  assert.equal(start - (await money(address)), 70n * XLM);
}

/**
 * Five people on five devices, and one box that nobody signs for, twice. The carrier keeps it and tries again. Then
 * another carrier takes it over, closes its page after the pickup and proves the trip when it opens the page again. A
 * reader of the shared link finds no gap. The deadlines are real, so this part takes about eight minutes.
 */
async function again({ api, part, assets, older }: Run) {
  const { say, chain, sent } = part;
  const people = Array.from({ length: 5 }, () => browser(api, part, assets));
  const [shipper, giver, first, next, stop] = people as [Browser, Browser, Browser, Browser, Browser];
  for (const p of people) await p.create();
  const terms = { ...(DRAFT.trips[0] as (typeof DRAFT.trips)[number]) };
  const { mode: _, ...times } = { ...terms, pickupBy: 90, deliverBy: 160, proveSecs: 600 };
  const office = () => officeOf(shipper, part);
  const id = await shipper.as(async () => {
    const at = office();
    const draft = {
      ...DRAFT,
      stops: DRAFT.stops.slice(0, 2),
      trips: [{ ...times, mode: terms.mode }],
    };
    const made = await write(shipper, draft, older);
    for (const [slot, who] of [
      ["stop:0", giver],
      ["stop:1", stop],
      ["carrier:1", next],
    ] as const) {
      const links = await inviteTo(at, ORIGIN, made.id, slot, slot);
      await who.as(() => who.api().accept(tokenOf(links[slot])));
    }
    // The wrong carrier was invited. It is taken off, and the right one takes its place.
    say(await takeOff(at, made.id, await at.api.get(made.id), "carrier:1"));
    const links = await inviteTo(at, ORIGIN, made.id, "carrier:1", "carrier:1");
    await first.as(() => first.api().accept(tokenOf(links["carrier:1"])));
    return made.id;
  });
  const shown = () => shipper.as(() => shipper.api().get(id));
  const live = async () => (await shown()).trips.find((t) => t.live) as Trip;
  const locks = () =>
    shipper.as(async () => {
      const done = await lock(office(), id, await shipper.api().get(id));
      assert.deepEqual([done.answer.kind, done.locked], ["ok", [1]], JSON.stringify(done));
    });
  const pickup = async (from: Browser, to: Browser, page: Awaited<ReturnType<Browser["play"]>>) => {
    const gives = await from.play(id);
    const half = await from.as(() => gives.get().half.sign(1));
    assert(half.kind === "ok", gives.get().done ?? "No half");
    const done = await to.as(() => page.get().half.finish(1, half.value.hash));
    assert.equal(done.kind, "ok", page.get().done ?? "");
  };
  /** Nobody signs for the box. After the deadline what is left of the money goes back. */
  const missed = async () => {
    const whole = await shown();
    const trip = whole.trips.find((t) => t.live) as Trip;
    await ledgerAt(part, trip.terms.deliverBy);
    const before = await money(shipper.address());
    const back = await shipper.as(() => takeBack(office(), id, whole, trip));
    assert.equal(back.answer.kind, "ok", back.answer.kind);
    assert.equal((await money(shipper.address())) - before, 70n * XLM);
    for (let left = 20; (await live()).status !== "refunded"; left--) {
      assert(left, "The server never saw the refund");
      await Bun.sleep(1000);
    }
  };
  const plan = (carrier: Again["carrier"]) =>
    shipper.as(async () => {
      const whole = await shipper.api().get(id);
      const trip = whole.trips.find((t) => t.live) as Trip;
      return planAgain(office(), id, whole, trip, { ...times, carrier });
    });

  await locks();
  const page = await hand(id, part, shipper, first);
  await pickup(giver, first, page);
  await missed();
  say("nobody signed for the box, and 70 XLM came back");

  // The carrier keeps the box, so the shipper hands it over. The key of the first try opens nothing now: an older
  // order's carrier waits for the new link, and a private one's page brings the new key itself.
  await plan("holder");
  await locks();
  await first.as(() => page.refresh());
  assert.deepEqual(page.get().logger.keys, { 1: older ? "other" : "here" });
  if (older) {
    const count = sent.length;
    assert.equal((await first.as(() => page.get().half.sign(1))).kind, "failed");
    assert.equal(sent.length, count);
    say(page.get().done ?? "");
  }
  await pickup(shipper, first, await hand(id, part, shipper, first));
  await missed();

  // Another carrier takes the box from the first one, which signs for that.
  const made = await plan({ label: "carrier:1" });
  assert(typeof made !== "string");
  await shipper.as(async () => {
    const links = await inviteTo(office(), ORIGIN, id, "carrier:1", made.label);
    await next.as(() => next.api().accept(tokenOf(links["carrier:1"])));
  });
  await locks();
  const last = await live();
  assert.equal(last.giver?.address, first.address());
  const before = await money(next.address());
  await pickup(first, next, await hand(id, part, shipper, next));
  // Its page is closed from here on. The stop signs on its own device.
  await longEnough(part, last.waybillId as string);
  await Bun.sleep(10_000);
  const signs = await stop.play(id);
  assert.equal(
    (await stop.as(() => signs.get().press("deliver", 1))).kind,
    "ok",
    signs.get().done ?? "",
  );
  const opened = await next.play(id);
  const proved = await next.as(() => opened.get().press("prove", 1));
  assert.equal(proved.kind, "ok", opened.get().done ?? "");
  assert.equal((await money(next.address())) - before, 80n * XLM);
  say("the page was closed while the box was out, and the whole 80 XLM was earned");

  const whole = await shown();
  const link = await shipper.as(async () =>
    shareLink({ ...whole, key: stored().shipments[id]?.key }, ORIGIN),
  );
  const parts = decodeLink(new URL(link as string).hash.slice(1));
  assert(!("fault" in parts), "The shared link cannot be read");
  const check = await checkShipment(whole.shipmentId as string, parts, chain);
  assert.deepEqual([check.state, check.faults, check.tries.length], ["arrived", [], 3]);
  assert.deepEqual([check.rows.oneShipment, check.rows.custody], ["holds", "holds"]);
  say("the shared link holds: three tries, one shipment, no gap");
}

/** What the ledger made of a call that is sent although it can only fail, and what the contract said to it. */
async function refusedOnLedger(part: Part, act: Act, payer: Signer, limits: string) {
  let sent = "";
  const watched: Signer = {
    ...payer,
    transaction: (envelope) => {
      sent = envelope;
      return payer.transaction(envelope);
    },
  };
  const answer = await part.chain.send(act, { payer: watched, signers: [], limits });
  const node = new rpc.Server(TESTNET.rpcUrl);
  const tx = TransactionBuilder.fromXDR(sent, TESTNET.networkPassphrase);
  const hash = Buffer.from(tx.hash()).toString("hex");
  const { status } = await node.pollTransaction(hash, { attempts: 30 });
  // The public node turns questions away when it is busy. The pages ask again by themselves, and so does this.
  const ask = async (left = 10): Promise<rpc.Api.SimulateTransactionResponse> => {
    try {
      return await node.simulateTransaction(tx);
    } catch (error) {
      if (!left || (error as { code?: number }).code !== -32004) throw error;
      await Bun.sleep(2000);
      return ask(left - 1);
    }
  };
  const said = await ask();
  assert(rpc.Api.isSimulationError(said), "The contract takes this call");
  return { answer, hash, status, why: said.error.split("\n")[0] ?? "" };
}

/**
 * A carrier is invited, takes the trip and is taken off again, and another one carries the box. The first one then files
 * a proof about the other's waybill with each key it can ever have had: the one that an invitation carried in the
 * releases before this one, and the one that would have been its own. The contract refuses both, and the carrier that
 * drove earns the whole bonus.
 */
async function swap({ api, part, assets, older }: Run) {
  const { say, chain } = part;
  const people = Array.from({ length: 3 }, () => browser(api, part, assets));
  const [shipper, gone, driver] = people as [Browser, Browser, Browser];
  await Promise.all(people.map((p) => p.create()));
  const { mode, ...terms } = DRAFT.trips[0] as (typeof DRAFT.trips)[number];
  const office = () => officeOf(shipper, part);
  const { id, box } = await shipper.as(async () => {
    const at = office();
    const trip = { ...terms, mode, pickupBy: 600, deliverBy: 1200, proveSecs: 600 };
    const draft = { ...DRAFT, stops: DRAFT.stops.slice(0, 2), trips: [trip] };
    const made = await write(shipper, draft, older);
    const invite = async (slot: string, who: Browser) => {
      const links = await inviteTo(at, ORIGIN, made.id, slot, slot);
      await who.as(() => who.api().accept(tokenOf(links[slot])));
    };
    await invite("stop:0", shipper);
    await invite("stop:1", shipper);
    await invite("carrier:1", gone);
    say(await takeOff(at, made.id, await at.api.get(made.id), "carrier:1"));
    await invite("carrier:1", driver);
    const done = await lock(at, made.id, await at.api.get(made.id));
    assert.deepEqual([done.answer.kind, done.locked], ["ok", [1]], JSON.stringify(done));
    return made;
  });
  const { trips } = await shipper.as(() => shipper.api().get(id));
  const at = trips[0]?.waybillId as string;
  const logger = (await waybill(part, at)).terms.logger;
  const right = carrierSeed(box, 1, 0, driver.address());
  const wrong = {
    "the key of an old invitation": loggerSeed(box, 1, 0),
    "the key of its own name": carrierSeed(box, 1, 0, gone.address()),
  };
  assert.equal(logger, readings.key(right));
  for (const seed of Object.values(wrong)) assert.notEqual(logger, readings.key(seed));

  const before = await money(driver.address());
  const [page, desk] = [await hand(id, part, shipper, driver), await shipper.play(id)];
  const half = await shipper.as(() => desk.get().half.sign(1));
  assert(half.kind === "ok", desk.get().done ?? "No half");
  const picked = await driver.as(() => page.get().half.finish(1, half.value.hash));
  assert.equal(picked.kind, "ok", page.get().done ?? "");
  await longEnough(part, at);
  const signed = await shipper.as(() => desk.get().press("deliver", 1));
  assert.equal(signed.kind, "ok", desk.get().done ?? "");

  /** A whole record and its proof about this trip, signed with this seed. Nobody but the logger's holder can tell. */
  const { picked_at: pickedAt, delivered_at: deliveredAt } = await waybill(part, at);
  const about = async (seed: string, cold: boolean): Promise<Act> => {
    const trace = { id: at, seed, pickedAt, deliveredAt, salt: hex(31).padStart(64, "0") };
    return { kind: "prove", id: at, ...(await filed(trace, invented(trace, cold), assets)) };
  };
  // Only the seed is different below. With the right one the contract would take either answer.
  const limits: string[] = [];
  for (const cold of [true, false]) {
    const taken = await chain.ask(await about(right, cold));
    assert(taken.kind === "ok", `The contract refuses the right key: ${JSON.stringify(taken)}`);
    limits.push(taken.value.limits);
  }
  const bonusHeld = async () => {
    const w = await waybill(part, at);
    assert.deepEqual([w.state, w.closed_at, w.root], ["Delivered", 0, null]);
  };
  for (const [name, seed] of Object.entries(wrong))
    for (const [n, cold] of [true, false].entries()) {
      const lie = await about(seed, cold);
      assert.equal((await chain.ask(lie)).kind, "failed");
      const { answer, hash, status, why } = await gone.as(() =>
        refusedOnLedger(part, lie, gone.signer(), limits[n] as string),
      );
      assert.equal(status, "FAILED");
      assert.notEqual(answer.kind, "ok");
      assert.match(why, /Error\(Crypto, InvalidInput\)/);
      await bonusHeld();
      say(`refused: a ${cold ? "cold" : "warm"} record signed with ${name}  ${hash}`);
    }
  await driver.as(() => page.get().refresh());
  const proved = await driver.as(() => page.get().press("prove", 1));
  assert.equal(proved.kind, "ok", page.get().done ?? "");
  assert.equal((await waybill(part, at)).state, "Cold");
  assert.equal((await money(driver.address())) - before, 80n * XLM);
  say(
    "the removed carrier's four proofs changed nothing, and the carrier that drove earned the whole 80 XLM",
  );
}

/** A device whose passkeys give a secret answer, as most do today. */
function withPrf() {
  const device = new SyntheticAuthenticator();
  device.assert = withSecrets(device.assert);
  return device;
}
/** Everything that Stellar keeps of a transaction: its envelope with every signature and authorization, and its effects. */
async function onStellar(hash: string): Promise<Buffer> {
  for (let left = 30; ; left--) {
    const response = await fetch(TESTNET.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: { hash } }),
    });
    const { result } = (await response.json()) as { result?: { [part: string]: unknown } };
    const { envelopeXdr, resultXdr, resultMetaXdr } = result ?? {};
    if (typeof envelopeXdr === "string" && typeof resultMetaXdr === "string")
      return Buffer.concat(
        [envelopeXdr, String(resultXdr ?? ""), resultMetaXdr].map((part) => Buffer.from(part, "base64")),
      );
    assert(left, `Stellar does not show ${hash}`);
    await Bun.sleep(1000);
  }
}
/** Every transaction that names this account, from Stellar's own list. Null when there is no such account. */
async function listOf(
  address: string,
): Promise<{ hash: string; by: string; envelope: Buffer }[] | null> {
  const url = `https://horizon-testnet.stellar.org/accounts/${address}/transactions?limit=200&include_failed=true`;
  const response = await fetch(url);
  if (response.status === 404) return null;
  assert(response.ok, `The list of transactions answered ${response.status}`);
  const said = (await response.json()) as {
    _embedded: { records: { hash: string; source_account: string; envelope_xdr: string }[] };
  };
  return said._embedded.records.map(({ hash, source_account: by, envelope_xdr }) => {
    return { hash, by, envelope: Buffer.from(envelope_xdr, "base64") };
  });
}
/** The bytes that an address is on the ledger. */
const raw = (address: string) =>
  Buffer.from(
    address.startsWith("C") ? StrKey.decodeContract(address) : StrKey.decodeEd25519PublicKey(address),
  );

/**
 * Three companies that stop here with an address made for the order: two with a passkey and one with a key of its
 * browser. Four trips, and every way that a made address signs: as the giver on both ways of a handover, for a box, a
 * report, and for a refund before the pickup, after it and after a missing proof. Then every transaction of the order
 * is read back from Stellar and searched for what the three companies use elsewhere.
 *
 * The server here is asked on its older routes, as the made address itself, and this part puts the order's private id
 * and the companies' statements into its answers. What the pages of a private order send is not proved here.
 */
async function stops({ api, part, assets }: Run) {
  const { say } = part;
  const people = {
    shipper: browser(api, part, assets),
    // Its device gives no secret answers, so this one could not make an address. A carrier needs none.
    carrier: browser(api, part, assets),
    clinic: browser(api, part, assets, withPrf()),
    depot: browser(api, part, assets, withPrf()),
    hub: browser(api, part, assets),
  };
  const { shipper, carrier, clinic, depot, hub } = people;
  await Promise.all([shipper.create(), carrier.create(), clinic.create()]);
  await depot.create();
  await hub.demo("Pier 9 Cold Hub");
  // This one has paid for calls of its company before, so its fee account is there and full, and could be used.
  const feePayer = await clinic.as(async () => clinic.signer().feePayer?.());
  assert(feePayer && (await money(feePayer)) > 0n);
  const names = new Map([
    [clinic, "North Clinic"],
    [depot, "Vale Depot"],
    [hub, "Pier 9 Cold Hub"],
  ]);

  const [draftTrip] = DRAFT.trips;
  assert(draftTrip);
  const trip = (pickupBy: number, deliverBy: number, proveSecs: number) => {
    return { ...draftTrip, pickupBy, deliverBy, proveSecs };
  };
  const draft = {
    ...DRAFT,
    stops: [...DRAFT.stops.slice(0, 4), { name: "Mill Lane Practice", place: "Rotterdam" }],
    trips: [trip(300, 420, 600), trip(330, 480, 60), trip(360, 420, 600), trip(360, 420, 600)],
  };
  const slots = ["stop:0", "carrier:1", "stop:1", "carrier:2", "stop:2", "carrier:3", "stop:3"];
  slots.push("carrier:4", "stop:4");
  const { uuid, tokens, box } = await shipper.as(async () => {
    const own = shipper.api();
    await own.nameCompany("Passkey shipper");
    const made = await own.create(draft, hex());
    const invites = await own.invite(
      made.id,
      slots.map((slot) => ({ slot, label: slot })),
    );
    const { box } = keep(`p${made.id.replaceAll("-", "")}`, made, draft.orderFile);
    return { uuid: made.id, box, tokens: new Map(invites.map((i) => [i.slot, i.token])) };
  });
  const ref = `p${uuid.replaceAll("-", "")}`;
  assert(isRef(ref));
  /** What a private order's page says of the company at each stop. One that stops twice signed for each place. */
  const known = new Map<number, Company>();
  const at = (position: number, company: Company | null) => {
    const said = known.get(position);
    return said && company?.address === said.address ? said : company;
  };
  const dressed = (answer: Partial<Shipment>) =>
    answer.stops && answer.trips
      ? {
          ...answer,
          stops: answer.stops.map((s) => ({ ...s, company: at(s.position, s.company) })),
          trips: answer.trips.map((t) => ({
            ...t,
            giver: at(t.position - 1, t.giver),
            receiver: at(t.position, t.receiver),
          })),
        }
      : answer;
  /** The server's answers with the order's private id, and with each made address as its company signed for it. */
  const privately = (real: ShipApi): ShipApi =>
    new Proxy(real, {
      get: (of, name) => {
        const call = Reflect.get(of, name);
        if (typeof call !== "function") return call;
        return async (first: unknown, ...rest: unknown[]) => {
          const answer = await call(first === ref ? uuid : first, ...rest);
          if (answer === undefined) return answer;
          return dressed(JSON.parse(JSON.stringify(answer).replaceAll(uuid, ref)));
        };
      },
    });

  // Each stop accepts with one prompt for a place. The address signs in to the server as a company of its own.
  type Stop = Browser & { signedIn?: ShipApi };
  const accept = async (who: Stop, position: number, faucetPays: boolean) => {
    const slot = `stop:${position}`;
    await who.as(async () => {
      const seat = who.seat();
      const company = seat.signer.address;
      const [secret, before] = [hex(), who.prompts()];
      const taken = browserShelf.book().taken[ref] ?? [];
      const last = taken.at(-1);
      const had = last?.kept ? { address: last.address, kept: last.kept } : null;
      const name = names.get(who) ?? null;
      const made = await makeStop({ seat, ref, slot, round: 1, name, secret, had }, who.ground);
      const { address, kept, statement } = made;
      browserShelf.change((book) => {
        const entry = { company, slot, round: 1, seat: secret, address, kept, page: null };
        book.taken[ref] = [...(book.taken[ref] ?? []), entry];
      });
      assert.equal(who.prompts() - before, company.startsWith("C") ? 1 : 0, "One prompt for a place");
      if (had) assert.equal(address, had.address, "One company has one address in an order");
      known.set(position, { address, name, usual: company, statement });
      if (faucetPays) await fill(address);
      if (!who.signedIn) {
        const signer = await forPress(who.inOrder(ref).signer);
        assert.equal(signer.address, address);
        who.signedIn = who.apiFor({ ...seat, n: 8, signer });
      }
      await who.signedIn.accept(tokens.get(slot) as string);
      say(`${name} accepted stop ${position} with ${address}`);
    });
  };
  const [one, two, three]: Stop[] = [clinic, hub, depot];
  assert(one && two && three);
  await accept(one, 0, true);
  await accept(two, 1, true);
  // Nobody fills this one up, so the shipper has to open it.
  await accept(three, 2, false);
  // Two companies stand at a second stop. Theirs is the same address, and their device is asked again.
  await accept(two, 3, true);
  await accept(one, 4, true);
  await carrier.as(async () => {
    for (const position of [1, 2, 3, 4])
      await carrier.api().accept(tokens.get(`carrier:${position}`) as string);
  });
  const addressOf = (who: Stop) =>
    [...known.values()].find(({ usual }) => usual === who.address())?.address as string;

  // The lock looks at the three addresses, and the shipper's fee account opens the one that nobody paid for.
  assert.equal(await balanceOf(addressOf(three)), null);
  const opened: string[] = [];
  const chain: Chain = {
    ...part.chain,
    async createAccounts(payer, addresses, each) {
      const answer = await part.chain.createAccounts(payer, addresses, each);
      assert(answer.kind === "ok", `createAccounts: ${JSON.stringify(answer)}`);
      opened.push(answer.value.hash);
      say(`the shipper opened ${addresses.join(" ")}  ${answer.value.hash}`);
      return answer;
    },
  };
  const looks: Looks = {
    vouch,
    short: (addresses, payer) =>
      short(addresses, payer, {
        balanceOf,
        askFaucet: () => Promise.reject(Error("The faucet is off.")),
        wait: Bun.sleep,
      }),
  };
  await shipper.as(async () => {
    const own = privately(shipper.api());
    const { me, held, signed, sealed } = officeOf(shipper, part);
    const ready: Desk["ready"] = (trips, shipment) =>
      readyToLock(trips, shipment, { signer: me.signer, chain }, looks);
    const desk: Desk = { me, api: own, chain, held, signed, sealed, ready };
    const shown = await own.get(ref);
    // A plan that names another company at a stop than the one that signed is not locked, on the real ledger too.
    const liar = known.get(1);
    assert(liar);
    known.set(1, { ...liar, usual: depot.address() });
    const count = part.sent.length;
    const wrong = await lock(desk, ref, await own.get(ref));
    assert.equal(wrong.answer.kind, "unready", JSON.stringify(wrong));
    assert.equal(part.sent.length, count);
    say(`refused: ${wrong.answer.kind === "unready" ? wrong.answer.words.join(" ") : ""}`);
    known.set(1, liar);
    const done = await lock(desk, ref, shown);
    assert.deepEqual([done.answer.kind, done.locked], ["ok", [1, 2, 3, 4]], JSON.stringify(done));
  });
  assert.equal(opened.length, 1);
  assert.equal(await balanceOf(addressOf(three)), START_WITH);

  const page = async (who: Stop) => {
    const play = await who.play(ref, (seat) => privately(who.signedIn ?? client(who, seat)));
    return {
      get: () => play.get(),
      ok: async (
        what: string,
        press: (at: ReturnType<typeof play.get>) => Promise<{ kind: string }>,
      ) => {
        const before = who.prompts();
        const answer = await who.as(() => press(play.get()));
        assert.equal(answer.kind, "ok", `${what}: ${play.get().done ?? ""}`);
        say(`${what}: ${play.get().done ?? ""}`);
        return who.prompts() - before;
      },
    };
  };
  const client = (who: Stop, seat: Seat) => who.apiFor(seat);
  const drives = await page(carrier);
  const pages = new Map<Stop, Awaited<ReturnType<typeof page>>>();
  for (const who of [one, two, three]) pages.set(who, await page(who));
  const pageOf = (who: Stop) => pages.get(who) as Awaited<ReturnType<typeof page>>;
  const live = async () => (await shipper.as(() => privately(shipper.api()).get(ref))).trips;
  await carrier.as(async () => {
    for (const { position, attempt } of await live())
      assert.equal(
        drives.get().logger.keep(position, carrierSeed(box, position, attempt, carrier.address())),
        "kept",
      );
  });
  /** Both ways of a handover on two devices: the carrier's half that the stop sends, or the stop's that the carrier sends. */
  const handOver = async (from: Stop, position: number, stopSends: boolean) => {
    const [first, last] = stopSends ? [carrier, from] : [from, carrier];
    const [signs, sends] = stopSends ? [drives, pageOf(from)] : [pageOf(from), drives];
    await first.as(() => signs.get().refresh());
    await last.as(() => sends.get().refresh());
    const before = from.prompts();
    const half = await first.as(() => signs.get().half.sign(position));
    assert(half.kind === "ok", signs.get().done ?? "No half");
    await sends.ok(`pickup ${position}`, (play) => play.half.finish(position, half.value.hash));
    assert.equal(from.prompts() - before, from === two ? 0 : 1, "One prompt for a handover");
    await first.as(() => signs.get().refresh());
  };
  /** What the sign page and the report's page work with: the waybill as Stellar has it. */
  const onPage = async (who: Stop, position: number) => {
    const shipment = await privately(who.signedIn as ShipApi).get(ref);
    const trip = shipment.trips.find((t) => t.live && t.position === position);
    assert(trip);
    const { shipments, runs } = stored();
    const own: Parameters<typeof onLedger>[0]["own"] = (...asked) =>
      ownOf({ shipments, runs, made: [] }, ...asked);
    const chain = noting(part.chain, waybillId);
    const read = await onLedger({ chain, waybillId, own }, ref, shipment, trip);
    assert(read.kind === "ok", read.kind);
    return { chain, ledger: read.value, shipment, signer: who.inOrder(ref).signer };
  };
  /** onSignPage: from the page of the invited stop. Else from the trip's page. */
  const signFor = async (who: Stop, position: number, onSignPage: boolean) => {
    await longEnough(part, (await live())[position - 1]?.waybillId as string);
    const before = who.prompts();
    if (onSignPage)
      await who.as(async () => {
        const { chain, ledger, signer } = await onPage(who, position);
        const answer = await deliverBox(chain, ledger, signer);
        assert.equal(answer.kind, "ok");
      });
    else {
      await who.as(() => pageOf(who).get().refresh());
      await pageOf(who).ok(`delivery ${position}`, (play) => play.press("deliver", position));
    }
    assert.equal(who.prompts() - before, who === two ? 0 : 1, "One prompt for a delivery");
  };
  const earned = await money(carrier.address());
  await handOver(one, 1, true);
  await signFor(two, 1, false);
  await handOver(two, 2, false);
  await signFor(three, 2, true);
  await handOver(three, 3, true);
  await carrier.as(() => drives.get().refresh());
  await drives.ok("proof 1", (play) => play.press("prove", 1));

  // Each receiver reports what it counted, signed by its made address alone.
  const reports: string[] = [];
  for (const [who, position] of [
    [two, 1],
    [three, 2],
  ] as const) {
    const before = who.prompts();
    const saved = await who.as(async () => {
      const { ledger, shipment, signer } = await onPage(who, position);
      const expected = shipment.goods.reduce((sum, { quantity }) => sum + quantity, 0);
      return fileReport({
        api: privately(who.signedIn as ShipApi),
        ...{ shipmentId: ref, signer, ledger, expected },
        entry: { how: "intact", counted: expected, note: "" },
        time: Math.floor(Date.now() / 1000),
      });
    });
    assert.equal(who.prompts() - before, who === two ? 0 : 1, "One prompt for a report");
    const stop = addressOf(who);
    assert.equal(saved.signer.address, stop);
    assert.equal(await reportSigner(saved.text, saved.signature), "key");
    assert(!saved.text.includes(who.address()), "The report does not name the usual address");
    reports.push(saved.text, saved.signature);
    say(`${names.get(who)} reported trip ${position} as ${stop}`);
  }

  // The three late refunds, each by a made address. The money goes to the shipper, whoever asks.
  const now = await live();
  const id = (position: number) => now[position - 1]?.waybillId as string;
  const late = async (position: number, who: Stop, due: bigint, state: Waybill["state"]) => {
    const w = await waybill(part, id(position));
    assert.equal(w.state, state);
    const { pickup_by, deliver_by, prove_secs } = w.terms;
    const until = { Open: pickup_by, Moving: deliver_by }[state as "Open" | "Moving"];
    await ledgerAt(part, Number(until ?? w.delivered_at + prove_secs));
    const before = await money(shipper.address());
    await who.as(() => pageOf(who).get().refresh());
    if (who === two) {
      // From the order's page.
      const { shipment } = pageOf(who).get();
      const trip = shipment.trips.find((t) => t.live && t.position === position);
      assert(trip);
      const office = { me: who.seat(), chain, held: () => undefined, signed: storeNotes };
      const back = await who.as(async () => giveBack(office, ref, shipment, trip));
      assert(back?.back, back?.words ?? "Nothing came back");
      say(`refund ${position}: ${back.words}`);
    } else {
      const prompts = await pageOf(who).ok(`refund ${position}`, (play) =>
        play.press("refund", position),
      );
      assert.equal(prompts, 1, "One prompt for a refund");
    }
    assert.equal((await money(shipper.address())) - before, due * XLM);
    assert.equal((await waybill(part, id(position))).state, "Refunded");
  };
  await late(2, three, 20n, "Delivered");
  await late(3, two, 70n, "Moving");
  await late(4, one, 80n, "Open");
  assert.equal((await waybill(part, id(1))).state, "Cold");
  // Trip 1 whole, trip 2 without its bonus, and the pickup of trip 3.
  assert.equal((await money(carrier.address())) - earned, (80n + 60n + 10n) * XLM);

  // Now everything that Stellar has of this order, searched for the three companies.
  const usual: [string, Buffer][] = [];
  for (const who of [one, two, three]) {
    const name = names.get(who);
    usual.push([`${name}'s usual address`, raw(who.address())]);
    await who.as(async () => {
      const { feeKey, companies } = stored();
      if (feeKey) usual.push([`${name}'s fee account`, raw(keySigner(feeKey).address)]);
      const passkey = passkeyFor(who.address());
      assert(passkey || companies.length, "This company signs with something");
      if (!passkey) return;
      usual.push([`${name}'s passkey`, Buffer.from(passkey.publicKey, "base64url").subarray(1)]);
      usual.push([`${name}'s passkey id`, Buffer.from(passkey.credentialId, "base64url")]);
    });
  }
  const hashes = new Set([...part.sent, ...opened]);
  const listed = new Map<string, string>();
  for (const { address } of known.values()) {
    const list = await listOf(address);
    assert(list?.length, "A made address is on Stellar");
    // The account was opened by the faucet or by the shipper, and by nobody the company is known to.
    for (const { hash, by } of list) listed.set(hash, by);
  }
  for (const hash of listed.keys()) hashes.add(hash);
  const all = new Map<string, Buffer>();
  for (const hash of hashes) all.set(hash, await onStellar(hash));
  for (const [hash, bytes] of all)
    for (const [what, wanted] of usual) assert(!bytes.includes(wanted), `${what} stands in ${hash}`);
  for (const said of reports)
    for (const [what, wanted] of usual)
      for (const form of ["hex", "base64", "base64url"] as const)
        assert(!said.includes(wanted.toString(form)), `${what} stands in a report`);

  // The search finds what is there: the shipper's own address and fee account, the carrier's, and each made address.
  const holds = (address: string) =>
    [...all.values()].filter((bytes) => bytes.includes(raw(address))).length;
  const seen = [shipper.address(), await shipper.feeAccount(), carrier.address()].map(holds);
  assert(seen.every(Boolean), "The search finds nothing at all");
  for (const { address } of known.values()) assert(holds(address) >= 3, `${address} did more than that`);
  // And who paid each call that a stop sent: its made address.
  const payers = new Set([...listed.values()]);
  for (const who of [one, two, three]) {
    assert(payers.has(addressOf(who)), "The made address pays for its own calls");
    assert(!payers.has(who.address()));
    // The company did nothing on Stellar with its other accounts either.
    const fees = await who.as(async () => stored().feeKey);
    const list = fees ? await listOf(keySigner(fees).address) : null;
    assert.equal(!!list?.length, who === one, "Only the fee account from before is on Stellar");
    for (const { hash, envelope } of list ?? [])
      for (const { address } of known.values())
        assert(!envelope.includes(raw(address)), `A fee account met a made address in ${hash}`);
    say(
      `${names.get(who)}: ${fees ? "has a fee account, which met no made address" : "never needed a fee account"}`,
    );
  }
  say(
    `${all.size} transactions read back from Stellar. None holds a usual address, a fee account or a passkey of the ` +
      `three stops. The shipper stands in ${seen[0]}, its fee account in ${seen[1]} and the carrier in ${seen[2]}`,
  );
}

const older =
  (play: (run: Run) => Promise<void>) =>
  (run: Run): Promise<void> =>
    play({ ...run, older: true });
const parts = {
  roles,
  mixed,
  back,
  again,
  swap,
  stops,
  "older-roles": older(roles),
  "older-again": older(again),
  "older-swap": older(swap),
};
const [flag, ...asked] = process.argv.slice(2);
const names = (asked.length ? asked : Object.keys(parts)) as (keyof typeof parts)[];
if (flag !== "--testnet" || names.some((name) => !(name in parts))) {
  console.error(usage);
  process.exit(2);
}
const assets = await loadProver();
const ends = await Promise.allSettled(
  names.map(async (name) => {
    const run = part(name.padEnd(11));
    const pay = await throwawaySponsor();
    const { api, close } = await steed(ORIGIN, 0, async (request) => {
      const made = await pay(request);
      run.say(`account made  ${made.hash}`);
      return made;
    });
    try {
      await parts[name]({ api, part: run, assets });
      run.say("done");
    } finally {
      await close();
    }
  }),
);
for (const [n, end] of ends.entries())
  if (end.status === "rejected") {
    process.exitCode = 1;
    console.error(`${names[n]} FAILED`, end.reason);
  }
process.exit();
