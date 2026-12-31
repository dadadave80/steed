import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { verifyProof } from "@steed/prover/engine";
import type { ProofBundle } from "@steed/prover/signals";
import type { Chain, Waybill, WaybillTerms } from "@steed/sdk/waybill-types";
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EXAMPLE_RECEIPT, EXAMPLE_RECEIPTS, RELEASE } from "../../lib/ship/release";
import { SIMULATED } from "../../lib/ship/words";
import { checkLimit, checkLinkedProof, ReceiptPaper, type ReceiptView, readReceipt } from "./receipt";
import {
  decodeReceiptLink,
  encodeReceiptLink,
  type LinkedProof,
  lookUp,
  type Seen,
} from "./receipt-link";

// The contract's own proof fixtures: real proofs about one 80 XLM waybill, one sealed and cold and one not.
type Case = Record<"id" | "root" | "signature" | "binding" | "a" | "b" | "c", string> & {
  first: number;
  step: number;
  cold: boolean;
};
const root = `${import.meta.dir}/../../../..`;
const fixtures = (await Bun.file(`${root}/contracts/waybill/fixtures/proofs.json`).json()) as {
  core: string;
  terms: string;
  cases: Record<"cold" | "warm" | "made_up", Case>;
};
const key = await Bun.file(`${root}/circuits/release/mission.vk.json`).json();
const real = (bundle: ProofBundle) => verifyProof(bundle, key);

const digits = (raw: Uint8Array) => Array.from(raw, (b) => b.toString(16).padStart(2, "0")).join("");
const native = scValToNative(xdr.ScVal.fromXDR(fixtures.terms, "hex"));
const terms: WaybillTerms = { ...native, nonce: digits(native.nonce), logger: digits(native.logger) };
const { cold, warm, made_up } = fixtures.cases;
const id = cold.id;
const picked = cold.first;
const delivered = picked + (cold.step * 15) / 1000;
const base: Waybill = {
  id,
  terms,
  state: "Delivered",
  picked_at: picked,
  delivered_at: delivered,
  closed_at: 0,
  root: null,
};
const closed = delivered + 30;
const coldBox: Waybill = { ...base, state: "Cold", closed_at: closed, root: cold.root };
const warmBox: Waybill = { ...base, state: "Warm", closed_at: closed, root: warm.root };
const lapsed = delivered + terms.prove_secs;
const unproven: Waybill = { ...base, state: "Refunded", closed_at: lapsed + 5 };

const linked = (c: Case): LinkedProof => ({
  proof: c.a + c.b + c.c,
  binding: c.binding,
  signature: c.signature,
});
const chain = (waybill: Waybill | null, at = closed + 60): Pick<Chain, "read" | "time"> => ({
  read: async () => ({ kind: "ok", value: [waybill] }),
  time: async () => ({ kind: "ok", value: { ledger: 1, at } }),
});
const silent = async () => ({ kind: "silent", why: "down" }) as const;

async function receipt(waybill: Waybill, fragment = "", at?: number): Promise<ReceiptView> {
  const link = decodeReceiptLink(fragment);
  return {
    id,
    reading: await readReceipt(id, chain(waybill, at), fixtures.core),
    link,
    proof:
      link.proof && link.proof !== "damaged"
        ? await checkLinkedProof(waybill, link.proof, real)
        : "checking",
    limit: await checkLimit(),
    seen: null,
  };
}
const page = (view: ReceiptView) =>
  renderToStaticMarkup(createElement(ReceiptPaper, { view }))
    .replaceAll(/<[^>]+>/g, "\n")
    .replaceAll("&#x27;", "'")
    .replaceAll(/\s*\n\s*/g, "\n");
/** One claim as [verdict, reason]. */
const claim = (html: string, name: string) => html.split(`\n${name}\n`)[1]?.split("\n").slice(0, 2);
const link = (c: Case) => `#${encodeReceiptLink({ proof: linked(c), hashes: ["ab".repeat(32)] })}`;

