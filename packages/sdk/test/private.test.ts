import { expect, test } from "bun:test";
import { rawDigest } from "@steed/schema";
import { Keypair } from "@stellar/stellar-sdk";
import {
  boxLength,
  browserAnswer,
  deviceKeys,
  isRef,
  linkPart,
  openBox,
  orderKey,
  pageKey,
  prfInput,
  readPart,
  refOf,
  replyKey,
  reportKey,
  resultSecret,
  STEPS,
  sealBox,
  seatSecret,
  TooLong,
  tokenDigest,
  tokenOf,
} from "../src/private";
import { carrierSeed, decodeLink, encodeLink, loggerSeed, orderHash, shipmentId } from "../src/shipment";
import { readStatement, statementChallenge } from "../src/statement";
import {
  checkStatement,
  heldText,
  isHeld,
  plainName,
  plainText,
  STOP_ADDRESS_TAG,
  stopAddressText,
} from "../src/stop-address";
import v from "./fixtures/private-vectors.json";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const { R, F, ref } = v.order;
const { S, slot } = v.seat;

test("every secret comes from the order's one secret, as in the vectors", () => {
  expect(orderKey(R)).toBe(F);
  expect(refOf(F)).toBe(ref);
  expect(isRef(ref)).toBe(true);
  expect([tokenOf(F), tokenDigest(F), pageKey(F), reportKey(F, 1, 0)]).toEqual([
    v.order.token,
    v.order.tokenDigest,
    v.order.pageKey,
    v.order.reportKey_1_0,
  ]);
  expect(seatSecret(R, slot, v.seat.round)).toBe(S);
  expect([tokenOf(S), tokenDigest(S), pageKey(S), replyKey(S)]).toEqual([
    v.seat.token,
    v.seat.tokenDigest,
    v.seat.pageKey,
    v.seat.replyKey,
  ]);
  const Q = resultSecret(R);
  expect([Q, tokenOf(Q), tokenDigest(Q), pageKey(Q)]).toEqual([
    v.result.Q,
    v.result.token,
    v.result.tokenDigest,
    v.result.pageKey,
  ]);
  expect([linkPart("i2", S), linkPart("r1", Q)]).toEqual([v.seat.fragment, v.result.fragment]);
  expect([readPart("i2", v.seat.fragment), readPart("r1", v.seat.fragment)]).toEqual([S, null]);
  const { label, answer, mark, kept } = v.device;
  expect(hex(prfInput(label))).toBe(v.device.input);
  expect(deviceKeys(answer)).toEqual({ mark, kept });
  expect(browserAnswer(v.device.browserCompanySecret, label)).toBe(v.device.browserAnswer);
});

test("a result link leads to no other key of the order, also when it is worked on with every way there is", async () => {
  const Q = resultSecret(R);
  const ways = [
    ...[orderKey, resultSecret, pageKey, replyKey, tokenOf, tokenDigest],
    ...[(key: string) => reportKey(key, 1, 0), (key: string) => seatSecret(key, slot, v.seat.round)],
  ];
  // Everything that one or two steps from the link give.
  const first = ways.map((way) => way(Q));
  const known = new Set([Q, ...first, ...first.flatMap((key) => ways.map((way) => way(key)))]);
  expect(known.size).toBe(1 + ways.length + ways.length ** 2);
  const others = [R, F, S, ...[F, S].flatMap((key) => ways.map((way) => way(key)))];
  expect(others.filter((key) => known.has(key))).toEqual([]);
  expect([...known].map(refOf)).not.toContain(ref);
  const full = await sealBox(pageKey(F), "full", { goods: "all of it" });
  for (const key of known) expect(await openBox(key, "full", full)).toBeNull();
});

test("a box opens only with its key, at its place and whole", async () => {
  const { about, value, iv, box } = v.box;
  const key = pageKey(S);
  expect(await sealBox(key, about, value, Uint8Array.from(Buffer.from(iv, "hex")))).toBe(box);
  expect(await openBox(key, about, box)).toEqual(value);
  const changed = `${box.slice(0, 40)}${box[40] === "A" ? "B" : "A"}${box.slice(41)}`;
  for (const [with_, at, given] of [
    [replyKey(S), about, box],
    [key, about.replace(/1$/, "2"), box],
    [key, about.replace("stop:3", "stop:2"), box],
    [key, about, changed],
    [key, about, `Ag${box.slice(2)}`],
    [key, about, box.slice(0, -4)],
    [key, about, "not a box"],
  ] as const)
    expect(await openBox(with_, at, given)).toBeNull();
  for (const [steps, length] of Object.entries(v.lengths)) expect(boxLength(Number(steps))).toBe(length);
  expect((await sealBox(R, "report|x", {})).length).toBe(boxLength(STEPS.report));
  expect((await sealBox(R, "kept|x", {})).length).toBe(boxLength(1));
  expect((await sealBox(R, "seat|x", { t: "x".repeat(1024) })).length).toBe(boxLength(2));
  expect(sealBox(R, "kept|x", { t: "x".repeat(1024) })).rejects.toThrow(TooLong);
});

