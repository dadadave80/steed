// The sign-in over the page: its shapes and one word. It loads nothing heavy.
import type { Unread } from "./store";
import type { Seat } from "./types";

/** In place of a page's address: a button with this target opens the sign-in over the page. */
export const SIGN_IN = "#sign-in";

/**
 * What is going on after a press. All but ask, build and money wait for the person. approve and open are a backup's: the
 * passkey of this browser lets the new one in, and the new one then opens the company.
 */
export type SignInStep =
  "ask" | "make" | "prove" | "approve" | "build" | "enter" | "open" | "wallet" | "money";
export type SignInNext = "again" | "enter" | "create" | "check" | "ways" | "fund" | null;
export type SignInCode =
  | "UNSUPPORTED"
  | "ORIGIN"
  | "CANCELLED"
  | "CREATED"
  | "ADDED"
  | "UNKNOWN"
  | "REVOKED"
  | "WRONG_COMPANY"
  | "DISABLED"
  | "BUSY"
  | "DUPLICATE"
  | "PENDING"
  | "UNSUBMITTED"
  | "INVALID"
  | "EXPIRED"
  | "UNAVAILABLE"
  | "STORAGE"
  | "FAUCET"
  | "STILL_IN"
  | "VARIAL"
  | "NO_WALLET"
  | "NOT_ON_TESTNET"
  | "SERVER";
/** Everything here fails with this and nothing else. head and line are ready to show; next is the one button. */
export class SignInFault extends Error {
  constructor(
    readonly code: SignInCode,
    readonly head: string,
    readonly line: string,
    readonly next: SignInNext,
    /** The wallet's address, when it is about that one. */
    readonly address?: string,
  ) {
    super(head);
  }
}
export type SignedIn = {
  seat: Seat;
  /** null: ask for a name. */
  name: string | null;
  /** late: the faucet did not answer. Offer testMoney(). A Varial company is always "there". */
  money: "there" | "late";
  /**
   * Whether a passkey that the person has not called theirs opens this company too, as Stellar says. null: Stellar did
   * not answer.
   */
  shared: boolean | null;
};
/** What Stellar says now of the passkeys that open one company, and which company that is. */
export type Others = {
  address: string;
  shared: SignedIn["shared"];
  /** The passkeys that open it, when Stellar gave the whole list. */
  passkeys?: string[];
  /** How many of them the person has not called theirs. */
  news?: number;
};
/**
 * What has to be read once, and stays until Continue: that another passkey opens the company, or that nobody could check
 * it, and test money that is late. null: there is nothing to read. Varial says false of itself, so it is quiet.
 */
export const toRead = ({ shared, money }: Pick<SignedIn, "shared" | "money">): Unread | null =>
  shared !== false || money === "late"
    ? { shared, ...(money === "late" && { late: true as const }) }
    : null;
export type Ways = {
  passkey: boolean;
  /** Whether a new company can be made now. why says it when not. */
  create: boolean;
  why: readonly [string, string] | null;
  /** A creation whose answer was lost. Offer checkCreation() in place of createPasskey(). */
  unfinished: boolean;
};
type Tell = (step: SignInStep) => void;
export interface SignIn {
  /** Call it when the dialog opens with nobody signed in. It also loads the passkey code. It never throws. */
  ways(): Promise<Ways>;
  /** Call these four only from a press. They keep the company as the acting one before they answer. */
  continueWithPasskey(tell?: Tell): Promise<SignedIn>;
  createPasskey(tell?: Tell): Promise<SignedIn>;
  checkCreation(tell?: Tell): Promise<SignedIn>;
  connectVarial(tell?: Tell): Promise<SignedIn>;
  /**
   * Lets a passkey on another device open the signed-in company too. Five prompts. The passkey this browser signs with
   * stays the one it had. The person must have read that the new one can do everything.
   */
  addBackup(tell?: Tell): Promise<SignedIn>;
  nameCompany(name: string): Promise<void>;
  /** Asks the faucet for the signed-in passkey company. Then its late test money needs no reading any more. */
  testMoney(): Promise<void>;
  /** Asks Stellar again whether another passkey opens the signed-in company. null: nobody is signed in. */
  others(): Promise<Others | null>;
  /** The signed-in passkey company's XLM in stroops. null: Stellar did not answer. */
  balance(): Promise<bigint | null>;
  signOut(): Promise<void>;
}
