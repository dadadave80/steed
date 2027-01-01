// How a company with a passkey signs. Its address is a smart account on Stellar, which cannot pay network fees itself,
// so a small ordinary account of this browser pays them. That account is never a company in a call. Besides the fees it
// pays only the 2 XLM that open an address made for a shipper's order (private/fund.ts).
import type { BrowserPasskeys } from "@steed/accounts/sign";
import { parseReport } from "@steed/sdk/shipment";
import type { Signer } from "@steed/sdk/waybill-types";
import { withPress } from "./press-again";
import { change, type Passkey, StoreFault, stored } from "./store";
import { askFaucet, balanceOf } from "./testnet";

/** Below this the faucet is asked for more. */
const LOW = 20n * 10_000_000n;
/** With this it can still pay the dearest call, a lock, and keep what Stellar wants left in it. */
const ENOUGH = 7n * 10_000_000n;
/** What the fee account and the prompt need from the browser. A test brings its own. */
export type PasskeyGround = {
  origin(): string;
  balanceOf(address: string): Promise<bigint | null>;
  askFaucet(address: string): Promise<void>;
  wait(ms: number): Promise<void>;
  passkeys?: BrowserPasskeys;
};
const browser: PasskeyGround = {
  origin: () => location.origin,
  balanceOf,
  askFaucet,
  wait: (ms) => new Promise((done) => setTimeout(done, ms)),
};

/** The key of this browser's fee account. It is made once, and kept before anything is asked of anyone. */
function feeKey(): string {
  const { feeKey } = stored();
  if (feeKey) return feeKey;
  const made = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  const kept = change((store) => {
    // Another tab may have made one in between.
    store.feeKey ??= made;
  }).feeKey;
  if (!kept) throw new StoreFault();
  return kept;
}
const feeAccount = async () => (await import("@steed/sdk/waybill")).keySigner(feeKey());

/** The fee account's address, with enough in it for the next call. Throws when it is empty and the faucet does not pay. */
async function readyToPay(ground: PasskeyGround): Promise<string> {
  const { address } = await feeAccount();
  let has: bigint | null;
  try {
    has = await ground.balanceOf(address);
  } catch {
    // Stellar is silent. The call that follows says that, and it is not the fee account's fault.
    return address;
  }
  if (has !== null && has >= LOW) return address;
  try {
    await ground.askFaucet(address);
  } catch (error) {
    if (has !== null && has >= ENOUGH) return address;
    throw error;
  }
  for (let n = 0; ; n++) {
    has = await ground.balanceOf(address).catch(() => null);
    if (has !== null && has >= ENOUGH) return address;
    if (n === 40) throw Error("The fee account is still empty.");
    await ground.wait(500);
  }
}

const never = () => Promise.reject(Error("A passkey does not sign this."));
/** Signs as a passkey's company. The device asks once for each thing that is signed. */
export function passkeySigner(
  address: string,
  passkey: Passkey,
  ground: PasskeyGround = browser,
): Signer {
  return {
    address,
    async message(text) {
      // A report by this company, and nothing else: the words decide what the device's answer is good for.
      if (parseReport(text)?.stop !== address) return never();
      const [{ browserPasskeys, signChallenge }, { packStatement, readStatement, statementChallenge }] =
        await Promise.all([import("@steed/accounts/sign"), import("@steed/sdk/statement")]);
      const said = await signChallenge(await statementChallenge(text), passkey, {
        origin: ground.origin(),
        passkeys: ground.passkeys ?? withPress(browserPasskeys),
      });
      const signature = packStatement({ ...passkey, ...said });
      if (!(await readStatement(text, signature))) throw Error("The passkey's answer does not check.");
      return signature;
    },
    authorize: never,
    async entry(entry, until) {
      const { browserPasskeys, signEntry } = await import("@steed/accounts/sign");
      return signEntry(
        entry,
        until,
        { ...passkey, address },
        { origin: ground.origin(), passkeys: ground.passkeys ?? withPress(browserPasskeys) },
      );
    },
    feePayer: () => readyToPay(ground),
    transaction: async (envelope) => (await feeAccount()).transaction(envelope),
  };
}
