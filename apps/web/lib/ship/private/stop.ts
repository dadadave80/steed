// The address that a company makes for one order. A passkey's own answer locks its key, so every signature of it needs a
// new prompt, and no page, server or shipper has the key in between.
import type { BrowserPasskeys } from "@steed/accounts/sign";
import { browserAnswer, deviceKeys, isRef, openBox, prfInput, sealBox } from "@steed/sdk/private";
import type { Kept, KeptBox } from "@steed/sdk/private-wire";
import type { InvitePreview } from "@steed/sdk/shipment-wire";
import type { Statement } from "@steed/sdk/stop-address";
import type { Signer } from "@steed/sdk/waybill-types";
import { telling } from "../asking";
import { withPress } from "../press-again";
import { type Passkey, passkeyFor } from "../store";
import type { Seat } from "../types";
import { browserShelf, type Shelf, type Taken } from "./book";
import { ON } from "./on";

/**
 * Why a made address did not sign. unable: the device gave no secret answer. away: the passkey is not on this device.
 * other: the answer does not open this order's key. closed: the prompt was closed. words.ts says each of them.
 */
export class StopFault extends Error {
  constructor(readonly kind: "unable" | "away" | "other" | "closed") {
    super(kind);
  }
}
/** held: what the address says to the server itself, see heldText. */
export type Made = { address: string; statement: Statement; kept: Kept; held: string };
/** What asking a passkey needs from the browser. A test brings its own. */
export type StopGround = {
  origin(): string;
  passkeys?: BrowserPasskeys;
  /** The passkey that this browser is signed in to a company with. */
  passkeyFor(address: string): Passkey | undefined;
};
const browser: StopGround = { origin: () => location.origin, passkeyFor };

/** The seat outside every order. */
const usualOf = (seat: Seat) => seat.usual ?? seat;
const labelOf = (ref: string) => `stop|${ref}`;

/**
 * What a company may choose at the place it is invited to. made: an address made for this order, or its usual one. The
 * others say why only the usual one is left. barred: it is a stop of this order already, with an address made for it,
 * and is asked to carry too. plain: there is nothing to choose or to explain. invited.mine says what it has already.
 */
export type Choice = "made" | "wallet" | "shipper" | "carrier" | "barred" | "plain";
export function choiceOf(
  seat: Seat,
  { ref, role, shipper, mine = [] }: InvitePreview,
  shelf: Shelf = browserShelf,
  ground = browser,
): Choice {
  const { address } = usualOf(seat).signer;
  if (role === "carrier") return mine.some(({ made }) => made) ? "barred" : "plain";
  if (!ON.stops || !ref) return "plain";
  if (shipper.address === address) return "shipper";
  if (mine.some(({ slot }) => slot.startsWith("carrier:"))) return "carrier";
  if (!ground.passkeyFor(address) && !shelf.secret(address)) return "wallet";
  return mine.some(({ made }) => !made) ? "plain" : "made";
}

type Said = Awaited<ReturnType<typeof import("@steed/accounts/sign").signChallenge>>;
/** What asking the device ended with, when it gave no answer. */
async function ended(error: unknown) {
  const { AccountError } = await import("@steed/accounts/protocol");
  const code = error instanceof AccountError ? error.code : "";
  // Another passkey than the one that was asked for answered.
  return new StopFault(code === "CANCELLED" ? "closed" : code === "SIGN_IN" ? "other" : "unable");
}
const passkeySaid = async (passkey: Passkey, said: Said) =>
  (await import("@steed/sdk/statement")).packStatement({ ...passkey, ...said });

type KeptAt = { ref: string; company: string };
const aboutKept = ({ ref, company }: KeptAt, mark: string) => `kept|${ref}|${company}|${mark}`;
/** The key in a locked box, or null when this answer does not open it or it is another address's. */
async function openKept(answer: string, at: KeptAt, kept: Kept, address: string) {
  const { mark, kept: key } = deviceKeys(answer);
  if (mark !== kept.mark) return null;
  const inside = (await openBox(key, aboutKept(at, mark), kept.box)) as Partial<KeptBox> | null;
  if (inside?.v !== 1 || typeof inside.seed !== "string" || !/^[0-9a-f]{64}$/.test(inside.seed))
    return null;
  const { keySigner } = await import("@steed/sdk/waybill");
  const signer = keySigner(inside.seed);
  return signer.address === address ? { signer, inside } : null;
}

/**
 * One prompt. It makes the address, or opens the one this company has in the order already (had), and signs the
 * statement for this place. secret is the invitation's. Nothing is sent and nothing is kept here. Throws StopFault.
 */
