// Makes the companies of the sample and gets their shipment ready to lock. Every step reads what is already there,
// so a closed tab, a second press or a second tab goes on from where it stopped.
import { TESTNET } from "@steed/accounts/protocol";
import { orderHash, shipmentId } from "@steed/sdk/shipment";
import type { Shipment } from "@steed/sdk/shipment-wire";
import type { Chain, Signer } from "@steed/sdk/waybill-types";
import { sealedOf } from "./agreed";
import { faultWords, shipApi, signIn } from "./client";
import { START_WITH } from "./private/fund";
import { ON } from "./private/on";
import { signsAs } from "./private/stop";
import { RELEASE } from "./release";
import { DRAFT, SEATS, STOPS, TRIPS } from "./sample";
import { canStore, change, isSolo, SOLO, StoreFault, stored } from "./store";
import { askFaucet } from "./testnet";
import { type Seat, type ShipApi, ShipFault } from "./types";
import { browserSeats } from "./wallet";

export { SOLO } from "./store";

export type SetupRow = {
  seat: Seat["n"];
  step: "key" | "account" | "signed in" | "invited" | "accepted";
};
/** Why set-up stopped. All of these come before any money is locked. */
export class SetupFault extends Error {
  constructor(readonly why: "storage" | "faucet" | "accounts" | "stellar") {
    super(why);
  }
}
/** What set-up works with. The page uses Stellar Testnet and the Steed server. A test brings its own. */
export type Ground = {
  chain: Pick<Chain, "createAccounts">;
  sign(secret: string): Signer;
  api(seat: Seat): ShipApi;
  signIn(seat: Seat): Promise<void>;
  /** Asks the faucet for one address. Throws when it does not answer. */
  faucet(address: string): Promise<void>;
  /** The addresses that have an account on the ledger. Throws when Stellar does not answer. */
  exist(addresses: string[]): Promise<Set<string>>;
  wait(ms: number): Promise<void>;
};

/** What each company but the shipper starts with, for its own network fees. */
const EACH = 50n * 10_000_000n;
const EIGHT: Seat["n"][] = [1, 2, 3, 4, 5, 6, 7, 8];
const FOUR: Seat["n"][] = [1, 5, 2, 6];

const secret = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
const seatNo = (key: string) => (SEATS.find((s) => s.key === key) as (typeof SEATS)[number]).n;

async function accounts(ground: Ground, seats: Seat[], done: (seat: Seat["n"]) => void) {
  const payer = seats[0] as Seat;
  const told = new Set<string>();
  /** Who is still missing. Tells of each company once, as soon as the ledger has it. */
  const missing = async () => {
    const there = await ground.exist(seats.map((s) => s.signer.address)).catch(() => {
      throw new SetupFault("stellar");
    });
    for (const { n, signer } of seats)
      if (there.has(signer.address) && !told.has(signer.address)) {
        told.add(signer.address);
        done(n);
      }
    return seats.map((s) => s.signer.address).filter((a) => !there.has(a));
  };
  let left = await missing();
  if (left.includes(payer.signer.address)) {
    const answered = await ground.faucet(payer.signer.address).then(
      () => true,
      () => false,
    );
    // A second tab may have asked too, and the faucet pays an address once. The ledger decides.
    for (let n = 0; n < (answered ? 40 : 4); n++) {
      left = await missing();
      if (!left.includes(payer.signer.address)) break;
      await ground.wait(500);
    }
    if (left.includes(payer.signer.address)) throw new SetupFault(answered ? "stellar" : "faucet");
  }
  return async () => {
    if (!left.length) return;
    const sent = await ground.chain.createAccounts(payer.signer, left, EACH);
    // Only the ledger says whether they are there. Nothing is sent a second time from here.
    for (let n = 0; n < (sent.kind === "failed" ? 4 : 60); n++) {
      left = await missing();
      if (!left.length) return;
      await ground.wait(500);
    }
    throw new SetupFault(sent.kind === "failed" ? "accounts" : "stellar");
  };
}

