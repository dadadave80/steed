// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { type ReportFields, reportText } from "../src/shipment.ts";
import { packStatement, readStatement, reportSigner, statementChallenge } from "../src/statement.ts";

const url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const sha = (bytes: Uint8Array | string) =>
  new Uint8Array(new Bun.CryptoHasher("sha256").update(bytes).digest());
const company = StrKey.encodeContract(Buffer.alloc(32, 7));
const fields: ReportFields = {
  waybill: "ab".repeat(32),
  stop: company,
  role: "receiver",
  expected: 400,
  counted: 380,
  condition: "opened",
  note: "0".repeat(64),
  time: 1_800_000_000,
};
const text = reportText(fields);
const curve = { name: "ECDSA", namedCurve: "P-256" };
const pair = (await crypto.subtle.generateKey(curve, true, ["sign", "verify"])) as CryptoKeyPair;
const publicKey = url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
const credentialId = url(new Uint8Array(32).fill(9));

const packed = (parts: unknown) => `p1.${Buffer.from(JSON.stringify(parts)).toString("base64url")}`;
type Change = {
  words?: string;
  client?: object;
  site?: string;
  flags?: number;
  key?: string;
  ruleId?: number;
  swap?: Record<string, string>;
};
/** A device's answer for a report, packed as the app packs it. */
async function signed(change: Change = {}) {
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: "webauthn.get",
      challenge: url(await statementChallenge(change.words ?? text)),
      origin: "https://steed.example",
      crossOrigin: false,
      ...change.client,
    }),
  );
  const data = Buffer.concat([
    sha(change.site ?? "steed.example"),
    Buffer.of(change.flags ?? 5),
    Buffer.alloc(4),
  ]);
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      pair.privateKey,
      Buffer.concat([data, sha(clientDataJSON)]),
    ),
  );
  const parts = {
    credentialId,
    publicKey: change.key ?? publicKey,
    ruleId: change.ruleId ?? 0,
    authenticatorData: url(data),
    clientDataJSON: url(clientDataJSON),
    signature: url(signature),
  };
  return packed({ ...parts, ...change.swap });
}

test("a passkey's report says which passkey signed it, and by which rule of the account", async () => {
  const given = await signed({ ruleId: 2 });
  expect(given).toMatch(/^p1\.[\w-]{400,3000}$/);
  const proof = { credentialId, publicKey, ruleId: 2 };
  expect(await readStatement(text, given)).toEqual(proof);
  expect(await reportSigner(text, given)).toEqual(proof);
});

test("one letter changed, another company and another passkey are not signed by it", async () => {
  const given = await signed();
  const stranger = StrKey.encodeContract(Buffer.alloc(32, 8));
  for (const other of [
    text.replace("Counted 380", "Counted 400"),
    text.replace(company, stranger),
    `${text}\n`,
    "",
  ])
    expect(await readStatement(other, given)).toBeNull();
  const another = (await crypto.subtle.generateKey(curve, true, ["sign", "verify"])) as CryptoKeyPair;
  const key = url(new Uint8Array(await crypto.subtle.exportKey("raw", another.publicKey)));
  expect(await readStatement(text, await signed({ key }))).toBeNull();
});

test("an answer to anything else than this report is refused", async () => {
  const bad: [string, Change][] = [
    // A sign-in's challenge, and a payment's: neither starts with the report's own words.
    ["a raw hash of the words", { client: { challenge: url(sha(text)) } }],
    ["a sign-in", { client: { challenge: url(sha(`steed/passkey/login/1\n${text}`)) } }],
    ["a new passkey", { client: { type: "webauthn.create" } }],
    ["a page inside another site", { client: { crossOrigin: true } }],
    ["another site", { site: "evil.example" }],
    ["no site", { client: { origin: "nowhere" } }],
    ["nobody there", { flags: 4 }],
    ["nobody checked", { flags: 1 }],
    ["a rule that is none", { ruleId: -1 }],
    ["half a rule", { ruleId: 0.5 }],
    ["a short key", { key: publicKey.slice(0, 40) }],
    ["a signature cut short", { swap: { signature: "AAAA" } }],
    ["no passkey", { swap: { credentialId: "" } }],
    ["padding", { swap: { credentialId: `${credentialId}=` } }],
  ];
  for (const [what, change] of bad)
    expect(await readStatement(text, await signed(change)), what).toBeNull();
  const good = await signed();
  const json = JSON.parse(Buffer.from(good.slice(3), "base64url").toString());
  expect(packStatement({ ...json, signature: Buffer.from(json.signature, "base64url") })).toBe(good);
  for (const other of [
    packed({ ...json, more: 1 }),
    packed(Object.fromEntries(Object.entries(json).reverse())),
    packed(null),
    `p2.${good.slice(3)}`,
    good.slice(3),
    `${good}A`,
    "p1.",
    "",
    `p1.${"A".repeat(500)}`,
    `p1.${"A".repeat(3001)}`,
  ])
    expect(await readStatement(text, other)).toBeNull();
});

test("an ordinary company's report is signed as before, and neither kind stands in for the other", async () => {
  const key = Keypair.random();
  const own = reportText({ ...fields, stop: key.publicKey() });
  const signature = Buffer.from(key.signMessage(own)).toString("base64");
  expect(await reportSigner(own, signature)).toBe("key");
  expect(await reportSigner(own.replace("380", "381"), signature)).toBeNull();
  expect(await reportSigner(own, await signed({ words: own }))).toBeNull();
  expect(await reportSigner(text, signature)).toBeNull();
  // A good signature under text that is no report.
  expect(
    await reportSigner("hello", Buffer.from(key.signMessage("hello")).toString("base64")),
  ).toBeNull();
  for (const broken of ["", "x", "AAAA"]) expect(await reportSigner(own, broken)).toBeNull();
});