export async function makeStop(
  asked: {
    seat: Seat;
    ref: string;
    slot: string;
    round: number;
    name: string | null;
    secret: string;
    had: (Pick<Statement, "address"> & { kept: Kept }) | null;
    shelf?: Shelf;
  },
  ground = browser,
): Promise<Made> {
  try {
    return await make(asked, ground);
  } catch (error) {
    const kind = error instanceof StopFault ? error.kind : "unable";
    if (kind === "closed") throw error;
    // A company that signs here with a made address already cannot fall back on its usual one. The others can.
    throw new StopFault(asked.had ? "other" : kind === "other" ? "unable" : kind);
  }
}
async function make(
  { seat, ref, slot, round, name, secret, had, shelf = browserShelf }: Parameters<typeof makeStop>[0],
  ground: StopGround,
): Promise<Made> {
  const { signer } = usualOf(seat);
  const company = signer.address;
  const passkey = ground.passkeyFor(company);
  // The device would answer for a passkey that did not lock the box, so nobody is asked.
  if (had && had.kept.credentialId !== (passkey?.credentialId ?? null)) throw new StopFault("other");
  const [{ keySigner }, { checkStatement, heldText, plainName, STOP_ADDRESS_TAG, stopAddressText }] =
    await Promise.all([import("@steed/sdk/waybill"), import("@steed/sdk/stop-address")]);
  const seed = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  const address = had?.address ?? keySigner(seed).address;
  const words = { round, company, name: plainName(name), address };
  const text = stopAddressText({ ref, slot }, words);
  const { answer, byCompany } = passkey
    ? await askDevice(passkey, ref, text, STOP_ADDRESS_TAG, ground)
    : await askBrowser(shelf.secret(company), ref, text, signer);

  const at = { ref, company };
  const own = had ? (await openKept(answer, at, had.kept, address))?.inside.seed : seed;
  if (!own) throw new StopFault("other");
  const byAddress = await keySigner(own).message(text);
  const statement: Statement = { ...words, byCompany, byAddress };
  if (!(await checkStatement({ ref, slot }, statement))) throw new StopFault("unable");

  const { mark, kept: key } = deviceKeys(answer);
  const box: KeptBox = { v: 1, seat: secret, seed: own, address, slot, round };
  const kept: Kept = {
    credentialId: passkey?.credentialId ?? null,
    mark,
    box: await sealBox(key, aboutKept(at, mark), box),
  };
  const again = await openKept(answer, at, kept, address);
  if (again?.inside.seed !== own || again.inside.seat !== secret) throw new StopFault("unable");
  return {
    address,
    statement,
    kept,
    held: await keySigner(own).message(heldText({ ref, slot }, words)),
  };
}
/** One prompt: the passkey signs the text, and the device gives its secret answer for this order. */
async function askDevice(
  passkey: Passkey,
  ref: string,
  text: string,
  tag: string,
  { origin, passkeys }: StopGround,
) {
  const [{ askSecret, browserPasskeys }, { statementChallenge }] = await Promise.all([
    import("@steed/accounts/sign"),
    import("@steed/sdk/statement"),
  ]);
  const challenge = await statementChallenge(text, tag);
  const input = prfInput(labelOf(ref));
  const got = await askSecret(input, passkey, {
    origin: origin(),
    passkeys: passkeys ?? withPress(browserPasskeys),
    challenge,
  }).catch(async (error) => {
    throw await ended(error);
  });
  if (!got.secret) throw new StopFault("unable");
  // On a phone that is reached through a QR code the answer can be another one than on the phone itself, and the
  // company would be locked out of its own stop.
  if (got.away) throw new StopFault("away");
  return { answer: got.secret, byCompany: await passkeySaid(passkey, got.said) };
}
async function askBrowser(secret: string | null, ref: string, text: string, signer: Signer) {
  if (!secret) throw new StopFault("unable");
  return { answer: browserAnswer(secret, labelOf(ref)), byCompany: await signer.message(text) };
}

