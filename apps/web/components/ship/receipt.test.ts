import { afterEach, expect, test } from "bun:test";
import { verifyProof } from "@steed/prover/engine";
import type { ProofBundle } from "@steed/prover/signals";
import type { Chain, Waybill, WaybillTerms } from "@steed/sdk/waybill-types";
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { checkLimit, checkLinkedProof, ReceiptPaper, type ReceiptView, readReceipt } from "./receipt";
import { decodeReceiptLink, encodeReceiptLink, type LinkedProof } from "./receipt-link";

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
    "The box stayed sealed and all 16 readings were inside 2 to 8 °C, so the bonus of 20 was paid too.",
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
    "It shows that all 16 readings had the seal closed and were inside 2 to 8 °C. Your browser checked it just now.",
  ]);
  expect(claim(html, "The limit was 2 to 8 °C")?.[0]).toBe("Holds");
  expect(html).toContain("The same rule fails any reading with the seal opened.");
  expect(claim(html, "The logger told the truth")?.[0]).toBe("Cannot be checked");
}, 20_000);

test("a trip that failed never says which of the two rules it broke", async () => {
  const html = page(await receipt(warmBox, link(warm)));
  expect(html).toContain("60 XLM to the carrier.\n20 back to the shipper.");
  expect(html).toContain(
    "The box was opened, or was outside 2 to 8 °C, so the other 20 went back. The contract cannot say which.",
  );
  expect(html).toContain("back to the shipper. Proven opened or out of range.");
  expect(claim(html, "The money adds up")?.[1]).toBe(
    "60 to the carrier + 20 back to the shipper = 80 XLM. The contract holds nothing more for this waybill.",
  );
  expect(claim(html, "The proof fits this waybill")).toEqual([
    "Holds",
    "It shows that the box was opened, or was outside 2 to 8 °C. Your browser checked it just now.",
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
  expect(claim(html, "The limit was 2 to 8 °C")?.[0]).toBe("Holds");
  expect(html).not.toMatch(/Proven|stayed sealed|was opened/);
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
  for (const name of ["The money adds up", "The proof fits this waybill", "The limit was 2 to 8 °C"])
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
