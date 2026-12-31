// The receipts of our own finished sample shipment. A shipment's link has no room for proofs, so release.ts keeps them.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { verifyProof } from "@steed/prover/engine";
import type { ProofBundle } from "@steed/prover/signals";
import { decodeLink } from "@steed/sdk/shipment";
import { waybillId } from "@steed/sdk/waybill";
import type { Waybill } from "@steed/sdk/waybill-types";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EXAMPLE_LINK, EXAMPLE_RECEIPTS } from "../../lib/ship/release";
import { receiptHref } from "../../lib/ship/sent";
import { STORE_KEY } from "../../lib/ship/types";
import type { Reader } from "./paper";
import { openLink, readShipment, ShipmentPaper } from "./public-page";
import { checkLinkedProof } from "./receipt";
import { decodeReceiptLink, encodeReceiptLink } from "./receipt-link";

// The three waybills as the contract holds them on Testnet, and the transactions about each, read on 29 December 2026.
// The fourth and fifth of trip 2 are the refused lies.
const sample: { waybill: Waybill; hashes: string[] }[] = [
  {
    waybill: {
      id: "480a26edac44aa45488382919536c750b33118d822ae85f27ba6e82c44118ecb",
      terms: {
        bonus: 200000000n,
        carrier: "GDK3R4IWRBQ5DUFOE4APIIXXKLV3AG2FH2WATRM25TIR5KFQJBQ3CAN2",
        deliver_by: 1798551621n,
        delivery_fee: 500000000n,
        giver: "GCSJJ5Q4ZLDDJWTF7GLKKQFPDXFU5GUKNZ7G5PZGUE4BGVDYNWJYNSEP",
        logger: "674f94c6448adb0b2c1be8ed1a0bc548e9b20e1955a2f2ece61502dff1ffaec5",
        nonce: "5ed7dea954a8cdf40283b3169dd8cc0aa78fd7dc23c0ebe5ef926e62881580ca",
        pickup_by: 1798548021n,
        pickup_fee: 100000000n,
        prove_secs: 3600,
        receiver: "GD2ROJV5VRXHQ7I4JH6BUUFOGC7SDCDZTSY3R5MV5SGCDFFOYKWIBTLZ",
        sponsor: "GAJEK7H2ENELMFM4UWGXD4XIE3OX3PB3NQSCZB45QG3ZCVRGXPXDUA2M",
      },
      state: "Cold",
      picked_at: 1798544441,
      delivered_at: 1798544476,
      closed_at: 1798544481,
      root: "0bbd4b74c783e9780d3621e1492894f5b42dd13e45b27185354d127bad0d09b7",
    },
    hashes: [
      "5a1506df83f833d1e08e2449616bc0bfc7c87adc681ada0dd4cbc3cfa8a966cb",
      "b8e7b101d459746809a8cb126d4f978644efa03d48c475239abb40dd443b7823",
      "979c8daddb8c5cdfb78747b994fcb67ce480ebb6e50e2196e1d610050a8d2b50",
      "86d061d9b913622afe8a1b5be8eb01a2087e04ab04be6efaaba76878f3b028e3",
    ],
  },
  {
    waybill: {
      id: "d126664550cc02334caf25a6f5d759efba9d7cf24cc3d1a823777ee51cfb25c1",
      terms: {
        bonus: 300000000n,
        carrier: "GB4PDKCYSSKI37CSS2OAYXLW76PKAWADF6DKYPLNM72HZANVDKE3FN7Q",
        deliver_by: 1798558821n,
        delivery_fee: 700000000n,
        giver: "GD2ROJV5VRXHQ7I4JH6BUUFOGC7SDCDZTSY3R5MV5SGCDFFOYKWIBTLZ",
        logger: "8a25e265a243c2ebe542fbe167d8bd00a10975468b32eb06e2a5e5ec48505e7a",
        nonce: "6ec1d416b36c34bc4436969b7688e8c47d8762a777e06859ede9c93bbc9e9b7f",
        pickup_by: 1798555221n,
        pickup_fee: 150000000n,
        prove_secs: 3600,
        receiver: "GCPR75A5ZDPXUZC5KZAD6HYNZKOMZKCSIHW4VNEGNHMTC4XB6LKEYV2W",
        sponsor: "GAJEK7H2ENELMFM4UWGXD4XIE3OX3PB3NQSCZB45QG3ZCVRGXPXDUA2M",
      },
      state: "Warm",
      picked_at: 1798544486,
      delivered_at: 1798544521,
      closed_at: 1798544536,
      root: "1cfef0c0cdcd89adfbf9971312c9217bb4eba9b1d7be441ea5fd4801789e3bbe",
    },
    hashes: [
      "3edaefefa26c4b4be8deee1ef453c9c08b78d37e1e1fbd4b7259d247b10783b1",
      "72e538f2d195867e4155d4d8d0c11d0600515901c98c59f6422c390185892b10",
      "fd28410c5fc456cc78f7eecd40cee6c182bd6ba5bb85186119b8d2e9b66c9ee9",
      "c2a73fd6e2cab0f6095253ab9f9fbc74c4c44dc7f0facf0a5ca5d64c72db6a5e",
      "04d85438b93fc14fb200aed928752d4d6a5867fd24b13366b2de74aab61d0074",
      "616e4b3ea26d457d070b8029ea3f39d685b54b97d2d4495ff71614600a63d1ad",
    ],
  },
  {
    waybill: {
      id: "c0c42d413a5492622dbd7899f41ff1ca7995803f63680f03a87c327d197341af",
      terms: {
        bonus: 100000000n,
        carrier: "GDHL7XAJV4BUABV7ATCSUIMGBBI3MXPN7FNOESSQIYNC2XC2BGETTOOC",
        deliver_by: 1798566021n,
        delivery_fee: 250000000n,
        giver: "GCPR75A5ZDPXUZC5KZAD6HYNZKOMZKCSIHW4VNEGNHMTC4XB6LKEYV2W",
        logger: "ef3bf1c6ed552d4b2091873121e29d4395845ad521f7ac1534e395f627bc5c63",
        nonce: "c31b4db5810b601e4ab3adf56598696ae9a61cb25d682ebac25a0e67150233d9",
        pickup_by: 1798562421n,
        pickup_fee: 50000000n,
        prove_secs: 3600,
        receiver: "GADTC5ULSIOYJU2D2WIDHX2UWWQTBG56ISM4LURKAOHSICBC5BS6BMVA",
        sponsor: "GAJEK7H2ENELMFM4UWGXD4XIE3OX3PB3NQSCZB45QG3ZCVRGXPXDUA2M",
      },
      state: "Cold",
      picked_at: 1798544541,
      delivered_at: 1798544576,
      closed_at: 1798544581,
      root: "235575a85d0e37f5bf1ce0b613ffa168c727ea8e34d0875cd09f408c1103a986",
    },
    hashes: [
      "e9db2e6ecad31c3ce02ab875fe5724eaf38be9f0eb85f8505e4d71526d62a1c0",
      "04dfd898ad92c15a017842f710602c6e8183be54dccd4dac5ba942c21c6979be",
      "8772faf913a6546bd403f9c0c820c341dfe770cb727def75c184767a7dc9011b",
      "4256e7f316e9f048bd69a91a9c357f9ab07f73d1f46482c9aca38f6e372b2219",
    ],
  },
];
const key = await Bun.file(`${import.meta.dir}/../../../../circuits/release/mission.vk.json`).json();
const real = (bundle: ProofBundle) => verifyProof(bundle, key);
const fragmentAt = (n: number) => EXAMPLE_RECEIPTS[sample[n]?.waybill.id ?? ""] ?? "";
const check = (waybill: Waybill, fragment: string) => {
  const { proof } = decodeReceiptLink(fragment);
  return proof && proof !== "damaged" ? checkLinkedProof(waybill, proof, real) : (proof ?? "none");
};