test("a logger's seed is another one for another carrier and another try", () => {
  const l = v.logger;
  const publicOf = (seed: string) =>
    hex(Keypair.fromRawEd25519Seed(rawDigest(seed) as Buffer).rawPublicKey());
  expect(carrierSeed(R, l.index, l.attempt, l.carrierG)).toBe(l.seedG);
  expect(carrierSeed(R, l.index, l.attempt, l.carrierC)).toBe(l.seedC);
  expect([publicOf(l.seedG), publicOf(l.seedC)]).toEqual([l.publicG, l.publicC]);
  expect(loggerSeed(R, l.index, l.attempt)).toBe(l.rule1Seed);
  const all = [
    l.seedG,
    l.seedC,
    l.rule1Seed,
    carrierSeed(R, 1, 1, l.carrierG),
    carrierSeed(R, 2, 0, l.carrierG),
  ];
  expect(new Set(all).size).toBe(all.length);
});

test("a statement checks for its own order and place, and for nothing else", async () => {
  const s = v.stopAddress;
  const at = { ref, slot };
  expect(stopAddressText(at, s.byKey)).toBe(s.textByKey);
  expect(stopAddressText(at, s.byPasskey)).toBe(s.textByPasskey);
  expect(hex(new Uint8Array(await statementChallenge(s.textByPasskey, STOP_ADDRESS_TAG)))).toBe(
    s.challengeByPasskey,
  );
  expect(await checkStatement(at, s.byKey)).toBe("key");
  expect(await checkStatement(at, s.byPasskey)).toMatchObject({ ruleId: 0 });
  // The same device answer is no report.
  expect(await readStatement(s.textByPasskey, s.byPasskey.byCompany)).toBeNull();
  for (const one of [s.byKey, s.byPasskey]) {
    expect(await checkStatement({ ref: `p${"0".repeat(32)}`, slot }, one)).toBeNull();
    expect(await checkStatement({ ref, slot: "stop:2" }, one)).toBeNull();
    expect(await checkStatement(at, one, v.logger.carrierC)).toBeNull();
    for (const change of [
      { round: 2 },
      { company: v.logger.carrierG },
      { name: "South Clinic" },
      { name: null },
      { name: "North\nClinic" },
      { name: "North \u202eClinic" },
      { address: v.logger.carrierG },
      { byCompany: one.byAddress },
      { byAddress: one.byCompany },
    ])
      expect(await checkStatement(at, { ...one, ...change })).toBeNull();
  }
  expect([plainName(" Zoë & Söhne "), plainName("-"), plainName("a\u2028b")]).toEqual([
    "Zoë & Söhne",
    null,
    null,
  ]);
});

test("an address says for one company at one place that this company has its key, and for nothing else", () => {
  const [key, other] = [Keypair.random(), Keypair.random()];
  const at = { ref, slot };
  const words = { round: 1, company: v.logger.carrierG, address: key.publicKey() };
  const sign = (by: Keypair, text: string) => Buffer.from(by.signMessage(text)).toString("base64");
  const held = sign(key, heldText(at, words));
  expect(isHeld(at, words, held)).toBe(true);
  expect(isHeld({ ref: `p${"0".repeat(32)}`, slot }, words, held)).toBe(false);
  expect(isHeld({ ref, slot: "stop:2" }, words, held)).toBe(false);
  for (const change of [{ round: 2 }, { company: v.logger.carrierC }, { address: other.publicKey() }])
    expect(isHeld(at, { ...words, ...change }, held)).toBe(false);
  // Another key, no signature at all, and the one under the statement, which the server never sees.
  const statement = sign(key, stopAddressText(at, { ...words, name: null }));
  for (const wrong of [sign(other, heldText(at, words)), "", undefined, statement])
    expect(isHeld(at, words, wrong)).toBe(false);
});

test("what somebody typed holds no sign that turns the words round it or starts a line unseen", () => {
  expect(plainText("Kiln\u202E Hill\u2066\u200F")).toBe("Kiln Hill");
  expect(plainText("Kiln\tHill\r\nHub\u2028\u200B")).toBe("Kiln Hill  Hub ");
  expect(plainText("one\ntwo\tthree\u202E", true)).toBe("one\ntwo three");
  // Letters, joiners, emoji and text that runs from the right by itself are nobody's trick.
  for (const text of ["Zoë & Söhne", "می‌خواهم", "👩‍🔬 دواء", "क्‍ष", "2 – 8 °C"])
    expect(plainText(text)).toBe(text);
});

test("a private order's full link says that it is one", () => {
  const l = v.link;
  expect(orderHash(new TextEncoder().encode(l.orderText))).toBe(l.orderHash);
  const link = {
    contract: v.stopAddress.contract,
    key: F,
    sponsor: l.sponsor,
    origin: l.origin,
    destination: l.destination,
    orderHash: l.orderHash,
    waybillIds: l.waybillIds,
  };
  expect(shipmentId(link)).toBe(l.shipmentId);
  expect(encodeLink({ ...link, private: true })).toBe(l.fragment);
  expect(decodeLink(l.fragment)).toEqual({ ...link, private: true });
  expect(decodeLink(l.fragment.replace("s3.", "s2."))).toEqual({ fault: "version" });
  expect(decodeLink(l.fragment.replace("s3.", "s4."))).toEqual({ fault: "version" });
});