const fetched: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request) => {
    fetched.push(input instanceof Request ? input.url : String(input));
    throw Error("No network in this test");
  },
  { preconnect: realFetch.preconnect },
);
afterEach(() => {
  expect(fetched).toEqual([]);
});

test("a sealed and cold trip holds four claims, and nobody can check the logger", async () => {
  const html = page(await receipt(coldBox, link(cold)));
  expect(html).toContain("All 80 XLM went\nto the carrier.");
  expect(html).toContain(
    "The logger's record shows the seal closed and 2 to 8\u00a0°C in all 16 readings, so the bonus of 20 was paid too.",
  );
  expect(html).toContain("to the carrier. Proven sealed and cold.");
  expect(claim(html, "This waybill is on Stellar")).toEqual([
    "Holds",
    `The contract holds waybill BA86, closed on 15 January 2027 at 08:47 UTC. The id matches the terms the shipper signed.`,
  ]);
  expect(claim(html, "The money adds up")).toEqual([
    "Holds",
    "80 to the carrier = 80 XLM. The contract holds nothing more for this waybill.",
  ]);
  expect(claim(html, "The proof fits this waybill")).toEqual([
    "Holds",
    "It shows that all 16 readings had the seal closed and were inside 2 to 8\u00a0°C. Your browser checked it just now.",
  ]);
  expect(claim(html, "The limit was 2 to 8\u00a0°C")?.[0]).toBe("Holds");
  expect(html).toContain("The same rule fails any reading with the seal opened.");
  expect(claim(html, "The logger told the truth")?.[0]).toBe("Cannot be checked");
  // The same end as the shared page. A company here can be a real one, so nobody "plays every role".
  expect(html).toContain(
    "\nTest money. Simulated trips, seals and loggers. The contract is not audited. Its proving key came from a test setup with one contributor.\n",
  );
  expect(html).not.toContain("one person");
}, 20_000);

test("a trip that failed never says which of the two rules it broke", async () => {
  const html = page(await receipt(warmBox, link(warm)));
  expect(html).toContain("60 XLM to the carrier.\n20 back to the shipper.");
  expect(html).toContain(
    "The logger's record shows an open seal, or a reading outside 2 to 8\u00a0°C, so the other 20 went back. The contract cannot say which.",
  );
  expect(html).toContain("back to the shipper. Proven opened or out of range.");
  expect(claim(html, "The money adds up")?.[1]).toBe(
    "60 to the carrier + 20 back to the shipper = 80 XLM. The contract holds nothing more for this waybill.",
  );
  expect(claim(html, "The proof fits this waybill")).toEqual([
    "Holds",
    "It shows that the box was opened, or was outside 2 to 8\u00a0°C. Your browser checked it just now.",
  ]);
  // Every "opened" about the box stands beside the other half of the answer.
  for (const [said] of html.matchAll(/[^.\n]*\b(?:box was|[Pp]roven) opened[^.\n]*/g))
    expect(said).toMatch(/opened,? or (was )?out/);
  expect(html).not.toContain("sponsor");
}, 20_000);

test("a trip with no proof says so, and does not say what happened to the box", async () => {
  const html = page(await receipt(unproven));
  expect(html).toContain("No proof was accepted by 08:56 UTC, so the other 20 went back.");
  expect(html).toContain("back to the shipper. No proof was accepted.");
  expect(claim(html, "The proof fits this waybill")).toEqual([
    "Cannot be checked",
    "No proof was accepted, so there is nothing to check.",
  ]);
  expect(claim(html, "The money adds up")?.[0]).toBe("Holds");
  expect(claim(html, "The limit was 2 to 8\u00a0°C")?.[0]).toBe("Holds");
  expect(html).not.toMatch(/Proven|stayed sealed|was opened/);
});