/**
 * Opens the addresses that the companies made for this order, all in one transaction. Never throws: a lock looks at
 * their money again before it signs.
 */
async function openMade(ground: Ground, seats: Seat[], id: string) {
  const made = seats
    .map(({ signer }) => signer.address)
    .flatMap((usual) => {
      const address = signsAs(usual, id);
      return address === usual ? [] : [address];
    });
  const missing = async () => {
    const there = made.length ? await ground.exist(made) : new Set<string>();
    return made.filter((address) => !there.has(address));
  };
  try {
    let left = await missing();
    if (!left.length) return;
    const sent = await ground.chain.createAccounts((seats[0] as Seat).signer, left, START_WITH);
    for (let n = 0; n < (sent.kind === "failed" ? 4 : 60) && left.length; n++) {
      if (n) await ground.wait(500);
      left = await missing();
    }
  } catch {
    // Stellar did not answer.
  }
}

/** The shipment to go on with: the newest one this browser holds, if no trip of it has a waybill yet, or a new one. */
async function draft(api: ShipApi, shipper: string): Promise<Shipment> {
  const held = Object.keys(stored().shipments).filter((id) => !isSolo(id));
  const last = held.at(-1);
  if (last)
    try {
      const shipment = await api.get(last);
      if (!shipment.trips.some((t) => t.waybillId)) return shipment;
    } catch (error) {
      if (!(error instanceof ShipFault && error.code === "NOT_FOUND")) throw error;
    }
  // The same key gives the same shipment, also when the tab closed before the answer came.
  const made = await api.create(DRAFT, `order-204:${shipper}:${held.length}`);
  change((s) => {
    s.shipments[made.id] ??= { key: secret(), box: secret(), order: DRAFT.orderFile };
  });
  return made;
}

async function company(ground: Ground, seats: Seat[], tell: (row: SetupRow) => void): Promise<string> {
  const [shipper, ...others] = seats as [Seat, ...Seat[]];
  const enter = async (seat: Seat) => {
    await ground.signIn(seat);
    const api = ground.api(seat);
    if ((await api.company()).name !== seat.name) await api.nameCompany(seat.name);
    tell({ seat: seat.n, step: "signed in" });
  };
  await enter(shipper);
  const api = ground.api(shipper);
  let shipment = await draft(api, shipper.signer.address);
  for (const seat of others) await enter(seat);

  const places = [
    ...STOPS.map((s) => ({ slot: `stop:${s.position}`, seat: seatNo(s.company) })),
    ...TRIPS.map((t) => ({ slot: `carrier:${t.position}`, seat: seatNo(t.carrier) })),
  ];
  const holder = (slot: string) => {
    const [kind, n] = slot.split(":");
    return kind === "stop"
      ? shipment.stops.find((s) => s.position === Number(n))?.company
      : shipment.trips.find((t) => t.live && t.position === Number(n))?.carrier;
  };
  // A second tab's invitations end these ones, so an empty place is invited again.
  for (let again = 3; ; again--) {
    const empty = places.filter((p) => !holder(p.slot));
    for (const p of places) if (holder(p.slot)) tell({ seat: p.seat, step: "accepted" });
    if (!empty.length) break;
    if (!again) throw new ShipFault(409, "STALE_REVISION", "This plan changed somewhere else.", true);
    try {
      const invites = await api.invite(
        shipment.id,
        empty.map((p) => ({ slot: p.slot, label: (SEATS[p.seat - 1] as (typeof SEATS)[number]).name })),
      );
      for (const p of empty) tell({ seat: p.seat, step: "invited" });
      await Promise.all(
        empty.map(async (p) => {
          const token = invites.find((i) => i.slot === p.slot)?.token;
          const seat = seats.find((s) => s.n === p.seat);
          if (!token || !seat) return;
          const made = ON.stops && p.slot.startsWith("stop:");
          await ground.api(seat).accept(token, made ? "made" : "usual");
          tell({ seat: p.seat, step: "accepted" });
        }),
      );
    } catch (error) {
      const raced = error instanceof ShipFault && ["NOT_FOUND", "ALREADY_APPLIED"].includes(error.code);
      if (!raced) throw error;
    }
    shipment = await api.get(shipment.id);
  }
  const kept = stored().shipments[shipment.id];
  if (!kept) throw new StoreFault();
  const stale = () => new ShipFault(409, "STALE_REVISION", "This plan changed somewhere else.", true);
  // The order that is sealed is the one this browser kept. The server must show that very text.
  if (shipment.orderFile !== kept.order) throw stale();
  // Every stop and every carrier is this browser's own company, whatever the server names, or an address that one of
  // them made here for this order. The id covers only the two ends, and the trip screen shows names alone.
  const own = (slot: string) => {
    const place = places.find((p) => p.slot === slot);
    const usual = seats.find((s) => s.n === place?.seat)?.signer.address;
    return usual && signsAs(usual, shipment.id);
  };
  for (const { slot } of places) if (!own(slot) || holder(slot)?.address !== own(slot)) throw stale();
  const address = (at: number) => own(`stop:${at}`) as string;
  const id = shipmentId({
    key: kept.key,
    sponsor: shipper.signer.address,
    origin: address(0),
    destination: address(STOPS.length - 1),
    orderHash: orderHash(new TextEncoder().encode(kept.order)),
  });
  // A server that calls the shipment sealed must name this very id.
  if (shipment.shipmentId && shipment.shipmentId !== id) throw stale();
  // Every lock's nonce comes from this id. It is kept with the sample's number of stops, and read back, before the
  // server is asked to seal, so a lost answer or a later one cannot put another in its place.
  const sealed = sealedOf({
    shipment: (at) => stored().shipments[at],
    saveShipment: (at, held) =>
      void change((s) => {
        s.shipments[at] = held;
      }),
  });
  if ((sealed.of(shipment.id) ?? id) !== id) throw stale();
  if ((sealed.stops(shipment.id) ?? STOPS.length) !== STOPS.length) throw stale();
  sealed.keep(shipment.id, id, STOPS.length);
  if (sealed.of(shipment.id) !== id || sealed.stops(shipment.id) !== STOPS.length)
    throw new StoreFault();
  if (!shipment.shipmentId) await api.seal(shipment.id, kept.key, id);
  return shipment.id;
}

