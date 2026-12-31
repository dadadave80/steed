// What stands between a private order's page and a signature: the company behind an address, as it signed for it itself.
// The passkey is made here, with the browser's own cryptography. Nothing of it is a stand-in but the device.
import { afterEach, expect, setSystemTime, test } from "bun:test";
import type { Company } from "@steed/sdk/shipment-wire";
import { packStatement, statementChallenge } from "@steed/sdk/statement";
import { STOP_ADDRESS_TAG, stopAddressText } from "@steed/sdk/stop-address";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { vouch } from "./vouch";

afterEach(() => void setSystemTime());
const ref = `p${"1a".repeat(16)}`;
const url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const sha = (bytes: Uint8Array | string) =>
  new Uint8Array(new Bun.CryptoHasher("sha256").update(bytes).digest());

type Owner = { credentialId: string; publicKey: string; ruleId: number; address: string };
/** What Stellar says of a passkey, and what it was asked. */
function ledger(answer: "yes" | "no" | "silent" = "yes") {
  const own = { answer, asked: [] as Owner[] };
  return {
    own,
    owns: async (owner: Owner) => {
      own.asked.push(owner);
      return own.answer;
    },
  };
}
const anybody = () => StrKey.encodeContract(Buffer.from(crypto.getRandomValues(new Uint8Array(32))));
/** A company and one passkey of it. ruleId is the rule on its account that the passkey signs under. */
async function clinic(usual = anybody(), ruleId = 1) {
  const curve = { name: "ECDSA", namedCurve: "P-256" };
  const pair = (await crypto.subtle.generateKey(curve, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  const passkey = { credentialId: url(crypto.getRandomValues(new Uint8Array(32))), publicKey, ruleId };
  /** An address made for the order, with what the company and that address signed about it. flags 5: a person was there. */
  async function stands(slot: string, name: string | null = "North Clinic", flags = 5) {
    const made = Keypair.random();
    const said = { round: 1, address: made.publicKey(), company: usual, name };
    const text = stopAddressText({ ref, slot }, said);
    const client = Buffer.from(
      JSON.stringify({
        type: "webauthn.get",
        challenge: url(await statementChallenge(text, STOP_ADDRESS_TAG)),
        origin: "https://steed.example",
        crossOrigin: false,
      }),
    );
    const data = Buffer.concat([sha("steed.example"), Buffer.of(flags), Buffer.alloc(4)]);
    const hash = { name: "ECDSA", hash: "SHA-256" };
    const signature = new Uint8Array(
      await crypto.subtle.sign(hash, pair.privateKey, Buffer.concat([data, sha(client)])),
    );
    const parts = { authenticatorData: url(data), clientDataJSON: url(client), signature };
    const statement = {
      ...said,
      byCompany: packStatement({ ...passkey, ...parts }),
      byAddress: Buffer.from(made.signMessage(text)).toString("base64"),
    };
    const company: Company = { address: made.publicKey(), name, usual, statement };
    return { slot, company };
  }
  return { usual, passkey, stands };
}
const plain = {
  slot: "stop:3",
  company: { address: Keypair.random().publicKey(), name: "Pier 9 Cold Store" },
};

test("an address is good when its company and it signed for each other and the passkey still opens the company", async () => {
  const north = await clinic();
  const { own, owns } = ledger();
  const place = await north.stands("stop:1");
  expect(await vouch(ref, [plain, place], owns)).toEqual({ kind: "ok" });
  expect(own.asked).toEqual([{ ...north.passkey, address: north.usual }]);
  // A company that uses its usual address is what it is. Nobody is asked about it.
  expect(await vouch(ref, [plain], owns)).toEqual({ kind: "ok" });
  expect(own.asked).toHaveLength(1);
});

test("one value beside the address that is not the signed one, and the place does not check", async () => {
  const [north, south] = [await clinic(), await clinic()];
  const { own, owns } = ledger();
  const { company } = await north.stands("stop:1");
  const other = (await south.stands("stop:1")).company;
  const { statement } = company;
  if (!statement || !other.statement) throw Error("Both signed");
  const wrong: [string, Company][] = [
    ["stop:1", { ...company, statement: undefined }],
    ["stop:1", { ...company, name: "South Clinic" }],
    ["stop:1", { ...company, name: null }],
    ["stop:1", { ...company, address: other.address }],
    ["stop:1", { ...company, usual: south.usual }],
    // Another company's whole statement, which would check for itself.
    ["stop:1", { ...company, statement: other.statement }],
    // Both the page and the statement are changed, so only the signatures can tell.
    ["stop:1", { ...company, name: "South", statement: { ...statement, name: "South" } }],
    ["stop:1", { ...company, usual: south.usual, statement: { ...statement, company: south.usual } }],
    [
      "stop:1",
      { ...company, address: other.address, statement: { ...statement, address: other.address } },
    ],
    ["stop:1", { ...company, statement: { ...statement, round: 2 } }],
    ["stop:1", { ...company, statement: { ...statement, byAddress: other.statement.byAddress } }],
    ["stop:1", { ...company, statement: { ...statement, byCompany: other.statement.byCompany } }],
    ["stop:2", company],
    ["carrier:1", company],
    // The device did not check that a person was there.
    ["stop:1", (await north.stands("stop:1", "North Clinic", 1)).company],
  ];
  for (const [n, [slot, company]] of wrong.entries())
    expect([n, await vouch(ref, [{ slot, company }], owns)]).toEqual([n, { kind: "bad", company }]);
  expect(await vouch(`p${"0".repeat(32)}`, [{ slot: "stop:1", company }], owns)).toEqual({
    kind: "bad",
    company,
  });
  expect(own.asked).toEqual([]);
});

test("a passkey that was removed, a silent ledger and code that did not load are three answers, and none is a yes", async () => {
  const north = await clinic();
  const place = await north.stands("stop:1");
  const { company } = place;
  expect(await vouch(ref, [place], ledger("no").owns)).toEqual({ kind: "again", company });
  expect(await vouch(ref, [place], ledger("silent").owns)).toEqual({ kind: "silent", company });
  const broken = () => Promise.reject(Error("The code did not load"));
  expect(await vouch(ref, [place], broken)).toEqual({ kind: "silent", company });
  // Of several places the first one that is not good is the answer.
  const bad = { slot: "stop:2", company: { ...company, name: "Somebody else" } };
  expect(await vouch(ref, [plain, place, bad], ledger("no").owns)).toEqual({ kind: "again", company });
  expect(await vouch(ref, [bad, place], ledger("no").owns)).toEqual({
    kind: "bad",
    company: bad.company,
  });
});

test("a yes counts for 60 seconds, for that passkey of that company and for nothing else", async () => {
  const north = await clinic();
  const place = await north.stands("stop:1");
  const { own, owns } = ledger();
  const start = Date.now();
  setSystemTime(start);
  await vouch(ref, [place], owns);
  own.answer = "no";
  setSystemTime(start + 59_000);
  expect(await vouch(ref, [place], owns)).toEqual({ kind: "ok" });
  expect(own.asked).toHaveLength(1);
  // Within that minute every other value is still looked at.
  const renamed = { ...place, company: { ...place.company, name: "South Clinic" } };
  expect((await vouch(ref, [renamed], owns)).kind).toBe("bad");
  // Another address of that company with the same passkey is the same question. Another passkey of it is not, and
  // neither is another company.
  expect((await vouch(ref, [await north.stands("stop:1")], owns)).kind).toBe("ok");
  expect(own.asked).toHaveLength(1);
  const [second, south] = [await clinic(north.usual, 2), await clinic()];
  expect((await vouch(ref, [await second.stands("stop:1")], owns)).kind).toBe("again");
  expect((await vouch(ref, [await south.stands("stop:1")], owns)).kind).toBe("again");
  expect(own.asked).toHaveLength(3);
  setSystemTime(start + 60_001);
  expect((await vouch(ref, [place], owns)).kind).toBe("again");
  expect(own.asked).toHaveLength(4);
  // A no is not kept. The next press asks again.
  own.answer = "yes";
  expect((await vouch(ref, [place], owns)).kind).toBe("ok");
  // A clock that was set back does not make an old yes a new one.
  own.answer = "no";
  setSystemTime(start - 60_000);
  expect((await vouch(ref, [place], owns)).kind).toBe("again");
});