test("the page says that it checks a proof only when it has one to check", async () => {
  const checks = "checks the proof in your browser";
  expect(page(await receipt(coldBox, link(cold)))).toContain(checks);
  const bare = `#${encodeReceiptLink({ proof: null, hashes: ["ab".repeat(32)] })}`;
  for (const view of [
    await receipt(coldBox),
    await receipt(coldBox, bare),
    await receipt(warmBox, link(warm).slice(0, 300)),
    // A link can carry a proof that the contract never accepted.
    await receipt(unproven, link(cold)),
    // Nothing is checked for a waybill that the contract does not have.
    { ...(await receipt(coldBox, link(cold))), reading: { kind: "missing" as const } },
    // Nor for an answer that does not fit the id, nor for a contract this page does not know.
    { ...(await receipt(coldBox, link(cold))), reading: { kind: "mismatch" as const } },
    { ...(await receipt(coldBox, link(cold))), reading: { kind: "contract" as const } },
  ]) {
    const html = page(view);
    expect(html).not.toContain(checks);
    expect(html).toContain("This page reads the contract on Stellar in your browser. No Steed server");
  }
}, 20_000);

test("our own sample is a whole receipt and says whose it is", async () => {
  const [path, fragment] = EXAMPLE_RECEIPT.split("#") as [string, string];
  const sample = decodeReceiptLink(fragment);
  expect(path).toMatch(/^\/waybill\/[0-9a-f]{64}$/);
  expect(sample.proof).toMatchObject({ proof: expect.stringMatching(/^[0-9a-f]{512}$/) });
  expect(sample.hashes).toHaveLength(6);
  const words = "This is Steed’s own sample.";
  const view = await receipt(coldBox);
  expect(page(view)).not.toContain(words);
  for (const id of [path.slice(9), ...Object.keys(EXAMPLE_RECEIPTS)])
    expect(page({ ...view, id })).toContain(words);
  expect(page({ ...view, id: "constructor" })).not.toContain(words);
});

test("a receipt says that the seal and the logger are simulated, once there is a waybill to read", async () => {
  const view = await receipt(coldBox);
  expect(page(view)).toContain(SIMULATED);
  expect(page({ ...view, reading: { kind: "missing" as const } })).not.toContain(SIMULATED);
});

test("the end of a receipt offers what this release has", async () => {
  const html = page(await receipt(coldBox));
  const [here, gone] =
    RELEASE === "trip" ? ["Move a box", "Ship your own order"] : ["Ship your own order", "Move a box"];
  expect(html).toContain(here);
  expect(html).not.toContain(gone);
});

test("one changed character in the proof is found, and the amounts stay", async () => {
  const good = link(warm);
  const at = 4;
  const end = good.indexOf(".", at);
  for (const place of [at, at + 90, at + 200, at + 341, at + 384, at + 430, end - 1]) {
    const bad = `${good.slice(0, place)}${good[place] === "A" ? "Q" : "A"}${good.slice(place + 1)}`;
    const html = page(await receipt(warmBox, bad));
    expect(claim(html, "The proof fits this waybill")).toEqual([
      "Does not hold",
      "The proof in this link was changed or cut short, so do not pass this link on. It says nothing about the box. What the contract decided is above, and it has not changed.",
    ]);
    expect(html).toContain("60 XLM to the carrier.\n20 back to the shipper.");
    expect(claim(html, "The money adds up")?.[0]).toBe("Holds");
  }
  const cut = page(await receipt(warmBox, good.slice(0, 300)));
  expect(claim(cut, "The proof fits this waybill")?.[0]).toBe("Does not hold");
}, 40_000);

test("a genuine proof about other readings does not fit", async () => {
  expect(await checkLinkedProof(coldBox, linked(warm), real)).toBe("fails");
  expect(await checkLinkedProof(warmBox, linked(made_up), real)).toBe("fails");
  // The real proof with the other answer stored.
  expect(await checkLinkedProof({ ...coldBox, state: "Warm" }, linked(cold), real)).toBe("fails");
  // A checker that cannot run says nothing about the proof.
  expect(await checkLinkedProof(coldBox, linked(cold), () => Promise.reject(Error("offline")))).toBe(
    "unready",
  );
}, 20_000);

