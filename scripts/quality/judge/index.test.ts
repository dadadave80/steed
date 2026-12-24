// SPDX-License-Identifier: GPL-3.0-only
import { expect, test } from "bun:test";
import { savedTransfers } from "../../../apps/web/lib/sample-transfers";
import { example, samplePin, sampleReceipts } from "../../../apps/web/lib/samples";
import transfers from "../../../apps/web/lib/samples/transfers.json";
import type { TraceReader } from "../trace-ledger";
import { checkCase, runJudge } from "./index";

function data(name: string) {
  const { archive, head } = example(name)!;
  const rows = [...archive.history].reverse().concat(head);
  return { rows, refs: savedTransfers(head.agreement.id)! };
}

function noReader(): never {
  throw new Error("Unexpected network access");
}

test("all six public archives pass offline with explicit controls, balances and full links", async () => {
  const log: string[] = [];
  expect(await runJudge([], noReader, (line) => log.push(line))).toBe(0);
  const text = log.join("\n");
  expect(text).toContain(samplePin.core);
  expect(text).toContain(samplePin.coreHash);
  expect(text).toContain("Ledger effects are unchecked");
  expect(text).toContain("accepted 75/25 and rejected a balanced 100/0");
  expect(text).toContain(
    "Fee released now 1 XLM (10000000 stroops) · cumulative 4 XLM (40000000 stroops)",
  );
  expect(text).toContain("Sponsor refund 100 XLM (1000000000 stroops)");
  expect(text).toContain("Sponsor refund 11 XLM (110000000 stroops)");
  expect(text).toContain("Sponsor refund 1 XLM (10000000 stroops)");
  expect(text.match(/altered fee rejected/g)).toHaveLength(10);
  expect(text.match(/altered context rejected/g)).toHaveLength(6);
  expect(text.match(/No proof required for close/g)).toHaveLength(4);
  expect(text.match(/Flight handoff \(seal\) {2}0 XLM \(0 stroops\)/g)).toHaveLength(2);
  expect(text).not.toContain("Sensor and dock signatures match");
  expect(text).toContain("6 agreements · 10 revisions · 6 proofs · 29 transaction references (offline)");
  const links = text.match(/https:\/\/stellar\.expert\/explorer\/testnet\/tx\/[0-9a-f]{64}/g)!;
  expect(new Set(links).size).toBe(29);
  for (const row of sampleReceipts()) expect(text).toContain(row.confirmed!.hash);
  expect(text).not.toContain(samplePin.sponsor);
  expect(text).not.toContain(samplePin.payee);
});

test("saved references expose exactly six immutable, public transfer groups", () => {
  const ids = new Set(sampleReceipts().map((r) => r.agreement.id));
  expect(Object.keys(transfers).sort()).toEqual([...ids].sort());
  for (const id of ids) {
    const refs = savedTransfers(id)!;
    expect(Object.isFrozen(refs)).toBe(true);
    expect(Object.isFrozen(refs.funding)).toBe(true);
    if (refs.seal) expect(Object.isFrozen(refs.seal)).toBe(true);
    expect(Object.isFrozen(refs.principal)).toBe(true);
    expect(refs.principal.every(Object.isFrozen)).toBe(true);
    expect(savedTransfers(id.toUpperCase())).toBeUndefined();
  }
  for (const id of ["__proto__", "constructor", "0".repeat(64)]) {
    expect(savedTransfers(id)).toBeUndefined();
  }
});

test("a handoff precedes a flight claim, moves no escrow and cannot be inserted into a refund-only run", () => {
  const { rows, refs } = data("delivery");
  const seal = refs.seal!;
  const check = (change: typeof refs.seal) => checkCase("delivery", rows, { ...refs, seal: change });
  expect(() => check(undefined)).toThrow();
  expect(() => check({ ...seal, ledger: rows[0]!.confirmed!.ledger })).toThrow();
  expect(() => check({ ...seal, hash: refs.funding.hash })).toThrow();
  expect(() => check({ ...seal, stroops: "1" })).toThrow();
  const missing = data("missing-handoff");
  expect(() =>
    checkCase("missing-handoff", missing.rows, {
      ...missing.refs,
      seal: { ...seal, ledger: missing.refs.funding.ledger + 1 },
    }),
  ).toThrow();
});

test("a paid but unclaimed fourth transfer cannot be omitted, moved or counted twice", () => {
  const { rows, refs } = data("unfiled-correction");
  const firstThree = refs.principal.slice(0, 3);
  const fourth = refs.principal[3]!;
  const check = (principal: typeof refs.principal) =>
    checkCase("unfiled-correction", rows, { ...refs, principal });
  expect(() => check(firstThree)).toThrow();
  expect(() => check([...firstThree, { ...fourth, ledger: rows[0]!.confirmed!.ledger - 1 }])).toThrow();
  expect(() => check([...firstThree, { ...fourth, hash: refs.funding.hash }])).toThrow();
  expect(() => check([...firstThree, { ...fourth, stroops: "1" }])).toThrow();
  expect(() => checkCase("partial-refund", rows, refs)).toThrow();
  const missing = data("partial-refund");
  expect(() => checkCase("unfiled-correction", missing.rows, missing.refs)).toThrow();
});

test("fee correction pays only the difference and no case can change the funded principal", () => {
  const { rows, refs } = data("payments");
  const copy = structuredClone(rows);
  copy[1]!.delta = copy[1]!.fees.paid;
  expect(() => checkCase("payments", copy, refs)).toThrow();
  const funding = { ...refs.funding, stroops: "40000000" };
  expect(() => checkCase("payments", rows, { ...refs, funding })).toThrow();
});

test("fail closed for a wrong network and distinguish RPC unavailability from a mismatch", async () => {
  const fail = async (): Promise<never> => {
    throw new Error("provider details must stay private");
  };
  const unavailable: TraceReader = {
    getNetwork: fail,
    getTransaction: fail,
    getLedgerEntries: fail,
    simulateTransaction: fail,
    getAccount: fail,
  };
  const wrong: TraceReader = {
    ...unavailable,
    getNetwork: async () => ({ passphrase: "different", protocolVersion: "0" }),
  };
  for (const [reader, code, label] of [
    [unavailable, 2, "INCONCLUSIVE"],
    [wrong, 1, "FAIL"],
  ] as const) {
    const log: string[] = [];
    expect(
      await runJudge(
        ["--network"],
        () => reader,
        (line) => log.push(line),
      ),
    ).toBe(code);
    expect(log.filter((s) => s.includes(label))).toHaveLength(6);
    expect(log.join(" ")).not.toContain("provider details");
    expect(log.join(" ")).not.toContain("PASS");
  }
});

test("no option enables submissions, custom servers, wallets or arbitrary files", async () => {
  for (const args of [
    ["--submit"],
    ["--network", "--network"],
    ["--pin", "other.json"],
    ["--wallet"],
    ["--rpc"],
  ]) {
    expect(await runJudge(args, noReader, () => {})).toBe(64);
  }
});
