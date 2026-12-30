// Seat 9's sign-in, for the dialog over the page.
import { type SignIn, SignInFault } from "./sign-in-types";

const away = async (): Promise<never> => {
  throw new SignInFault(
    "UNAVAILABLE",
    "Steed or Stellar did not answer.",
    "Nobody was signed in. Money and proofs are on Stellar and are not affected.",
    "again",
  );
};
export const seatNine: SignIn = {
  ways: async () => ({
    passkey: false,
    create: false,
    why: ["Steed or Stellar did not answer.", "Try again."],
    unfinished: false,
  }),
  continueWithPasskey: away,
  createPasskey: away,
  checkCreation: away,
  connectVarial: away,
  nameCompany: away,
  testMoney: away,
  balance: async () => null,
  signOut: away,
};