test("a silent chain shows no amount at all, and is not called a refusal", async () => {
  const reading = await readReceipt(id, { read: silent, time: silent }, fixtures.core);
  expect(reading).toEqual({ kind: "down" });
  for (const kind of ["down", "reading"] as const) {
    const html = page({
      id,
      reading: { kind },
      link: { proof: linked(cold), hashes: [] },
      proof: "checking",
      limit: "checking",
      seen: null,
    });
    expect(html).not.toMatch(/\d XLM|\b(80|60|50|20|10)\b/);
    expect(html).not.toMatch(/refused|does not hold/i);
    expect(html.match(/Not read yet\n/g)?.length).toBeGreaterThanOrEqual(3);
  }
  const html = page({
    ...(await receipt(coldBox)),
    reading,
  });
  expect(html).toContain("Stellar is not answering.\nNothing here is confirmed.");
  expect(claim(html, "This waybill is on Stellar")).toEqual([
    "Cannot check now",
    "Stellar did not answer. Try again in a moment.",
  ]);
  for (const name of [
    "The money adds up",
    "The proof fits this waybill",
    "The limit was 2 to 8\u00a0°C",
  ])
    expect(claim(html, name)).toEqual([
      "Cannot check now",
      "This needs the waybill from Stellar first.",
    ]);
});

test("an open waybill without the ledger's time is not judged by the visitor's clock", async () => {
  const half = { read: chain(base).read, time: silent };
  expect(await readReceipt(id, half, fixtures.core)).toEqual({ kind: "down" });
  expect((await readReceipt(id, { ...half, read: chain(coldBox).read }, fixtures.core)).kind).toBe(
    "read",
  );
});

test("a waybill the contract does not have, and an answer about another one, are not shown", async () => {
  const none = await readReceipt(id, chain(null), fixtures.core);
  expect(none).toEqual({ kind: "missing" });
  const html = page({ ...(await receipt(coldBox)), reading: none });
  expect(html).toContain("The contract has\nno waybill BA86.");
  expect(claim(html, "This waybill is on Stellar")?.[0]).toBe("Does not hold");
  expect(html).not.toContain("The money adds up");
  const other = { ...coldBox, terms: { ...terms, bonus: terms.bonus + 1n } };
  expect(await readReceipt(id, chain(other), fixtures.core)).toEqual({ kind: "mismatch" });
  expect(await readReceipt("9E42", chain(coldBox), fixtures.core)).toEqual({ kind: "not-an-id" });
});

test("a trip that is not over says what is still locked, and what a passed deadline means", async () => {
  const wait = page(await receipt(base, "", delivered + 5));
  expect(wait).toContain("60 XLM to the carrier.\n20 is still locked.");
  expect(wait).toContain("The other 20 waits for a proof until 08:56 UTC.");
  expect(claim(wait, "The proof fits this waybill")?.[1]).toBe(
    "No proof has been accepted yet. One can arrive until 08:56 UTC.",
  );
  expect(claim(wait, "The money adds up")?.[1]).toBe("60 to the carrier + 20 still locked = 80 XLM.");
  const late = page(await receipt(base, "", lapsed));
  expect(late).toContain("No proof was accepted by 08:56 UTC, so the other 20 can go back.");
  expect(late).not.toContain("One can arrive");
  const open: Waybill = { ...base, state: "Open", picked_at: 0, delivered_at: 0 };
  expect(page(await receipt(open, "", picked))).toContain("80 XLM is locked.\nNothing is paid yet.");
  const back: Waybill = { ...open, state: "Refunded", closed_at: Number(terms.pickup_by) - 1 };
  expect(page(await receipt(back))).toContain("The shipper withdrew, so all of it went back.");
  expect(page(await receipt({ ...back, closed_at: Number(terms.pickup_by) }))).toContain(
    "Nobody signed by",
  );
});

