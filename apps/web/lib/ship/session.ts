// Who this browser can act as on the carrier's and the stop's screens, and how each company reaches the Steed server
// and the ledger. The screens load this file when they open, so none of it is in their first download.
import { type Session as Guest, TESTNET } from "@steed/accounts/protocol";
import { rawDigest } from "@steed/schema";
import { loggerSeed, tripNonce } from "@steed/sdk/shipment";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { Chain, WaybillTerms } from "@steed/sdk/waybill-types";
import { Keypair } from "@stellar/stellar-sdk";
import { actingNow, keepActing, keepWallet, seatedNow } from "./acting";
import { type agreed, sameGoods } from "./agreed";
import { close, faultWords, publicApi, shipApi, signIn, signOut } from "./client";
import { JoinFault } from "./join";
import { ORDER_FILE, SEATS } from "./sample";
import { noting } from "./sent";
import { mySeats, onTestnet } from "./setup";
import { change, passkeyFor, StoreFault, stored } from "./store";
import { askFaucet } from "./testnet";
import { type Seat, type ShipApi, ShipFault, type Stored } from "./types";
import {
  browserAddresses,
  connectWallet,
  seatOf,
  shortAddress,
  walletSeat,
  walletWords,
} from "./wallet";

export type Kind = "carrier" | "stop";
/** What only this browser can know of a trip's waybill. */
type Own = Pick<NonNullable<Parameters<typeof agreed>[4]>, "nonce" | "logger">;

/** What the carrier's and the stop's screens need from the browser. */
export type Session = {
  /** The companies this browser can act as. */
  seats: Seat[];
  /** The company in the seat. Null when nobody is signed in. */
  me: Seat | null;
  /**
   * Why the Steed server could not say whether a wallet is signed in. With nobody in the seat it can also be that the
   * wallet that acted last is signed in no longer.
   */
  fault?: unknown;
  api(seat: Seat): ShipApi;
  /** What an invitation says. It needs no company. */
  preview: ShipApi["preview"];
  chain: Pick<Chain, "time" | "read" | "send">;
  /** The contract's own hash of the terms. */
  waybillId(terms: WaybillTerms): string;
  /** id is the shipment that the page asked for, never the one that an answer names. */
  own(
    id: string,
    shipment: Pick<Shipment, "shipmentId" | "goods" | "shipper">,
    trip: Pick<Trip, "position" | "attempt">,
  ): Own;
  /**
   * A company to accept an invitation with, signed in. own: the one that holds seat 9 now, with nothing asked of the
   * person. Throws JoinFault or StoreFault.
   */
  join(how: "own" | "wallet" | "key"): Promise<Seat>;
  /** Ends a seat's session on the server. Throws when the server did not say that it ended. */
  signOut(n: Seat["n"]): Promise<void>;
  /** From here on nobody joins, signs in or asks for anything, until the page is loaded anew. */
  close(): void;
};
/** What a session works with. The page uses Stellar Testnet and the Steed server. A test brings its own. */
export type Ground = Pick<Session, "api" | "preview" | "chain" | "waybillId" | "signOut" | "close"> & {
  /** The companies this browser made. */
  made(): Promise<Seat[]>;
  signIn(seat: Seat): Promise<void>;
  /** The address signed in to seat 9, if any, of a company that this browser can sign as. Throws when the server does not answer. */
  ninth(): Promise<string | null>;
  /** Asks the wallet for its address. */
  connect(): Promise<string>;
  /** Whether an address has an account on the ledger. Throws when Stellar does not answer. */
  onTestnet(address: string): Promise<boolean>;
  /** Asks the faucet for one address. Throws when it does not pay. */
  faucet(address: string): Promise<void>;
  wait(ms: number): Promise<void>;
};

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const SPARE = 9;
const marlow = SEATS[SPARE - 1]?.name;