/**
 * Sets the companies up and says each step as it lands. Returns the shipment's id, sealed and with nothing locked.
 * solo makes the four companies of one trip, and asks the Steed server nothing.
 */
export async function* setUp(
  solo: boolean = RELEASE === "trip",
  from: () => Promise<Ground> = ground,
): AsyncGenerator<SetupRow, string> {
  // Money must never be locked with keys this browser can lose. Nothing is asked of anyone before this holds.
  if (!canStore()) throw new SetupFault("storage");
  const wanted = solo ? FOUR : EIGHT;
  try {
    change((s) => {
      for (const seat of wanted)
        if (!s.companies.some((c) => c.seat === seat)) s.companies.push({ seat, secret: secret() });
    });
  } catch {
    throw new SetupFault("storage");
  }
  for (const seat of wanted) yield { seat, step: "key" };

  const ground = await from();
  const mine = browserSeats(ground.sign);
  const seats = wanted.map((n) => mine.find((s) => s.n === n) as Seat);
  const rows: SetupRow[] = [];
  let ring = () => {};
  const seen = new Set<string>();
  const tell = (row: SetupRow) => {
    const once = `${row.seat} ${row.step}`;
    if (seen.has(once)) return;
    seen.add(once);
    rows.push(row);
    ring();
  };
  const work = (async () => {
    const accounted = accounts(ground, seats, (seat) => tell({ seat, step: "account" })).then((create) =>
      create(),
    );
    if (solo) {
      await accounted;
      change((s) => {
        // An older trip's key and box still prove it and return its money.
        const old = s.shipments[SOLO];
        if (old) s.shipments[`${SOLO}:${Object.keys(s.shipments).length}`] = old;
        s.shipments[SOLO] = { key: secret(), box: secret(), order: "" };
      });
      return SOLO;
    }
    // The sign-ins do not need the accounts, so they use the wait for the faucet and for the ledger. Both end before a
    // fault is shown.
    const [made, ready] = await Promise.allSettled([accounted, company(ground, seats, tell)]);
    if (made.status === "rejected") throw made.reason;
    if (ready.status === "rejected") throw ready.reason;
    await openMade(ground, seats, ready.value);
    return ready.value;
  })();
  let ended = false;
  const end = work.then(
    () => {
      ended = true;
    },
    () => {
      ended = true;
    },
  );
  while (!ended || rows.length) {
    const row = rows.shift();
    if (row) yield row;
    else
      await Promise.race([
        end,
        new Promise<void>((done) => {
          ring = done;
        }),
      ]);
  }
  return work;
}

