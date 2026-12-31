// A company with a passkey, and the device that holds it, for the tests of addresses made for an order. The device gives
// a secret answer as WebAuthn's PRF extension does: the same one each time, and another for each passkey and question.
import { createHmac } from "node:crypto";
import { deploymentFor } from "@steed/accounts/owner";
import type { BrowserPasskeys } from "@steed/accounts/sign";
import { passkeySigner } from "../passkey";
import type { Passkey } from "../store";
import type { Seat } from "../types";
import type { Book, Shelf, Taken } from "./book";
import type { StopGround } from "./stop";

export const ORIGIN = "http://localhost:4310";
// The software authenticator lives with the sign-in service's tests. It is loaded when a test runs, because the hosted
// build checks this file's types without that folder.
type Device = BrowserPasskeys & {
  chosen: string;
  cancel: boolean;
  flags: number;
  origin: string;
  keys: Map<string, { x: Uint8Array; y: Uint8Array; counter: number }>;
};
const { SyntheticAuthenticator } = (await import(
  `${import.meta.dir}/../../../../../packages/auth-service/test/authenticator`
)) as { SyntheticAuthenticator: new () => Device };

type Options = Parameters<BrowserPasskeys["assert"]>[0];
/** What the device answers to a question for a secret. A number is how many bytes it gives. */
export type Gives = "right" | "nothing" | "no-extension" | number;
/** The secret answer of one passkey to one question. */
const secret = (id: string, first: BufferSource) => {
  const input = first instanceof ArrayBuffer ? new Uint8Array(first) : (first as Uint8Array);
  return createHmac("sha256", `the secret of ${id}`).update(input).digest();
};
/** A device's own answer, with a secret one beside it when the page asked for that. */
export function withSecrets(
  assert: BrowserPasskeys["assert"],
  own: { gives: Gives; answers: string[] } = { gives: "right", answers: [] },
): BrowserPasskeys["assert"] {
  return async (options) => {
    const said = await assert(options);
    const prf = (options.extensions as { prf?: { eval?: { first: BufferSource } } } | undefined)?.prf;
    if (!prf?.eval || own.gives === "no-extension") return said;
    const whole = secret(said.id, prf.eval.first);
    const bytes = own.gives === "right" ? whole : whole.subarray(0, Number(own.gives) || 0);
    own.answers.push(whole.toString("hex"));
    const results = own.gives === "nothing" ? {} : { results: { first: Uint8Array.from(bytes).buffer } };
    return { ...said, clientExtensionResults: { prf: { enabled: true, ...results } } } as typeof said;
  };
}
export async function deviceCompany(name = "North Clinic") {
  const device = new SyntheticAuthenticator();
  /** Makes one more passkey on it, that opens the same company by this rule. */
  const enroll = async (ruleId: number): Promise<Passkey> => {
    await device.register({ challenge: "AAAA" } as Parameters<Device["register"]>[0]);
    const { x, y } = device.keys.get(device.chosen)!;
    const publicKey = Buffer.concat([Buffer.of(4), x, y]).toString("base64url");
    return { credentialId: device.chosen, publicKey, ruleId };
  };
  const first = await enroll(0);
  const own = {
    gives: "right" as Gives,
    away: false,
    /** Which passkey this browser is signed in with. */
    passkey: first,
    asked: [] as Options[],
    /** Every secret answer that left the device, as hex. */
    answers: [] as string[],
  };
  const answer = withSecrets((options) => device.assert(options), own);
  const passkeys: BrowserPasskeys = {
    supported: () => device.supported(),
    register: (options) => device.register(options),
    async assert(options) {
      own.asked.push(options);
      const said = await answer(options);
      return own.away ? { ...said, authenticatorAttachment: "cross-platform" } : said;
    },
  };
  const { address } = deploymentFor(first);
  const ground: StopGround = {
    origin: () => ORIGIN,
    passkeys,
    passkeyFor: (at) => (at === address ? own.passkey : undefined),
  };
  const never = () => Promise.reject(Error("Not in this test."));
  const signer = passkeySigner(address, first, {
    origin: ground.origin,
    passkeys,
    balanceOf: never,
    askFaucet: never,
    wait: never,
  });
  const seat: Seat = { n: 9, name, short: name, what: "", signer };
  return { address, device, enroll, ground, own, passkeys, seat };
}

/** A shelf in memory, which holds text only, as a browser does. */
export function memoryShelf(secrets: { [address: string]: string } = {}) {
  let text = JSON.stringify({ names: {}, written: {}, taken: {}, named: [] });
  const shelf: Shelf = {
    held: () => undefined,
    hold: () => {},
    logger: () => {},
    book: () => JSON.parse(text) as Book,
    change(edit) {
      const book = JSON.parse(text) as Book;
      edit(book);
      text = JSON.stringify(book);
      return book;
    },
    secret: (address) => secrets[address] ?? null,
  };
  const take = (ref: string, taken: Omit<Taken, "page">) =>
    void shelf.change((book) => {
      book.taken[ref] = [...(book.taken[ref] ?? []), { ...taken, page: null }];
    });
  return { shelf, take, text: () => text };
}