/** The nonce and the logger key that a trip's waybill must have, where this browser holds what makes them. */
export function ownOf(
  {
    shipments,
    loggers,
    made,
  }: {
    shipments: Stored["shipments"];
    loggers: { [place: string]: string };
    /** The addresses of the companies this browser made. */
    made: string[];
  },
  ...[id, shipment, { position, attempt }]: Parameters<Session["own"]>
): Own {
  const held = shipments[id];
  // An invitation's seed says nothing of its attempt, so it is only good for the first one.
  const seed = held
    ? loggerSeed(held.box, position, attempt)
    : attempt === 0
      ? loggers[`${id}/${position}`]
      : undefined;
  // The shipper's own browser holds its key. Without it nothing tells this shipment from another of the same shipper.
  if (!held && made.includes(shipment.shipper.address)) return { nonce: "" };
  return {
    // No waybill has an empty nonce. So a server that forgets or changes the order agrees with nothing.
    ...(held && {
      nonce:
        shipment.shipmentId && sameGoods(held.order, shipment.goods)
          ? tripNonce(held.key, shipment.shipmentId, position, attempt)
          : "",
    }),
    ...(seed && {
      logger: hex(Keypair.fromRawEd25519Seed(rawDigest(seed) as Buffer).rawPublicKey()),
    }),
  };
}
/** Seat 9 is one session on the server, so one company holds it: a wallet that is signed in, else the one made here. */
export async function seatsOf(
  ground: Pick<Ground, "made" | "api" | "ninth">,
): Promise<{ seats: Seat[]; fault?: unknown }> {
  const made = await ground.made();
  const spare = made.find((s) => s.n === SPARE);
  const eight = made.filter((s) => s !== spare);
  const nameOf = (seat: Seat) =>
    ground
      .api(seat)
      .company()
      .then((c) => c.name);
  let fault: unknown;
  try {
    const address = await ground.ninth();
    if (address && address !== spare?.signer.address) {
      const passkey = passkeyFor(address);
      const name = await nameOf(walletSeat(address, null, passkey)).catch(() => null);
      keepWallet({ address, name: name || null });
      return { seats: [...eight, walletSeat(address, name, passkey)] };
    }
    // The server answered, and no wallet holds the seat any more.
    keepWallet(null);
  } catch (error) {
    fault = error;
  }
  if (!spare) return { seats: eight, fault };
  const name = await nameOf(spare).catch(() => null);
  if (name === marlow) return { seats: made, fault };
  const short = name ?? shortAddress(spare.signer.address);
  return {
    seats: [...eight, { ...spare, name: short, short, what: "Company in this browser" }],
    fault,
  };
}

/** kind is the list the page shows. It no longer chooses the company: the acting one is the same on every screen. */
export async function openSession(ground: Ground, _kind: Kind, asked: number): Promise<Session> {
  const { seats, fault } = await seatsOf(ground);
  let closed = false;
  async function wallet(): Promise<Seat> {
    let connecting = true;
    try {
      const address = await ground.connect();
      connecting = false;
      // With no answer the accept goes on: the shipper cannot lock money for an account that is not there.
      if (!(await ground.onTestnet(address).catch(() => true)))
        throw new JoinFault([
          "This address is not on Testnet yet.",
          "An account must exist before it can be paid. Nothing was accepted.",
        ]);
      const seat = walletSeat(address, null);
      await ground.signIn(seat);
      keepActing(SPARE, { address, name: null });
      return seat;
    } catch (error) {
      if (error instanceof JoinFault) throw error;
      const said = walletWords(error, connecting) ?? (error instanceof ShipFault && faultWords(error));
      throw new JoinFault(
        said ? [said[0], said[1]] : ["No company was connected.", "Nothing was accepted. Try again."],
      );
    }
  }
  async function own(): Promise<Seat> {
    const { seats, fault } = await seatsOf(ground);
    const seat = seats.find((s) => s.n === SPARE);
    if (seat) return seat;
    if (fault === undefined)
      throw new JoinFault(["Nobody is signed in.", "Nothing was accepted. Sign in, then accept."]);
    const [head, line] = faultWords(fault);
    throw new JoinFault([head, line || "Nothing was accepted. Try again."]);
  }
  async function key(): Promise<Seat> {
    // The key is kept before anything is asked of anyone, so a closed tab loses nothing.
    change((store) => {
      if (!store.companies.some((c) => c.seat === SPARE))
        store.companies.push({
          seat: SPARE,
          secret: hex(crypto.getRandomValues(new Uint8Array(32))),
        });
    });
    const seat = (await ground.made()).find((s) => s.n === SPARE);
    if (!seat) throw new StoreFault();
    const { address } = seat.signer;
    const silent = () => {
      throw new JoinFault([
        "Stellar did not answer. That is not a refusal.",
        "Nothing was accepted. Try again.",
      ]);
    };
    if (!(await ground.onTestnet(address).catch(silent))) {
      await ground.faucet(address).catch(() => {
        throw new JoinFault([
          "The Testnet faucet is not answering.",
          "Nothing was accepted. Try again, or connect a wallet.",
        ]);
      });
      for (let n = 0; !(await ground.onTestnet(address).catch(() => false)); n++) {
        if (n === 40) silent();
        await ground.wait(500);
      }
    }
    await ground.signIn(seat).catch((error: unknown) => {
      const [head, line] = faultWords(error);
      throw new JoinFault([head, line || "Nothing was accepted. Try again."]);
    });
    keepActing(SPARE, null);
    return seat;
  }
  return {
    seats,
    ...seatedNow(seats, asked, fault),
    api: ground.api,
    preview: ground.preview,
    chain: ground.chain,
    waybillId: ground.waybillId,
    own: (...asked) => ownOf({ ...stored(), made: [...browserAddresses().values()] }, ...asked),
    async join(how) {
      if (closed) throw new JoinFault(["Your companies are being forgotten.", "Nothing was accepted."]);
      return { own, wallet, key }[how]();
    },
    signOut: ground.signOut,
    close() {
      closed = true;
      ground.close();
    },
  };
}