const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
let shared: Promise<Ground> | undefined;
/** Testnet and the Steed server, or their stand-ins in a fake build. */
function ground(): Promise<Ground> {
  shared ??= prepare();
  shared.catch(() => {
    shared = undefined;
  });
  return shared;
}
async function prepare(): Promise<Ground> {
  if (process.env.NEXT_PUBLIC_STEED_SHIP_FAKE === "1") {
    const { fakeSigner, pageWorld } = await import("./fake");
    const { chain } = await pageWorld();
    return {
      chain,
      sign: fakeSigner,
      api: shipApi,
      signIn,
      faucet: async (address) => chain.fund(address, 10_000n * 10_000_000n),
      exist: async (addresses) => new Set(addresses.filter((a) => chain.balance(a) > 0n)),
      wait,
    };
  }
  const [{ keySigner, waybillChain }, { Keypair, rpc, xdr }] = await Promise.all([
    import("@steed/sdk/waybill"),
    import("@stellar/stellar-sdk"),
  ]);
  const server = new rpc.Server(TESTNET.rpcUrl);
  return {
    chain: waybillChain(TESTNET.rpcUrl),
    sign: keySigner,
    api: shipApi,
    signIn,
    faucet: askFaucet,
    async exist(addresses) {
      const keyOf = (address: string) =>
        xdr.LedgerKey.account(
          new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrAccountId() }),
        );
      const { entries } = await server.getLedgerEntries(...addresses.map(keyOf));
      const found = new Set(entries.map((entry) => entry.key.toXdr("base64")));
      return new Set(addresses.filter((a) => found.has(keyOf(a).toXdr("base64"))));
    },
    wait,
  };
}

/** The companies this browser made, ready to sign. Asks nothing of anyone. */
export const mySeats = async (): Promise<Seat[]> => browserSeats((await ground()).sign);
/** Whether an address has an account on the ledger. An account must exist before it can be paid. */
export const onTestnet = async (address: string): Promise<boolean> =>
  (await (await ground()).exist([address])).has(address);

const reload = "Try again";
const setupSaid: Record<SetupFault["why"], readonly [string, string, string]> = {
  storage: [
    "This browser cannot keep keys.",
    "Nothing was made and no money has moved. Use a normal window, or free some space.",
    reload,
  ],
  faucet: ["The Testnet faucet is not answering.", "No money has moved.", "Try the faucet again"],
  accounts: [
    "Stellar did not make the accounts.",
    "This set-up locked no money. This browser kept the companies it made.",
    reload,
  ],
  stellar: [
    "Stellar did not answer. That is not a refusal.",
    "This set-up locked no money. This browser kept the companies it made.",
    reload,
  ],
};
/** The headline, the line under it and the button for a set-up that stopped. */
export function setupWords(error: unknown): readonly [string, string, string] {
  if (error instanceof SetupFault) return setupSaid[error.why];
  // This one can come after the faucet paid, so it does not say that nothing happened.
  if (error instanceof StoreFault)
    return [
      "This browser stopped keeping what it is given.",
      "This set-up locked no money. Free some space, then try again.",
      reload,
    ];
  const [title, more] = faultWords(error);
  return [
    title,
    more || "This set-up locked no money. This browser kept the companies it made.",
    reload,
  ];
}
