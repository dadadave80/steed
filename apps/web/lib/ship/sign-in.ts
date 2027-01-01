// Seat 9's sign-in, for the dialog over the page: with a passkey, or with the Varial wallet. A company with a passkey is
// a smart account on Stellar. Steed's server only says which account a passkey opens. This browser checks the passkey's
// answer itself and asks Stellar whose the account is, before the company is kept or given any money.
import {
  type AccountOptions,
  type AccountStep,
  createSteedAccounts,
  type SteedAccounts,
} from "@steed/accounts";
import { deploymentFor, passkeyMark } from "@steed/accounts/owner";
import { AccountError, type Session as Guest, relyingParty } from "@steed/accounts/protocol";
import { browserPasskeys } from "@steed/accounts/sign";
import { WAYBILL_PIN } from "@steed/sdk/waybill-types";
import { passkeyRecovery } from "../access";
import { afterSignIn, keepActing, keepWallet } from "./acting";
import { faultWords, shipApi, signIn, signOut } from "./client";
import { invitation } from "./invitation";
import { namedPasskeys } from "./passkey-name";
import { withPress } from "./press-again";
import { onTestnet } from "./setup";
import {
  type Others,
  type SignedIn,
  type SignIn,
  type SignInCode,
  SignInFault,
  type SignInNext,
  type SignInStep,
  toRead,
} from "./sign-in-types";
import { canStore, knownPasskeys, knowPasskeys, type Passkey, passkeyFor, stored } from "./store";
import { askFaucet, balanceOf } from "./testnet";
import { type Seat, type ShipApi, ShipFault } from "./types";
import { connectWallet, walletSeat, walletWords } from "./wallet";

const NINE = 9;
type Tell = (step: SignInStep) => void;
/** What the sign-in needs from the browser, Steed and Stellar. A test brings its own. */
export type SignInGround = {
  origin(): string;
  fetch: NonNullable<AccountOptions["fetch"]>;
  passkeys: NonNullable<AccountOptions["passkeys"]>;
  recovery: AccountOptions["recovery"];
  api(seat: Seat): Pick<ShipApi, "company" | "nameCompany">;
  signIn(seat: Seat): Promise<void>;
  signOut(n: Seat["n"]): Promise<void>;
  /** Asks the wallet for its address, and signs as it. */
  connect(): Promise<string>;
  walletSeat(address: string, name: string | null): Seat;
  onTestnet(address: string): Promise<boolean>;
  balanceOf(address: string): Promise<bigint | null>;
  askFaucet(address: string): Promise<void>;
  owned: Pick<typeof import("@steed/accounts/owned"), "ownsNow" | "passkeysOf">;
  wait(ms: number): Promise<void>;
  /** Tells the device what the company of a passkey is called, for its own list of passkeys. */
  callPasskey(credentialId: string, name: string): void;
};