/** The companies this browser can act as now, on Testnet: the ones it made, and a wallet that is signed in. */
export const seatsHere = () => seatsOf({ made: mySeats, api: shipApi, ninth });

/**
 * The company a session of seat 9 is for, if this browser can sign as it. A company with a passkey counts only where
 * the browser knows which passkey: nobody is shown as signed in who cannot sign.
 */
export const ninthOf = (principal: string | null | undefined): string | null =>
  principal && (/^G[A-Z2-7]{55}$/.test(principal) || passkeyFor(principal)) ? principal : null;
/** Who holds seat 9's session. The client can only ask that for an address it already knows. */
async function ninth(): Promise<string | null> {
  let guest: Guest | null;
  try {
    const response = await fetch("/api/v1/session", {
      headers: { Accept: "application/json", "Steed-Seat": String(SPARE) },
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw Error(String(response.status));
    guest = await response.json();
  } catch {
    throw new ShipFault(0, "NO_ANSWER", "Steed is not answering.", true);
  }
  return ninthOf(guest?.principalId);
}

/** Stellar Testnet, the Steed server and the companies of this browser. */
export async function browserSession(kind: Kind, asked: number): Promise<Session> {
  const { waybillChain, waybillId } = await import("@steed/sdk/waybill");
  return openSession(
    {
      made: mySeats,
      api: shipApi,
      signIn,
      signOut,
      close,
      preview: publicApi.preview,
      chain: noting(waybillChain(TESTNET.rpcUrl), waybillId),
      waybillId,
      ninth,
      connect: connectWallet,
      onTestnet,
      faucet: askFaucet,
      wait: (ms) => new Promise((done) => setTimeout(done, ms)),
    },
    kind,
    asked,
  );
}

/** The fake build's session. Its companies are the fake world's, and a new key is a company nobody has met. */
export async function fakeSession(
  { fakePlay, fakeSigner, pageWorld }: typeof import("./fake"),
  _kind: Kind,
  asked: number,
): Promise<Session> {
  const world = await pageWorld();
  // The browser run and the screenshots move the fake ledger on from here.
  Object.assign(window, { steedShip: { ...world, play: () => fakePlay(world, world.id) } });
  return {
    seats: world.seats,
    me: actingNow(world.seats, asked),
    api: (seat) => world.api.as(seat.signer.address),
    preview: (token) => world.api.as("").preview(token),
    chain: noting(world.chain, world.chain.waybillId),
    waybillId: world.chain.waybillId,
    own: (...asked) => {
      const { shipments, loggers } = stored();
      const sample = { key: world.key, box: world.box, order: ORDER_FILE };
      const made = [...browserAddresses().values()];
      return ownOf({ shipments: { ...shipments, [world.id]: sample }, loggers, made }, ...asked);
    },
    signOut,
    close,
    join: async (how) =>
      // The fake sign-in gives the spare company, so that is the one signed in.
      (how === "own" && world.seats.find((s) => s.n === SPARE)) ||
      seatOf(SPARE, fakeSigner(hex(crypto.getRandomValues(new Uint8Array(32))))),
  };
}
