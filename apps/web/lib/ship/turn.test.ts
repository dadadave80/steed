import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { pageSignedIn, sameTurn, signedElsewhere, signInTurn } from "./acting";
import { eachTurn, ofTurn } from "./turn";
import { ShipFault, STORE_KEY } from "./types";
import { walletSeat } from "./wallet";

const held = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
afterEach(() => {
  if (held) Object.defineProperty(globalThis, "localStorage", held);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

test("what was opened for the last company is gone at the sign-in or the sign-out, and not when the next one is there", () => {
  const office = { turn: signInTurn.now(), found: "North Pier Foods" };
  expect(ofTurn(office, signInTurn.now())).toBe("North Pier Foods");
  pageSignedIn();
  expect(ofTurn(office, signInTurn.now())).toBeUndefined();
  expect(ofTurn(undefined, signInTurn.now())).toBeUndefined();
});

test("a press that began before a sign-in or a sign-out can tell", () => {
  const same = sameTurn();
  expect(same()).toBe(true);
  pageSignedIn();
  expect(same()).toBe(false);
  expect(sameTurn()()).toBe(true);
});

const Screen = ({ id }: { id: string }) => createElement("p", null, id);
test("a screen of each turn is the same screen with the same props", () => {
  expect(renderToStaticMarkup(createElement(eachTurn(Screen), { id: "fake-2" }))).toBe("<p>fake-2</p>");
});

test("a company that signed out, or was replaced, signs nothing more on this page", async () => {
  const passkey = { credentialId: "a", publicKey: "", ruleId: 0 };
  const account = "CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA";
  const wallet = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";
  for (const seat of [walletSeat(wallet, null), walletSeat(account, null, passkey)]) {
    const { message, authorize, transaction, entry } = seat.signer;
    pageSignedIn();
    const presses = [message("a"), authorize("AAAA"), transaction("AAAA")];
    if (entry) presses.push(entry({} as never, 1) as never);
    for (const press of presses) {
      const fault = await press.then(
        () => null,
        (error: unknown) => error,
      );
      expect(fault).toBeInstanceOf(ShipFault);
      expect((fault as ShipFault).status).toBe(401);
    }
  }
});

test("a sign-in or a sign-out in another tab counts here, and no other change of the store does", () => {
  const text = (address: string | null, acting = 9) =>
    JSON.stringify({ acting, wallet: address && { address, name: null } });
  const at = (oldValue: string | null, newValue: string | null, key: string | null = STORE_KEY) =>
    signedElsewhere({ key, oldValue, newValue });
  expect(at(text("GA"), text(null))).toBe(true);
  expect(at(text(null), text("GA"))).toBe(true);
  expect(at(text("GA"), text("GB"))).toBe(true);
  expect(at(null, text("GA"))).toBe(true);
  // Everything this browser kept was removed.
  expect(at(null, null, null)).toBe(true);
  expect(at(text("GA"), text("GA", 1))).toBe(false);
  expect(at(text(null), "not JSON")).toBe(false);
  expect(at(text("GA"), text(null), "another")).toBe(false);
});