/** One prompt: the company signs the same words again, with a passkey that opens it now. */
export async function signAgain(
  seat: Seat,
  at: { ref: string; slot: string },
  statement: Statement,
  ground = browser,
): Promise<Statement> {
  const { signer } = usualOf(seat);
  const [{ checkStatement, STOP_ADDRESS_TAG, stopAddressText }, { statementChallenge }] =
    await Promise.all([import("@steed/sdk/stop-address"), import("@steed/sdk/statement")]);
  // Only what this company and the address have signed before.
  if (statement.company !== signer.address || !(await checkStatement(at, statement)))
    throw new StopFault("other");
  const text = stopAddressText(at, statement);
  const passkey = ground.passkeyFor(signer.address);
  let byCompany: string;
  if (passkey) {
    const { browserPasskeys, signChallenge } = await import("@steed/accounts/sign");
    const said = await signChallenge(await statementChallenge(text, STOP_ADDRESS_TAG), passkey, {
      origin: ground.origin(),
      passkeys: ground.passkeys ?? withPress(browserPasskeys),
    }).catch(async (error) => {
      throw await ended(error);
    });
    byCompany = await passkeySaid(passkey, said);
  } else byCompany = await signer.message(text);
  const again = { ...statement, byCompany };
  if (!(await checkStatement(at, again))) throw new StopFault("unable");
  return again;
}

/** Signs as the made address. Each method is one prompt. open is one prompt too, and what it gives asks no more. */
export type StopSigner = Signer & { open(): Promise<Signer> };
const opens = (signer: Signer): signer is StopSigner => "open" in signer;
/** It has no fee account and no authorization of its own kind: the address pays and signs for itself. */
const madeSigner = (address: string, open: StopSigner["open"]): StopSigner => ({
  address,
  open,
  message: async (text) => (await open()).message(text),
  authorize: async (preimage) => (await open()).authorize(preimage),
  transaction: async (envelope) => (await open()).transaction(envelope),
});

/** Asks for the answer that locked the key, and opens it. */
async function openStop(
  { company, address, kept }: Pick<Taken, "company" | "address" | "kept">,
  ref: string,
  shelf: Shelf,
  { origin, passkeys }: StopGround,
): Promise<Signer> {
  if (!kept) throw new StopFault("unable");
  const { credentialId } = kept;
  let answer: string | null;
  if (credentialId === null) {
    const secret = shelf.secret(company);
    answer = secret && browserAnswer(secret, labelOf(ref));
    if (!answer) throw new StopFault("unable");
  } else {
    const { askSecret, browserPasskeys } = await import("@steed/accounts/sign");
    const got = await telling("device", "signed", () =>
      askSecret(
        prfInput(labelOf(ref)),
        { credentialId },
        { origin: origin(), passkeys: passkeys ?? withPress(browserPasskeys) },
      ),
    )().catch(async (error) => {
      throw await ended(error);
    });
    answer = got.secret;
    if (!answer) throw new StopFault(got.away ? "away" : "unable");
  }
  const opened = await openKept(answer, { ref, company }, kept, address);
  if (!opened) throw new StopFault("other");
  return opened.signer;
}

/** The company's place in this order that this browser keeps, if there is one. */
const placeOf = (company: string, id: string, shelf: Shelf) =>
  isRef(id) ? shelf.book().taken[id]?.findLast((taken) => taken.company === company) : undefined;
/** The address that this company signs with in this order. company is its usual one, and the answer where none was made. */
export const signsAs = (company: string, id: string, shelf: Shelf = browserShelf): string =>
  placeOf(company, id, shelf)?.address ?? company;
/** The seats that seatIn has given, so that the same company, order and place give the same object. */
const given = new WeakMap<Seat, Map<string, { entry: string; seat: Seat }>>();
/**
 * The seat as it acts in this order. The same object where the company uses its usual address there. It takes a seat
 * that went through it before, and gives the same object again as long as nothing changed.
 */
export function seatIn(seat: Seat, id: string, shelf: Shelf = browserShelf, ground = browser): Seat {
  const usual = usualOf(seat);
  const company = usual.signer.address;
  const entry = placeOf(company, id, shelf);
  if (!entry || entry.address === company) return usual;
  const { address, kept } = entry;
  const now = JSON.stringify([address, kept]);
  const before = given.get(usual) ?? new Map();
  given.set(usual, before);
  const last = before.get(id);
  if (last?.entry === now) return last.seat;
  const open = () => openStop(entry, id, shelf, ground);
  const made: Seat = { ...usual, signer: madeSigner(address, open), usual };
  before.set(id, { entry: now, seat: made });
  return made;
}
/**
 * The signer of one press. However much the press signs, the device is asked once. Every press makes a new one, so no
 * key stays open after it.
 */
export function perPress(signer: Signer): Signer {
  if (!opens(signer)) return signer;
  let opened: Promise<Signer> | undefined;
  return madeSigner(signer.address, () => {
    opened ??= signer.open();
    return opened;
  });
}
/** What signs now. Asked after every check and before the first signature. Throws StopFault. */
export const forPress = async (signer: Signer): Promise<Signer> =>
  opens(signer) ? signer.open() : signer;