type Said = readonly [head: string, line: string, next: SignInNext];
const said: Record<Exclude<SignInCode, "CANCELLED" | "ADDED" | "VARIAL" | "SERVER">, Said> = {
  UNSUPPORTED: ["This browser cannot use passkeys.", "Connect Varial, or start the demo.", "ways"],
  ORIGIN: [
    "Passkeys do not work at this web address.",
    "Open Steed at its own address, then sign in.",
    null,
  ],
  CREATED: ["Your company is made.", "One more approval signs you in.", "enter"],
  UNKNOWN: ["Steed does not know this passkey.", "Choose another one, or create a company.", "create"],
  REVOKED: ["This passkey was removed from its company.", "Use the company's other passkey.", "enter"],
  WRONG_COMPANY: [
    "Steed answered with a company this passkey did not make.",
    "Nobody was signed in. Do not send it any money.",
    null,
  ],
  DISABLED: [
    "Steed cannot make a new company right now.",
    "Today's new companies are used up, for everybody or for your network, or they are paused. A passkey you already have still works.",
    "ways",
  ],
  BUSY: [
    "Steed is busy.",
    "Nothing was sent. Keep this page open and try again in a minute. Your new passkey is used then.",
    "again",
  ],
  DUPLICATE: ["This passkey already has a company.", "Sign in with it.", "enter"],
  PENDING: [
    "Stellar has not confirmed your company yet.",
    "Nothing more is sent. Check again in a minute or two.",
    "check",
  ],
  UNSUBMITTED: [
    "Your company was not made.",
    "The request ran out before it was sent. Create it again.",
    "create",
  ],
  INVALID: ["Your company was not made.", "The request was not accepted. Create it again.", "create"],
  EXPIRED: ["That took too long.", "Nobody was signed in. Try again.", "again"],
  UNAVAILABLE: [
    "Steed or Stellar did not answer.",
    "Nobody was signed in. Money and proofs are on Stellar and are not affected.",
    "again",
  ],
  STORAGE: ["This browser cannot keep your sign-in.", "Use a normal window, or free some space.", null],
  FAUCET: [
    "The Testnet faucet is not answering.",
    "Your company is there, with no test XLM yet. You can write an order now.",
    "fund",
  ],
  STILL_IN: ["Steed did not answer.", "You may still be signed in. Try to sign out again.", "again"],
  NOT_ON_TESTNET: [
    "Your wallet is not on Testnet yet.",
    "The Testnet faucet is not answering. Send this address some Testnet XLM, or try again.",
    "again",
  ],
  NO_WALLET: [
    "No Varial was found in this browser.",
    "Install the extension, then load this page again. A passkey needs no extension.",
    null,
  ],
};
/** What closing the prompt leaves behind, by what the prompt was for. */
const closed: Partial<Record<SignInStep, Said>> = {
  make: ["The passkey was not made.", "No company was made. Try again.", "create"],
  prove: [
    "The new passkey was not checked.",
    "No company was made. Your device may keep a passkey that opens nothing. You can delete it.",
    "create",
  ],
};
const notChosen: Said = [
  "The passkey prompt was closed.",
  "Nobody was signed in. If you have no passkey for Steed here, create one.",
  "again",
];
const leftOver =
  "Nothing was added. The other device may keep a passkey that opens nothing. You can delete it.";
/** The same for a backup, where the company is there already and stays signed in. */
const notBacked: Partial<Record<SignInStep, Said>> = {
  make: ["The new passkey was not made.", "Nothing was added. Your company still has the one.", "again"],
  prove: ["The new passkey was not checked.", leftOver, "again"],
  approve: ["The new passkey was not approved.", leftOver, "again"],
};
const backup: Partial<Record<SignInCode, Said>> = {
  CANCELLED: ["The passkey prompt was closed.", "Nothing was added.", "again"],
  ADDED: [
    "Your backup passkey is added.",
    "This browser was not signed in with it. Sign in again with either passkey.",
    "enter",
  ],
  DUPLICATE: [
    "This device already has a passkey for this company.",
    "Use another phone, another computer or a security key.",
    "again",
  ],
  PENDING: [
    "Stellar has not confirmed the new passkey yet.",
    "Nothing more is sent. Sign in again in a minute or two. Steed then says whether it was added.",
    "enter",
  ],
  DISABLED: [
    "Steed cannot add a passkey right now.",
    "Nothing was added. Today's changes are used up, or they are paused. The passkey you have still works.",
    null,
  ],
  BUSY: ["Steed is busy.", `${leftOver} Try again in a minute.`, "again"],
  INVALID: ["The new passkey was not added.", `The request was not accepted. ${leftOver}`, "again"],
  UNKNOWN: [
    "This is not the company's passkey.",
    "Nothing was added. Use the passkey that this browser signs with.",
    "again",
  ],
  UNAVAILABLE: ["Steed or Stellar did not answer.", "Nothing was added.", "again"],
};
const fault = (code: keyof typeof said, address?: string) =>
  new SignInFault(code, ...said[code], address);
const steps: Partial<Record<AccountStep, SignInStep>> = {
  enroll: "make",
  "verify-new": "prove",
  confirm: "build",
  reconcile: "build",
  "approve-add": "approve",
  "sign-in": "enter",
};

/** The person signed out, so nobody acts, and what this tab had open for them goes too. */
function out() {
  keepActing(null, null);
  invitation.leave();
}

/** A server's refusal or silence about a company that is signed in, in the words every other screen uses. */
function served(error: unknown): SignInFault {
  const [head, line] = faultWords(error);
  const out = error instanceof ShipFault && (error.status === 401 || error.status === 403);
  return new SignInFault("SERVER", head, line, out ? "ways" : "again");
}

