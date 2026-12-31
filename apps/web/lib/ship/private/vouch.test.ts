import { afterEach, expect, setSystemTime, test } from "bun:test";
import { orderKey, refOf } from "@steed/sdk/private";
import type { Company } from "@steed/sdk/shipment-wire";
import { fakeSigner } from "../fake";
import type { Seat } from "../types";
import { deviceCompany, memoryShelf } from "./pretend-device";
import { makeStop } from "./stop";
import { vouch } from "./vouch";

const R = "11".repeat(32);
const ref = refOf(orderKey(R));
afterEach(() => void setSystemTime());

type Owner = { credentialId: string; publicKey: string; ruleId: number; address: string };
/** What Stellar says of a passkey, and what it was asked. */
function ledger(answer: "yes" | "no" | "silent" = "yes") {
  const own = { answer, asked: [] as Owner[] };
  const owns = async (owner: Owner) => {
    own.asked.push(owner);
    return own.answer;
  };
  return { own, owns };
}
/** A stop with a passkey, as the shipper's page shows it after it accepted. */
async function passkeyStop(slot = "stop:1") {
  const it = await deviceCompany();
  const made = await makeStop(
    { seat: it.seat, ref, slot, round: 1, name: "North Clinic", secret: R, had: null },
    it.ground,
  );
  const company: Company = {
    address: made.address,
    name: "North Clinic",
    usual: it.address,
    statement: made.statement,
  };
  return { ...it, made, place: { slot, company } };
}
async function keyStop(slot = "stop:2") {
  const own = "8".repeat(64);
  const signer = fakeSigner(own);
  const seat: Seat = { n: 5, name: "", short: "", what: "", signer };
  const { shelf } = memoryShelf({ [signer.address]: own });
  const made = await makeStop({ seat, ref, slot, round: 1, name: null, secret: R, had: null, shelf });
  const { address, statement } = made;
  return { slot, company: { address, name: null, usual: signer.address, statement } satisfies Company };
}
const usual = {
  slot: "stop:3",
  company: { address: fakeSigner("9".repeat(64)).address, name: "Pier 9" },
};

test("an address that a company and its passkey stand behind is good, and Stellar is asked about the passkey alone", async () => {
  const [first, second] = [await passkeyStop(), await keyStop()];
  const { own, owns } = ledger();
  expect(await vouch(ref, [usual, first.place, second], owns)).toEqual({ kind: "ok" });
  expect(own.asked).toEqual([{ ...first.own.passkey, address: first.address }]);
  // Usual addresses only: nobody is asked anything.
  expect(await vouch(ref, [usual], owns)).toEqual({ kind: "ok" });
  expect(await vouch("6f1c0a52-8a4c-4b8e-9c1e-2f0f6d8d2b11", [usual], owns)).toEqual({ kind: "ok" });
  expect(own.asked).toHaveLength(1);
});

test("whatever the page shows beside the address has to be what was signed", async () => {
  const { place } = await passkeyStop();
  const { company } = place;
  const other = await passkeyStop();
  const key = await keyStop("stop:1");
  const { own, owns } = ledger();
  const statement = company.statement!;
  for (const [slot, wrong] of [
    ["stop:1", { ...company, statement: undefined }],
    ["stop:1", { ...company, name: "South Clinic" }],
    ["stop:1", { ...company, name: null }],
    ["stop:1", { ...company, address: other.made.address }],
    ["stop:1", { ...company, usual: other.address }],
    ["stop:1", { ...company, usual: key.company.usual }],
    // Another stop's whole statement, that would check for itself.
    ["stop:1", { ...company, statement: other.made.statement }],
    ["stop:1", { ...company, statement: { ...statement, round: 2 } }],
    ["stop:1", { ...company, statement: { ...statement, byAddress: other.made.statement.byAddress } }],
    ["stop:2", company],
  ] as const)
    expect(await vouch(ref, [{ slot, company: wrong }], owns)).toEqual({ kind: "bad", company: wrong });
  expect(await vouch(`p${"0".repeat(32)}`, [place], owns)).toMatchObject({ kind: "bad" });
  expect(own.asked).toEqual([]);
});

test("the first place that is not good is the answer", async () => {
  const [one, two] = [await passkeyStop("stop:0"), await passkeyStop("stop:1")];
  const bad = { slot: "stop:2", company: { ...two.place.company, name: "Somebody else" } };
  const no = ledger("no");
  expect(await vouch(ref, [one.place, bad], no.owns)).toEqual({
    kind: "again",
    company: one.place.company,
  });
  expect(await vouch(ref, [bad, one.place], no.owns)).toEqual({ kind: "bad", company: bad.company });
});

test("a silent ledger is no no, and a code that did not load is no yes", async () => {
  const { place } = await passkeyStop();
  expect(await vouch(ref, [place], ledger("silent").owns)).toEqual({
    kind: "silent",
    company: place.company,
  });
  expect(await vouch(ref, [place], () => Promise.reject(Error("no code")))).toMatchObject({
    kind: "silent",
  });
});

test("a yes is remembered for 60 seconds, for exactly what it was said of", async () => {
  const it = await passkeyStop();
  const { own, owns } = ledger();
  const start = Date.now();
  setSystemTime(start);
  await vouch(ref, [it.place], owns);
  await vouch(ref, [it.place], owns);
  expect(own.asked).toHaveLength(1);
  // The passkey was removed since. Within the minute the old answer stands, and after it Stellar is asked again.
  own.answer = "no";
  setSystemTime(start + 59_000);
  expect(await vouch(ref, [it.place], owns)).toEqual({ kind: "ok" });
  // Every other value is looked at each time: a yes about the passkey says nothing of a name or of an address.
  const renamed = { ...it.place, company: { ...it.place.company, name: "South Clinic" } };
  expect(await vouch(ref, [renamed], owns)).toMatchObject({ kind: "bad" });
  setSystemTime(start + 60_001);
  expect(await vouch(ref, [it.place], owns)).toMatchObject({ kind: "again" });
  expect(own.asked).toHaveLength(2);
  // A no and a silence are asked again at once.
  own.answer = "silent";
  expect(await vouch(ref, [it.place], owns)).toMatchObject({ kind: "silent" });
  own.answer = "yes";
  expect(await vouch(ref, [it.place], owns)).toEqual({ kind: "ok" });
  expect(own.asked).toHaveLength(4);
  // Another passkey of the same company is another question.
  it.own.passkey = await it.enroll(1);
  const { signAgain } = await import("./stop");
  const statement = await signAgain(it.seat, { ref, slot: "stop:1" }, it.made.statement, it.ground);
  own.answer = "no";
  const again = { slot: "stop:1", company: { ...it.place.company, statement } };
  expect(await vouch(ref, [again], owns)).toMatchObject({ kind: "again" });
  expect(own.asked.at(-1)).toEqual({ ...it.own.passkey, address: it.address });
});
