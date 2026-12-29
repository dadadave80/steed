// Who this browser can act as on the carrier's and the stop's screens, and how each company reaches the Steed server
// and the ledger. The screens load this file when they open, so none of it is in their first download.
import { type Session as Guest, TESTNET } from "@steed/accounts/protocol";
import { rawDigest } from "@steed/schema";
import { loggerSeed, tripNonce } from "@steed/sdk/shipment";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { Chain, WaybillTerms } from "@steed/sdk/waybill-types";
import { Keypair } from "@stellar/stellar-sdk";
import type { agreed } from "./agreed";
import { close, faultWords, publicApi, shipApi, signIn, signOut } from "./client";
import { JoinFault } from "./join";
import { ORDER_FILE, SEATS } from "./sample";
import { mySeats, onTestnet } from "./setup";
import { change, StoreFault, stored } from "./store";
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
  /** Why the Steed server could not say whether a wallet is signed in. */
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
  /** A company to accept an invitation with, signed in. Throws JoinFault or StoreFault. */
  join(how: "wallet" | "key"): Promise<Seat>;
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
  /** The address signed in to seat 9, if any. Throws when the server does not answer. */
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
function sameGoods(order: string, goods: Shipment["goods"]) {
  const lines = (all: Shipment["goods"]) =>
    JSON.stringify(all.map(({ name, quantity, unit }) => [name, quantity, unit]));
  try {
    return lines(JSON.parse(order).goods) === lines(goods);
  } catch {
    return false;
  }
}

/** The company the address bar asks for, else a company of its own, else the sample's first one of this kind. */
export function seated(seats: Seat[], kind: Kind, asked: number): Seat | null {
  return (
    seats.find((s) => s.n === asked) ??
    seats.find((s) => s.n === SPARE && s.name !== marlow) ??
    seats.find((s) => s.n === (kind === "carrier" ? 2 : 6)) ??
    seats[0] ??
    null
  );
}

/** Seat 9 is one session on the server, so one company holds it: a wallet that is signed in, else the one made here. */
async function seatsOf(ground: Ground): Promise<{ seats: Seat[]; fault?: unknown }> {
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
    if (address && address !== spare?.signer.address)
      return {
        seats: [
          ...eight,
          walletSeat(address, await nameOf(walletSeat(address, null)).catch(() => null)),
        ],
      };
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

export async function openSession(ground: Ground, kind: Kind, asked: number): Promise<Session> {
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
      return seat;
    } catch (error) {
      if (error instanceof JoinFault) throw error;
      const said = walletWords(error, connecting) ?? (error instanceof ShipFault && faultWords(error));
      throw new JoinFault(
        said ? [said[0], said[1]] : ["No company was connected.", "Nothing was accepted. Try again."],
      );
    }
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
    return seat;
  }
  return {
    seats,
    me: seated(seats, kind, asked),
    fault,
    api: ground.api,
    preview: ground.preview,
    chain: ground.chain,
    waybillId: ground.waybillId,
    own: (...asked) => ownOf({ ...stored(), made: [...browserAddresses().values()] }, ...asked),
    async join(how) {
      if (closed) throw new JoinFault(["Your companies are being forgotten.", "Nothing was accepted."]);
      return how === "wallet" ? wallet() : key();
    },
    signOut: ground.signOut,
    close() {
      closed = true;
      ground.close();
    },
  };
}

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
  const address = guest?.principalId ?? "";
  return /^G[A-Z2-7]{55}$/.test(address) ? address : null;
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
      chain: waybillChain(TESTNET.rpcUrl),
      waybillId,
      ninth,
      connect: connectWallet,
      onTestnet,
      async faucet(address) {
        const response = await fetch(`https://friendbot.stellar.org/?addr=${address}`, {
          credentials: "omit",
          referrerPolicy: "no-referrer",
          signal: AbortSignal.timeout(20_000),
        });
        if (!response.ok) throw Error("The faucet did not pay.");
      },
      wait: (ms) => new Promise((done) => setTimeout(done, ms)),
    },
    kind,
    asked,
  );
}

/** The fake build's session. Its companies are the fake world's, and a new key is a company nobody has met. */
export async function fakeSession(
  { fakePlay, fakeSigner, pageWorld }: typeof import("./fake"),
  kind: Kind,
  asked: number,
): Promise<Session> {
  const world = await pageWorld();
  // The browser run and the screenshots move the fake ledger on from here.
  Object.assign(window, { steedShip: { ...world, play: () => fakePlay(world, world.id) } });
  return {
    seats: world.seats,
    me: seated(world.seats, kind, asked),
    api: (seat) => world.api.as(seat.signer.address),
    preview: (token) => world.api.as("").preview(token),
    chain: world.chain,
    waybillId: world.chain.waybillId,
    own: (id, shipment, trip) =>
      id === world.id
        ? ownOf(
            {
              shipments: {
                [world.id]: { key: world.key, box: world.box, order: ORDER_FILE },
              },
              loggers: {},
              made: [],
            },
            id,
            shipment,
            trip,
          )
        : {},
    signOut,
    close,
    join: async () => seatOf(SPARE, fakeSigner(hex(crypto.getRandomValues(new Uint8Array(32))))),
  };
}