const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
let held = new Map<string, string>();
beforeEach(() => {
  held = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (name: string) => held.get(name) ?? null },
  });
});
afterEach(() => {
  if (before) Object.defineProperty(globalThis, "localStorage", before);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

test("each of our sample's receipts carries its accepted proof and every transaction, and nothing else", () => {
  expect(Object.keys(EXAMPLE_RECEIPTS)).toEqual(sample.map(({ waybill }) => waybill.id));
  const link = decodeLink(EXAMPLE_LINK?.split("#")[1] ?? "");
  if ("fault" in link) throw Error(link.fault);
  expect(link.waybillIds).toEqual(Object.keys(EXAMPLE_RECEIPTS));
  for (const [n, { waybill, hashes }] of sample.entries()) {
    expect(waybillId(waybill.terms)).toBe(waybill.id);
    const fragment = fragmentAt(n);
    const read = decodeReceiptLink(fragment);
    if (!read.proof || read.proof === "damaged") throw Error("No proof");
    // 256 bytes of proof, its binding, the logger's signature and the public hashes are the whole text. So no key, salt
    // or reading is in it.
    expect(encodeReceiptLink({ proof: read.proof, hashes })).toBe(fragment);
    expect(Object.values(read.proof).map((digits) => digits.length)).toEqual([512, 64, 128]);
    expect(Object.values(read.proof).join("")).not.toContain(link.key);
  }
});

test("the real verifier accepts each of our sample's proofs for its own waybill, and not with one character changed", async () => {
  for (const [n, { waybill }] of sample.entries()) {
    const good = fragmentAt(n);
    expect([n, await check(waybill, good)]).toEqual([n, "holds"]);
    // Another trip's waybill, and this one with the other answer.
    expect(await check(sample[(n + 1) % 3]?.waybill as Waybill, good)).toBe("fails");
    const other = waybill.state === "Cold" ? "Warm" : "Cold";
    expect(await check({ ...waybill, state: other }, good)).toBe("fails");
    // One place in each part: the proof's three points, the binding and the signature.
    for (const place of [4, 60, 150, 250, 330, 360, 420, good.lastIndexOf(".") - 1]) {
      const bad = `${good.slice(0, place)}${good[place] === "A" ? "Q" : "A"}${good.slice(place + 1)}`;
      expect([n, place, await check(waybill, bad)]).not.toEqual([n, place, "holds"]);
    }
  }
}, 40_000);

test("our sample's page links to its three whole receipts, and a proof this browser holds comes first", async () => {
  const [path = "", fragment = ""] = (EXAMPLE_LINK ?? "").split("#");
  const id = path.replace("/shipment/", "");
  const link = openLink(id, fragment);
  if ("fault" in link) throw Error(link.fault);
  const chain: Reader = {
    time: async () => ({ kind: "ok", value: { ledger: 6504384, at: 1798545600 } }),
    read: async (ids) => ({
      kind: "ok",
      value: ids.map((one) => sample.find(({ waybill }) => waybill.id === one)?.waybill ?? null),
    }),
    opened: async () => ({ kind: "ok", value: { ids: link.waybillIds, complete: true } }),
  };
  const view = {
    shipmentId: id,
    link,
    found: await readShipment(id, link, chain),
    sent: "down",
  } as const;
  const html = renderToStaticMarkup(createElement(ShipmentPaper, { view }));
  const links = [...html.matchAll(/href="(\/waybill\/[^"]+)"/g)].map((found) => found[1]);
  expect(links).toEqual(sample.map(({ waybill }, n) => `/waybill/${waybill.id}#${fragmentAt(n)}`));
  // What this browser kept itself wins. Any other waybill's receipt is as it was.
  const [one, two] = [sample[0]?.waybill.id as string, sample[1]?.waybill.id as string];
  const { proof } = decodeReceiptLink(fragmentAt(1));
  held.set(STORE_KEY, JSON.stringify({ receipts: { [one]: { proof, hashes: ["ab".repeat(32)] } } }));
  expect(decodeReceiptLink(receiptHref(one, true).split("#")[1] ?? "")).toEqual({
    proof,
    hashes: ["ab".repeat(32)],
  });
  expect(receiptHref(two, true)).toBe(`/waybill/${two}#${fragmentAt(1)}`);
  expect(receiptHref("ab".repeat(32), true)).toBe(`/waybill/${"ab".repeat(32)}`);
});