test("the receipt's own files never ask Steed", () => {
  for (const file of ["receipt.tsx", "receipt-link.ts", "paper.tsx", "shipment-place.ts"]) {
    const text = readFileSync(`${import.meta.dir}/${file}`, "utf8");
    expect([file, text.includes("/api/")]).toEqual([file, false]);
    expect([file, /["']\.\/public-page["']|lib\/ship\/client["']/.test(text)]).toEqual([file, false]);
  }
});

// Two transactions as Stellar's Testnet returned them on 29 December 2026, from the rehearsal's whole shipment:
// the refused lie about trip 2, and the pickup of trip 3.
const recorded = {
  contract: "CCHJINMKNZDPEP3FBMKAON7SZAYEESDJWZK4PILJS4M7MVWUK6ZWVQQQ",
  trip2: "8d75ddc341412ffd244e815922491256df05c06adfe79a587fb499f519740bfe",
  trip3: "43681f17d06c279272a3ca79e90f30201288ddb162ac3032b5644306823542a7",
  lie: {
    hash: "384cc75c227ef4dcf43ce94adbc857d709e0859dcbfe528caa81dd9a5da8dcb5",
    ledger: 6497768,
    at: 1798512501,
    envelope:
      "AAAAAgAAAADbw2ngVEEMkyH3ExYT5YiiEwqre3/p7s7dR/M+NEbZ0gAA+bQAYyXZAAAAAgAAAAEAAAAAAAAAAAAAAABrMx/qAAAAAAAAAAEAAAAAAAAAGAAAAAAAAAABjpQ1im5G8j9lCxQHN/LIMEJIabZVx6Fplxn2VtRXs2oAAAAFcHJvdmUAAAAAAAAFAAAADQAAACCNdd3DQUEv/SROgVkiSRJW3wXAat/nmlh/tJn1GXQL/gAAABEAAAABAAAAAgAAAA8AAAAEcm9vdAAAAA0AAAAgB++zkDrWPjrbSoFPQUQ/dW/9Ppy9IzWmvoQnh5cN6/oAAAAPAAAACXNpZ25hdHVyZQAAAAAAAA0AAABATMuAHjStLjAbY3PpCmXUeF68fxMDduhpy31kUupETa74BIhujVWYCTdAxgMeyNinbdqa5dIcdhCWDc84P0MiAgAAAAAAAAABAAAADQAAACAGfs01RQhgXlQ5/rgiLL6rjweNyTxjK2xVCqbFa7gcDQAAABEAAAABAAAAAwAAAA8AAAABYQAAAAAAAA0AAABAGVI0mQDzRXHxWwTVrd5nzMZObwdXGpLKyQtxekyOMoQKuAGQ+Nc6Ng6zoNUiZZb0P73rCbXe5uptdFC7Xc/6GgAAAA8AAAABYgAAAAAAAA0AAACAAe6QB42TWaZKfpyuT8FH6U3ETVG5Ex/eyFmOZV0PTHgXbGloKmNesOVEpuAPBkxIbGskROuZ4r6CoQJtSitUay8Xl234XyP+7NrIM/h9l04vHab8bGHy/2ljyc+Gyia6Ivcv3VGRWybPawsLbBEN9wRjACWFuTX/jp1jGiysiHcAAAAPAAAAAWMAAAAAAAANAAAAQB5ypqKBsADluvBJUWBXwGTvmZO/UWWAuJ5ABvQub9bxI5WYJ44zU0+FsxYFkUs+unGy8Usa64Fkfs8WG4k1gHcAAAAAAAAAAQAAAAAAAAAFAAAABgAAAAE5rt4Xw6n7/vSkMiqhEbScgpJPK/I1MXLTmfNNYQWcBQAAABQAAAABAAAABgAAAAGOlDWKbkbyP2ULFAc38sgwQkhptlXHoWmXGfZW1FezagAAABQAAAABAAAABgAAAAHXkotywnA8z+r365/0701QSlWouXn8m0UOoshCtNHOYQAAABQAAAABAAAAB4THZS7qFJWajfSNuMVqxcuMY9xjQKQi+beuJ3r+SR/eAAAAB95JohirVjl4dFjxlLmq1NfP4zKTqd7AQtg9X3W2ZdKsAAAAAwAAAAAAAAAA88kRynOUwW72+g0BIAYN9ebc7R3fXgrNADWSaakDdT0AAAAGAAAAAY6UNYpuRvI/ZQsUBzfyyDBCSGm2VcehaZcZ9lbUV7NqAAAAEAAAAAEAAAACAAAADwAAAAdXYXliaWxsAAAAAA0AAAAgjXXdw0FBL/0kToFZIkkSVt8FwGrf55pYf7SZ9Rl0C/4AAAABAAAABgAAAAHXkotywnA8z+r365/0701QSlWouXn8m0UOoshCtNHOYQAAABAAAAABAAAAAgAAAA8AAAAHQmFsYW5jZQAAAAASAAAAAY6UNYpuRvI/ZQsUBzfyyDBCSGm2VcehaZcZ9lbUV7NqAAAAAQHhmfEAAACQAAAE2AAAAAAAANKkAAAAATRG2dIAAABAp9c23Ig5n3dhNoyd4VLO7pnoL/AGIu/mPcLgRC2jlZjbaZw6c26bi048iIQEPv0YqZt1sdss3kk8AlaiBrcUBw==",
  },
  pickup: {
    hash: "4f9438f2586c47c33f078bc702c03aa7b07f6592d7de62520b0152efe2ad2804",
    ledger: 6497770,
    at: 1798512511,
    envelope:
      "AAAAAgAAAADAZG0Ltd8ESWgIBNsiXqxFoDZuZqjWV/MTH67w4dUXyAAAbz4AYyXZAAAAAQAAAAEAAAAAAAAAAAAAAABrMx/zAAAAAAAAAAEAAAAAAAAAGAAAAAAAAAABjpQ1im5G8j9lCxQHN/LIMEJIabZVx6Fplxn2VtRXs2oAAAAGcGlja3VwAAAAAAABAAAADQAAACBDaB8X0GwnknKjynnpDzAgEojdsWKsMDK1ZEMGgjVCpwAAAAIAAAACAAAAAAAAAADV6wBBLTQryhehG0TUnd0Z0+4Rt3XwiLuobBEUdRgt2XuyJpP7bjkvAGMmTQAAABAAAAABAAAAAQAAABEAAAABAAAAAgAAAA8AAAAKcHVibGljX2tleQAAAAAADQAAACDV6wBBLTQryhehG0TUnd0Z0+4Rt3XwiLuobBEUdRgt2QAAAA8AAAAJc2lnbmF0dXJlAAAAAAAADQAAAEB2pshJ+8ZLX/+5N5pzQbP9/vTyzBIKXTmWAkitdw3z8YAUE6bquFDWuo29P8ZD+WQlcBc3O6aJaLmwmwv8jzcNAAAAAAAAAAGOlDWKbkbyP2ULFAc38sgwQkhptlXHoWmXGfZW1FezagAAAAZwaWNrdXAAAAAAAAEAAAANAAAAIENoHxfQbCeScqPKeekPMCASiN2xYqwwMrVkQwaCNUKnAAAAAAAAAAAAAAAAAAAAAY6UNYpuRvI/ZQsUBzfyyDBCSGm2VcehaZcZ9lbUV7NqAAAABnBpY2t1cAAAAAAAAQAAAA0AAAAgQ2gfF9BsJ5Jyo8p56Q8wIBKI3bFirDAytWRDBoI1QqcAAAAAAAAAAQAAAAAAAAAEAAAAAAAAAADV6wBBLTQryhehG0TUnd0Z0+4Rt3XwiLuobBEUdRgt2QAAAAYAAAABjpQ1im5G8j9lCxQHN/LIMEJIabZVx6Fplxn2VtRXs2oAAAAUAAAAAQAAAAYAAAAB15KLcsJwPM/q9+uf9O9NUEpVqLl5/JtFDqLIQrTRzmEAAAAUAAAAAQAAAAeEx2Uu6hSVmo30jbjFasXLjGPcY0CkIvm3rid6/kkf3gAAAAQAAAAAAAAAAMBkbQu13wRJaAgE2yJerEWgNm5mqNZX8xMfrvDh1RfIAAAABgAAAAAAAAAA1esAQS00K8oXoRtE1J3dGdPuEbd18Ii7qGwRFHUYLdkAAAAVe7Imk/tuOS8AAAAAAAAABgAAAAGOlDWKbkbyP2ULFAc38sgwQkhptlXHoWmXGfZW1FezagAAABAAAAABAAAAAgAAAA8AAAAHV2F5YmlsbAAAAAANAAAAIENoHxfQbCeScqPKeekPMCASiN2xYqwwMrVkQwaCNUKnAAAAAQAAAAYAAAAB15KLcsJwPM/q9+uf9O9NUEpVqLl5/JtFDqLIQrTRzmEAAAAQAAAAAQAAAAIAAAAPAAAAB0JhbGFuY2UAAAAAEgAAAAGOlDWKbkbyP2ULFAc38sgwQkhptlXHoWmXGfZW1FezagAAAAEAHFfNAAABIAAABQAAAAAAAABILgAAAAHh1RfIAAAAQIHvpknasjtd3InzYL3/JSAiLmq7sP8HC1RnI1mk30DYaSKxS47wt/Zzan7F8WseFVY/ojtMtF2o80OUS7geSQ0=",
  },
};

