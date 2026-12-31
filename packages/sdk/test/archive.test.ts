import { expect, test } from "bun:test";
import { reader } from "@steed/sdk";
import { archiveReceipt, checkArchive, parseArchive, ReceiptError } from "@steed/sdk/check";
import { testnetRpc } from "@steed/sdk/rpc";
import { fixture, pin } from "./fixture";

test("exports and imports exact links with bare-receipt fallback and no online assumptions", async () => {
  const first = fixture({ source: "contract" }).bundle;
  const current = fixture({ source: "contract", prior: true }).bundle;
  const archive = await archiveReceipt(current, async (id) => {
    expect(id).toBe(first.publicId);
    return first;
  });
  expect(archive).toEqual({ format: "steed-receipt-v1", receipt: current, history: [first] });
  expect(parseArchive(JSON.parse(JSON.stringify(archive)))).toEqual({
    receipt: current,
    history: [first],
  });
  expect(parseArchive(first)).toEqual({ receipt: first, history: [] });
  expect((await checkArchive(current, { pin })).economics).toBe("incomplete");
  expect(await checkArchive(archive, { pin })).toEqual({
    proof: "unavailable",
    ledger: "unavailable",
    economics: "valid",
    source: "pinned",
    freshness: "unknown",
  });
});

test("rejects unrelated, malformed, repeated, extraneous and unbounded records", async () => {
  const first = fixture({ source: "contract" }).bundle;
  const current = fixture({ source: "contract", prior: true }).bundle;
  const archive = await archiveReceipt(current, async () => first);
  for (const copy of [
    { ...archive, format: "steed-receipt-v2" },
    { ...archive, witness: [] },
    { ...archive, history: [] },
    { ...archive, history: [current] },
    { ...archive, history: [fixture().bundle] },
    { ...archive, history: [{ ...first, keyHash: pin.mission.keyHash }] },
    { ...archive, history: [{ ...first, privatePayload: {} }] },
    { ...archive, history: Array(5).fill(first) },
    { ...archive, receipt: { ...current, revision: 6 } },
    { ...archive, receipt: { ...current, delta: "1" } },
    { ...archive, receipt: { ...current, publicId: first.publicId } },
    {
      ...archive,
      receipt: { ...current, confirmed: { ...current.confirmed, hash: first.confirmed!.hash } },
    },
  ])
    expect(() => parseArchive(copy)).toThrow(ReceiptError);
  let reads = 0;
  await expect(
    archiveReceipt(current, async () => {
      reads++;
      return current;
    }),
  ).rejects.toThrow(ReceiptError);
  expect(reads).toBe(1);
});

test("flight refund carries earlier evidence and checks both actual transaction references", async () => {
  const first = fixture({ historical: true });
  const last = fixture({ prior: true, close: true });
  const archive = await archiveReceipt(last.bundle, async () => first.bundle);
  const verified: number[] = [];
  const opts = {
    pin,
    settlement: async (r: typeof first.bundle) => {
      verified.push(r.revision);
      return testnetRpc(r.revision === 1 ? first.reader : last.reader, pin).settlement(r, pin);
    },
  };
  expect(await checkArchive(archive, opts)).toEqual({
    proof: "unavailable",
    ledger: "confirmed",
    source: "pinned",
    economics: "valid",
    freshness: "latest",
  });
  expect(verified).toEqual([2, 1]);
  const wrongContext = structuredClone(archive);
  wrongContext.receipt.context = "0".repeat(64);
  expect(() => parseArchive(wrongContext)).toThrow(ReceiptError);
  archive.history[0]!.confirmed!.hash = "11".repeat(32);
  expect((await checkArchive(archive, opts)).ledger).toBe("mismatch");
});

test("the weakest link sets the ledger result, and any mismatch overrides the rest", async () => {
  const first = fixture({ source: "contract" }).bundle;
  const current = fixture({ source: "contract", prior: true }).bundle;
  const archive = await archiveReceipt(current, async () => first);
  type Status = "confirmed" | "recorded" | "unavailable" | "mismatch";
  const check = async (head: Status, prior: Status, latest = 2) => {
    const { ledger, freshness } = await checkArchive(archive, {
      pin,
      settlement: async (r) => {
        const result = r.revision === 2 ? head : prior;
        return result === "confirmed" || result === "recorded" ? { result, latest } : { result };
      },
    });
    return [ledger, freshness];
  };
  expect(await check("confirmed", "confirmed")).toEqual(["confirmed", "latest"]);
  for (const [head, prior] of [
    ["confirmed", "recorded"],
    ["recorded", "confirmed"],
    ["recorded", "recorded"],
  ] as const) {
    expect(await check(head, prior)).toEqual(["recorded", "latest"]);
    expect(await check(head, prior, 3)).toEqual(["recorded", "historical"]);
    expect(await check(head, prior, 1)).toEqual(["mismatch", "unknown"]);
  }
  for (const [head, prior] of [
    ["recorded", "unavailable"],
    ["unavailable", "recorded"],
    ["confirmed", "unavailable"],
  ] as const)
    expect(await check(head, prior)).toEqual(["unavailable", "unknown"]);
  for (const other of ["confirmed", "recorded", "unavailable"] as const) {
    expect(await check(other, "mismatch")).toEqual(["mismatch", "unknown"]);
    expect(await check("mismatch", other)).toEqual(["mismatch", "unknown"]);
  }
});

test("an unauthenticated public reader fetches only the two allowed bundle paths", async () => {
  const first = fixture({ source: "observer" }).bundle;
  const current = fixture({ source: "observer", prior: true }).bundle;
  const calls: string[] = [];
  const api = reader("https://example.test", async (url, options) => {
    calls.push(url);
    expect(options.credentials).toBe("omit");
    expect(options.redirect).toBe("error");
    expect(options.cache).toBe("no-store");
    return Response.json(calls.length === 1 ? current : first);
  });
  const archive = await api.archive(current.publicId);
  expect(archive.history).toEqual([first]);
  expect(calls).toEqual(
    [current, first].map((r) => `https://example.test/api/v1/public/receipts/${r.publicId}/bundle`),
  );
  await expect(api.receipt("../bad")).rejects.toThrow();
  await expect(api.deployment("..")).rejects.toThrow();
  expect(calls).toHaveLength(2);
});

test("public reads bound streamed response sizes and avoid leaking remote errors", async () => {
  const { bundle } = fixture();
  const oversized = reader(
    "https://example.test",
    async () => new Response(" ".repeat(65_536) + JSON.stringify(bundle)),
  );
  await expect(oversized.receipt(bundle.publicId)).rejects.toMatchObject({ code: "INVALID_RECEIPT" });
  const unavailable = reader("https://example.test", async () => {
    throw Error("provider detail");
  });
  await expect(unavailable.receipt(bundle.publicId)).rejects.toMatchObject({
    code: "NETWORK_UNAVAILABLE",
  });
  const mismatched = reader("https://example.test", async () => Response.json(pin));
  await expect(mismatched.deployment("different")).rejects.toMatchObject({
    code: "DEPLOYMENT_MISMATCH",
  });
  expect(await mismatched.deployment(pin.epoch)).toEqual(pin);
  expect(() => reader("http://example.test")).toThrow();
});
