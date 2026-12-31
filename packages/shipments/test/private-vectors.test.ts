// The vectors, worked out a second time with Node's own HKDF, SHA-256 and AES-GCM and with none of Steed's code. If a
// change to a key or a box went into the code and the vectors alike, this still finds it.
import { expect, test } from "bun:test";
import { createCipheriv, createDecipheriv, createHash, hkdfSync } from "node:crypto";
import { openBox, sealBox } from "@steed/sdk/private";
import vectors from "../../sdk/test/fixtures/private-vectors.json";

const derive = (secret: string, label: string) =>
  Buffer.from(
    hkdfSync("sha256", Buffer.from(secret, "hex"), new Uint8Array(0), `steed/private/1/${label}`, 32),
  ).toString("hex");
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const { order, seat, result, device, box } = vectors;

test("every key of an order comes from its one secret, by RFC 5869", () => {
  expect(derive(order.R, "full")).toBe(order.F);
  expect(`p${derive(order.F, "ref").slice(0, 32)}`).toBe(order.ref);
  expect(derive(order.R, `seat/${seat.slot}/${seat.round}`)).toBe(seat.S);
  expect(derive(order.R, "result")).toBe(result.Q);
  for (const [secret, of] of [
    [order.F, order],
    [seat.S, seat],
    [result.Q, result],
  ] as const) {
    expect(derive(secret, "token")).toBe(of.token);
    // The server keeps the digest of the 64 characters that a reader sends.
    expect(sha(of.token)).toBe(of.tokenDigest);
    expect(derive(secret, "page")).toBe(of.pageKey);
  }
  expect(derive(seat.S, "reply")).toBe(seat.replyKey);
  expect(derive(order.F, "report/1/0")).toBe(order.reportKey_1_0);
  expect(derive(device.answer, "mark").slice(0, 16)).toBe(device.mark);
  expect(derive(device.answer, "kept")).toBe(device.kept);
  expect(sha(`steed/prf/1\n${device.label}`)).toBe(device.input);
});

test("a box is one byte, twelve random ones and AES-256-GCM over padded JSON", async () => {
  const [key, aad] = [Buffer.from(seat.pageKey, "hex"), Buffer.from(`steed/box/1\n${box.about}`)];
  const cipher = createCipheriv("aes-256-gcm", key, Buffer.from(box.iv, "hex")).setAAD(aad);
  const text = Buffer.from(JSON.stringify(box.value));
  const padded = Buffer.concat([text, Buffer.alloc(1024 - text.length, " ")]);
  const locked = Buffer.concat([
    Buffer.from([1]),
    Buffer.from(box.iv, "hex"),
    cipher.update(padded),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  expect(locked.toString("base64url")).toBe(box.box);
  // What Steed locks, Node opens, and the other way round.
  const fresh = Buffer.from(await sealBox(seat.pageKey, box.about, { v: 1, text: "Zoë" }), "base64url");
  const open = createDecipheriv("aes-256-gcm", key, fresh.subarray(1, 13)).setAAD(aad);
  open.setAuthTag(fresh.subarray(-16));
  const plain = Buffer.concat([open.update(fresh.subarray(13, -16)), open.final()]);
  expect(JSON.parse(plain.toString())).toEqual({ v: 1, text: "Zoë" });
  expect(await openBox(seat.pageKey, box.about, box.box)).toEqual(box.value);
});

test("no two boxes are alike, and one changed character opens none", async () => {
  const twice = await Promise.all([1, 2].map(() => sealBox(seat.pageKey, box.about, box.value)));
  expect(twice[0]).not.toBe(twice[1]);
  for (let at = 0; at < box.box.length; at += 41) {
    const changed = `${box.box.slice(0, at)}${box.box[at] === "A" ? "B" : "A"}${box.box.slice(at + 1)}`;
    expect([at, await openBox(seat.pageKey, box.about, changed)]).toEqual([at, null]);
  }
});