test("a hash in the link counts only for a call about this waybill", async () => {
  const { lie, pickup, trip2, trip3, contract } = recorded;
  const gone = "ef".repeat(32);
  type Server = NonNullable<Parameters<typeof lookUp>[2]>;
  const server = {
    getTransaction: async (hash: string) => {
      const found = [lie, pickup].find((t) => t.hash === hash);
      if (!found) return { status: "NOT_FOUND" };
      return {
        status: found === lie ? "FAILED" : "SUCCESS",
        ledger: found.ledger,
        createdAt: found.at,
        envelopeXdr: xdr.TransactionEnvelope.fromXDR(found.envelope, "base64"),
      };
    },
  } as unknown as Server;
  const hashes = [pickup.hash, gone, lie.hash];
  const refused: Seen = {
    hash: lie.hash,
    ledger: lie.ledger,
    at: lie.at,
    landed: false,
    act: "prove",
    claim: {
      cold: true,
      binding: "067ecd354508605e5439feb8222cbeab8f078dc93c632b6c550aa6c56bb81c0d",
    },
  };
  expect(await lookUp(trip2, hashes, server, contract)).toEqual([refused]);
  expect(await lookUp(trip3, hashes, server, contract)).toEqual([
    { hash: pickup.hash, ledger: pickup.ledger, at: pickup.at, landed: true, act: "pickup" },
  ]);
  // The same call at another address is no call to this contract.
  const other = "CAVCUKRKFIVCUKRKFIVCUKRKFIVCUKRKFIVCUKRKFIVCUKRKFIVCVLQ3";
  expect(await lookUp(trip2, hashes, server, other)).toEqual([]);
  // One lookup without an answer is no answer at all, not a shorter list.
  const down = { getTransaction: () => Promise.reject(Error("down")) } as unknown as Server;
  expect(lookUp(trip2, hashes, down, contract)).rejects.toThrow("down");
});