export function makeSignIn(ground: SignInGround): SignIn {
  /** A new passkey that Steed was too busy to use. The next press makes no second one. */
  const unsent: AccountOptions["unsent"] = {};
  /** One press: its own controller, so that a session that was replaced since the last press is no obstacle. */
  function press(tell: Tell = () => {}) {
    const now = {
      step: "ask" as SignInStep,
      /** The path of the last request, when Steed refused it. */
      refused: "",
      made: false,
      /** Steed took this sign-in, so whoever held the seat before is signed in no longer. */
      taken: false,
      session: null as Guest | null,
    };
    const step = (next: SignInStep) => {
      now.step = next;
      tell(next);
    };
    const seated = async (path: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      headers.set("Steed-Seat", String(NINE));
      const response = await ground.fetch(path, { ...init, headers });
      const asked = new URL(path).pathname.replace("/api/v1/", "");
      now.refused = response.ok ? "" : asked;
      if (response.ok && asked === "auth/verify") now.taken = true;
      return response;
    };
    const accounts = createSteedAccounts({
      origin: ground.origin(),
      fetch: seated,
      passkeys: ground.passkeys,
      recovery: ground.recovery,
      unsent,
      async owns(owner) {
        // The first passkey's id makes the account's address. It says nothing of the key, which only Stellar knows.
        if (owner.ruleId === 0 && deploymentFor(owner).address !== owner.address) return "no";
        for (let left = 3; ; left--) {
          const said = await ground.owned.ownsNow(owner);
          // The node that is asked can be some seconds behind the one that has just made the account or its new rule.
          if (said !== "no" || !left || !accounts.confirmedChange) return said;
          await ground.wait(2000);
        }
      },
      onSession: (session) => {
        now.session = session;
      },
      onStep: (at) => {
        const next = at === "sign-in" && accounts.confirmedChange?.type === "add" ? "open" : steps[at];
        if (next) step(next);
      },
    });
    /** Who holds seat 9 now, with nothing made for a browser that has no session. */
    async function holder(): Promise<Guest | null> {
      const response = await seated(`${ground.origin()}/api/v1/session`, {
        headers: { Accept: "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      }).catch(() => null);
      if (!response?.ok) throw new AccountError("UNAVAILABLE");
      return (await response.json()) as Guest | null;
    }
    /** Why it did not work, in the words the dialog shows. making: a new company was asked for. */
    function why(error: unknown, making: boolean): SignInFault {
      if (now.taken) keepActing(stored().acting === NINE ? null : stored().acting, null);
      if (error instanceof SignInFault) return error;
      if (error instanceof AccountError && error.code === "WRONG_OWNER") return fault("WRONG_COMPANY");
      // Whatever happened after the company was made, it is there, and its passkey signs in to it.
      if (now.made || accounts.confirmedChange?.type === "create") return fault("CREATED");
      if (!(error instanceof AccountError)) return served(error);
      switch (error.code) {
        case "CANCELLED":
          return new SignInFault("CANCELLED", ...(closed[now.step] ?? notChosen));
        case "SIGN_IN":
          if (now.refused === "auth/verify") return fault("UNKNOWN");
          // No passkey was named yet, so Steed can only have refused the web address of this page.
          return fault(now.refused === "guest-sessions" ? "ORIGIN" : "EXPIRED");
        case "BUSY":
          return making ? fault("BUSY") : served(new ShipFault(503, "BUSY", "", true));
        case "SCOPE":
        case "INVALID":
          return making ? fault("INVALID") : served(error);
        case "UNSUPPORTED":
        case "ORIGIN":
        case "REVOKED":
        case "DISABLED":
        case "DUPLICATE":
        case "PENDING":
        case "UNSUBMITTED":
        case "EXPIRED":
        case "UNAVAILABLE":
          return fault(error.code);
        default:
          return served(error);
      }
    }
    return { accounts, now, step, holder, why };
  }

  /** XLM for a company that has none. A company that Stellar says nothing about is not called empty. */
  async function money(address: string, step: (step: SignInStep) => void): Promise<SignedIn["money"]> {
    if (await ground.balanceOf(address).catch(() => 1n)) return "there";
    step("money");
    if (await asked(address)) return "there";
    return (await ground.balanceOf(address).catch(() => null)) ? "there" : "late";
  }
  /** A faucet that answers too late can have paid, so whoever gets false here reads the balance before saying so. */
  const asked = (address: string) =>
    ground.askFaucet(address).then(
      () => true,
      () => false,
    );
  /** Keeps the company that the passkey opened as the acting one. Whose it is has been checked by now. */
  async function land(accounts: SteedAccounts, step: (step: SignInStep) => void): Promise<SignedIn> {
    const { address, credentialId, publicKey, ruleId } = accounts.owner;
    const passkey: Passkey = { credentialId, publicKey, ruleId };
    // Until Stellar has said how many passkeys open it, nobody has checked. A page that closes now loses nothing.
    keepActing(NINE, { address, name: null, passkey, unread: { shared: null } });
    if (passkeyFor(address)?.credentialId !== credentialId) {
      await accounts.disconnect().catch(() => {});
      throw fault("STORAGE");
    }
    // Whoever has just signed in with a passkey has it. Any other one has to be called theirs.
    knowPasskeys(address, [passkeyMark(passkey)]);
    const [known, has, opens] = await Promise.all([
      ground
        .api(walletSeat(address, null, passkey))
        .company()
        .catch(() => null),
      money(address, step),
      ground.owned.passkeysOf(address),
    ]);
    // With no answer the name this browser knew is still the company's.
    const name = known ? known.name || null : (stored().wallet?.name ?? null);
    if (name) ground.callPasskey(credentialId, name);
    const { shared } = othersIn(address, opens, passkeyMark(passkey));
    keepActing(NINE, { address, name, passkey, unread: toRead({ shared, money: has }) });
    return { seat: walletSeat(address, name, passkey), name, money: has, shared };
  }
  /**
   * What Stellar says of passkeys that the person has not called theirs. The one that has just signed in is there. One
   * that is counted and could not be shown is a warning like any other, but nobody can call it theirs.
   */
  function othersIn(
    address: string,
    opens: Awaited<ReturnType<SignInGround["owned"]["passkeysOf"]>>,
    own: string,
  ): Others {
    if (!opens?.count) return { address, shared: null };
    const { count, marks } = opens;
    const known = [own, ...knownPasskeys(address)];
    const found = new Set([own, ...marks.filter((mark) => known.includes(mark))]);
    const shared = count > found.size || marks.some((mark) => !known.includes(mark));
    const whole = marks.length === count && marks.includes(own);
    const news = marks.filter((mark) => !known.includes(mark)).length;
    return { address, shared, ...(whole && { passkeys: marks, news }) };
  }
  const ready = () => {
    if (!ground.passkeys.supported()) throw fault("UNSUPPORTED");
    if (!canStore()) throw fault("STORAGE");
  };
  /** The company with a passkey that this browser knows as signed in. */
  const here = () => {
    const { wallet } = stored();
    if (!wallet) throw served(new ShipFault(401, "NO_SESSION", ""));
    return wallet;
  };

  return {
    async ways() {
      const none = (code: "UNSUPPORTED" | "ORIGIN" | "STORAGE") => {
        const [head, line] = said[code];
        return { passkey: false, create: false, why: [head, line] as const, unfinished: false };
      };
      if (!ground.passkeys.supported()) return none("UNSUPPORTED");
      try {
        relyingParty(ground.origin());
      } catch {
        return none("ORIGIN");
      }
      if (!canStore()) return none("STORAGE");
      const { accounts, now, why } = press();
      try {
        const { sponsorship } = await accounts.capabilities();
        const [head, line] = said.DISABLED;
        return {
          passkey: true,
          create: sponsorship,
          why: sponsorship ? null : [head, line],
          unfinished: !!now.session && accounts.restorePending(now.session) !== null,
        };
      } catch (error) {
        const { code, head, line } = why(error, false);
        if (code === "ORIGIN") return none("ORIGIN");
        return { passkey: true, create: false, why: [head, line], unfinished: false };
      }
    },
    async continueWithPasskey(tell) {
      const { accounts, step, why } = press(tell);
      try {
        ready();
        step("ask");
        await accounts.signIn();
        return await land(accounts, step);
      } catch (error) {
        throw why(error, false);
      }
    },
    async createPasskey(tell) {
      const { accounts, step, holder, why } = press(tell);
      try {
        ready();
        step("ask");
        const session = await holder();
        if (session?.principalId) {
          // The note about a lost answer works only in a guest's session. So a company that is signed in leaves first.
          await ground.signOut(NINE).catch(() => {
            throw fault("STILL_IN");
          });
          keepActing(null, null);
        } else if (session && accounts.restorePending(session)) throw fault("PENDING");
        await accounts.createPasskey();
        return await land(accounts, step);
      } catch (error) {
        throw why(error, true);
      }
    },
    async checkCreation(tell) {
      const { accounts, now, step, holder, why } = press(tell);
      try {
        ready();
        step("ask");
        const session = await holder();
        if (!session || !accounts.restorePending(session)) {
          // The session it was asked in is over. If the company was made, its passkey is on the device and opens it.
          const line = "Sign in with the new passkey. If Steed does not know it, create a company.";
          throw new SignInFault("EXPIRED", said.EXPIRED[0], line, "enter");
        }
        const { address } = await accounts.reconcile();
        now.made = true;
        await accounts.signIn({ address, ruleId: 0 });
        return await land(accounts, step);
      } catch (error) {
        throw why(error, true);
      }
    },
    async connectVarial(tell = () => {}) {
      let connecting = true;
      try {
        tell("wallet");
        const address = await ground.connect();
        connecting = false;
        // A wallet that was never used here gets its first test XLM like every new company, and the sign-in goes on.
        if (!(await ground.onTestnet(address).catch(() => true))) {
          tell("money");
          await ground.askFaucet(address).catch(() => {
            throw fault("NOT_ON_TESTNET", address);
          });
          tell("wallet");
        }
        const seat = ground.walletSeat(address, null);
        await ground.signIn(seat);
        keepActing(NINE, { address, name: null });
        const known = await ground
          .api(seat)
          .company()
          .catch(() => null);
        const name = known ? known.name || null : (stored().wallet?.name ?? null);
        keepActing(NINE, { address, name });
        return { seat: ground.walletSeat(address, name), name, money: "there", shared: false };
      } catch (error) {
        if (error instanceof SignInFault) throw error;
        // A sign-in that Steed refused leaves nobody in the wallet's seat. Silence and a closed wallet change nothing.
        if (!connecting) afterSignIn(error);
        if (error instanceof AccountError && error.code === "WALLET_UNAVAILABLE")
          throw fault("NO_WALLET");
        const words = walletWords(error, connecting);
        if (!words) throw served(error);
        const smart = connecting && error instanceof AccountError && error.code === "ACCOUNT_CHANGED";
        throw new SignInFault("VARIAL", ...words, smart ? "ways" : "again");
      }
    },
    async addBackup(tell) {
      const { accounts, now, step } = press(tell);
      const { address, name, passkey } = here();
      const added = () => accounts.confirmedChange?.type === "add";
      /** The one passkey that was made in this press, and no other that Stellar may name by now. */
      const know = () => {
        const made = accounts.addedPasskey;
        if (made) knowPasskeys(address, [passkeyMark(made)]);
      };
      try {
        ready();
        if (!passkey) throw fault("UNSUPPORTED");
        step("ask");
        await accounts.signIn({ address, ruleId: passkey.ruleId });
        await accounts.addBackup({ acceptFullOwnership: true });
        // The session is the new passkey's from here on. What signs in this browser is still the one it had.
        know();
        const { shared } = othersIn(
          address,
          await ground.owned.passkeysOf(address),
          passkeyMark(passkey),
        );
        // Another passkey that turned up meanwhile has to be read like after any sign-in.
        const unread = toRead({ shared, money: "there" });
        if (unread) keepWallet({ address, name, passkey, unread });
        return { seat: walletSeat(address, name, passkey), name, money: "there", shared };
      } catch (error) {
        know();
        // Steed ends every session of a company whose passkeys changed. A prompt that was closed before ends none.
        if (now.taken && now.session?.principalId !== address)
          keepActing(stored().acting === NINE ? null : stored().acting, null);
        if (error instanceof SignInFault) throw error;
        if (error instanceof AccountError && error.code === "WRONG_OWNER" && !added())
          throw fault("WRONG_COMPANY");
        const code = (() => {
          if (added()) return "ADDED";
          if (!(error instanceof AccountError)) return "UNAVAILABLE";
          if (error.code === "SIGN_IN") return "UNKNOWN";
          return ["SCOPE", "UNSUBMITTED", "EXPIRED"].includes(error.code) ? "INVALID" : error.code;
        })() as SignInCode;
        if (code === "CANCELLED" && notBacked[now.step])
          throw new SignInFault(code, ...(notBacked[now.step] as Said));
        const words = backup[code];
        if (words) throw new SignInFault(code, ...words);
        throw code in said ? fault(code as keyof typeof said) : served(error);
      }
    },
    async nameCompany(name) {
      const { address, passkey } = here();
      try {
        await ground
          .api(passkey ? walletSeat(address, null, passkey) : ground.walletSeat(address, null))
          .nameCompany(name);
      } catch (error) {
        throw served(error);
      }
      keepActing(NINE, { address, name, passkey });
      if (passkey) ground.callPasskey(passkey.credentialId, name);
    },
    async testMoney() {
      const { address } = here();
      const late = stored().wallet?.unread?.late;
      if (!(await asked(address))) {
        const has = await ground.balanceOf(address).catch(() => undefined);
        const line = has
          ? "Your company keeps the test XLM it has."
          : "Stellar did not answer either, so Steed could not read your balance.";
        if (!has && has !== undefined) throw fault("FAUCET");
        if (!has || !late) throw new SignInFault("FAUCET", said.FAUCET[0], line, "fund");
      }
      const { wallet } = stored();
      if (wallet?.address !== address || !wallet.unread) return;
      keepWallet({ ...wallet, unread: toRead({ shared: wallet.unread.shared, money: "there" }) });
    },
    async others() {
      const { wallet } = stored();
      if (!wallet) return null;
      const { address, passkey } = wallet;
      if (!passkey) return { address, shared: false };
      const opens = await ground.owned.passkeysOf(address).catch(() => null);
      return othersIn(address, opens, passkeyMark(passkey));
    },
    async balance() {
      const { wallet } = stored();
      return wallet
        ? ground.balanceOf(wallet.address).then(
            (has) => has ?? 0n,
            () => null,
          )
        : null;
    },
    async signOut() {
      await ground.signOut(NINE).catch(() => {
        throw fault("STILL_IN");
      });
      out();
    },
  };
}

/** Stellar Testnet, the Steed server and this browser. */
const live = () => {
  const named = namedPasskeys(withPress(browserPasskeys));
  return makeSignIn({
    origin: () => location.origin,
    fetch: (url, init) => fetch(url, init),
    passkeys: named.passkeys,
    recovery: passkeyRecovery({
      network: "testnet",
      epoch: "shipments",
      core: WAYBILL_PIN.contract,
    }),
    api: shipApi,
    signIn,
    signOut,
    connect: () => connectWallet(),
    walletSeat,
    onTestnet,
    balanceOf,
    askFaucet,
    owned: {
      ownsNow: async (owner) => (await import("@steed/accounts/owned")).ownsNow(owner),
      passkeysOf: async (address) => (await import("@steed/accounts/owned")).passkeysOf(address),
    },
    wait: (ms) => new Promise((done) => setTimeout(done, ms)),
    callPasskey: (id, name) => named.call(relyingParty(location.origin).rpId, id, name),
  });
};
/** The fake build has no Steed and no Stellar. Every way in gives the fake world's spare company. */
function pretend(
  pageWorld: () => Promise<{
    seats: Seat[];
    chain: { balance(address: string): bigint; fund(address: string, stroops: bigint): void };
  }>,
): SignIn {
  const enter = async (): Promise<SignedIn> => {
    const { seats, chain } = await pageWorld();
    const seat = seats.find((s) => s.n === NINE) as Seat;
    const { address } = seat.signer;
    if (!chain.balance(address)) chain.fund(address, 10_000n * 10_000_000n);
    const { name } = await shipApi(seat).company();
    keepActing(NINE, { address, name });
    return { seat, name, money: "there", shared: false };
  };
  return {
    ways: async () => ({ passkey: true, create: true, why: null, unfinished: false }),
    continueWithPasskey: enter,
    // A new company has no name yet, so the page asks for one.
    createPasskey: async () => ({ ...(await enter()), name: null }),
    checkCreation: enter,
    connectVarial: enter,
    addBackup: enter,
    async nameCompany(name) {
      const { seat } = await enter();
      await shipApi(seat).nameCompany(name);
      keepActing(NINE, { address: seat.signer.address, name });
    },
    testMoney: async () => {},
    others: async () => null,
    balance: async () => 10_000n * 10_000_000n,
    signOut: async () => out(),
  };
}
// The test is written out here so every other build drops the fake world.
export const seatNine: SignIn =
  process.env.NEXT_PUBLIC_STEED_SHIP_FAKE === "1"
    ? pretend(async () => (await import("./fake")).pageWorld())
    : live();