test("another contract at the address is not called a silent Stellar", async () => {
  const failed = async () => ({ kind: "failed", why: "other" }) as const;
  const reading = await readReceipt(id, { read: failed, time: chain(coldBox).time }, fixtures.core);
  expect(reading).toEqual({ kind: "contract" });
  const html = page({ ...(await receipt(coldBox)), reading });
  expect(html).toContain("This page cannot read\nthe contract now.");
  expect(html).not.toMatch(/not answering|did not answer|Does not hold|\d XLM/);
  expect(claim(html, "This waybill is on Stellar")).toEqual([
    "Cannot check now",
    "Stellar answered, but its contract is not the one this page knows. No waybill was read.",
  ]);
  expect(claim(html, "The money adds up")?.[1]).toBe("This needs the waybill from Stellar first.");
});

test("a refused lie is named only from what was found on the ledger", async () => {
  const view = await receipt(warmBox, link(warm));
  const seen = (landed: boolean, act: "open" | "prove", claim?: { cold: boolean; binding: string }) => ({
    hash: "cd".repeat(32),
    ledger: 6494475,
    at: closed - 10,
    landed,
    act,
    ...(claim ? { claim } : {}),
  });
  const html = page({
    ...view,
    seen: [
      { ...seen(true, "open"), hash: "01".repeat(32) },
      { ...seen(false, "prove", { cold: true, binding: warm.binding }), hash: "02".repeat(32) },
      { ...seen(false, "prove", { cold: true, binding: made_up.binding }), hash: "03".repeat(32) },
    ],
  });
  expect(html).toContain("Three waybill transactions.");
  expect(html).toContain("Two tried to cheat.");
  expect(html).toContain("Answer changed to “sealed and cold”");
  expect(html).toContain("Proof of 16 invented readings");
  // A link can leave a lie out, so the page never says that nobody tried.
  expect(page({ ...view, seen: [seen(true, "open")] })).not.toContain("tried to cheat");
  expect(page({ ...view, seen: null })).not.toContain("Refused");
}, 20_000);

test("a refused proof is compared with the ledger's own, never with an unchecked link", async () => {
  const row = (n: number, landed: boolean, isCold: boolean, binding = warm.binding): Seen => ({
    hash: `0${n}`.repeat(32),
    ledger: 6497768 + n,
    at: closed - 10 + n,
    landed,
    act: "prove",
    claim: { cold: isCold, binding },
  });
  const [lie, truth, again] = [row(1, false, true), row(2, true, false), row(3, false, false)];
  // One character changed inside the binding.
  const good = link(warm);
  const bad = `${good.slice(0, 360)}${good[360] === "A" ? "Q" : "A"}${good.slice(361)}`;
  const changed = await receipt(warmBox, bad);
  const { proof } = changed.link;
  expect(proof && proof !== "damaged" && proof.binding !== warm.binding).toBe(true);
  expect(changed.proof).toBe("fails");
  const named = page({ ...changed, seen: [lie, truth] });
  expect(named).toContain("Answer changed to “sealed and cold”");
  expect(named).not.toContain("invented");
  // A link made to fit the lie does not turn it into the real record.
  const crafted = page({ ...changed, seen: [row(1, false, true, made_up.binding), truth] });
  expect(crafted).toContain("Proof of 16 invented readings");
  // Nothing on the ledger and nothing that checked: the page does not guess.
  const unknown = page({ ...changed, seen: [lie] });
  expect(unknown).toContain("A proof the contract did not accept");
  expect(unknown).not.toMatch(/Answer changed|invented|tried to cheat|The reason came/);
  // The true proof sent twice is not a lie.
  const twice = page({ ...changed, seen: [truth, again] });
  expect(twice).toContain("A proof the contract did not accept");
  expect(twice).not.toMatch(/Answer changed|tried to cheat/);
}, 20_000);

test("a link with only transactions or nothing at all is not a damaged one", () => {
  const hashes = ["ab".repeat(32), "cd".repeat(32)];
  expect(decodeReceiptLink(`#${encodeReceiptLink({ proof: null, hashes })}`)).toEqual({
    proof: null,
    hashes,
  });
  expect(decodeReceiptLink("")).toEqual({ proof: null, hashes: [] });
  expect(decodeReceiptLink(link(cold)).proof).toEqual(linked(cold));
  for (const text of ["#w2.AAAA.", "#hello", "#w1.AAAA."])
    expect(decodeReceiptLink(text).proof).toBe("damaged");
});
