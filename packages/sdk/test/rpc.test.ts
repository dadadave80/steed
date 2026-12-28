import { describe, expect, test } from "bun:test";
import { asHex, keyArg, NATIVE } from "@steed/chain";
import { checkReceipt, parseReceipt } from "@steed/sdk/check";
import {
  invocationEffects,
  LedgerError,
  settlementEvent,
  testnetRpc,
  transferEffect,
} from "@steed/sdk/rpc";
import { hash, rpc } from "@stellar/stellar-sdk";
import { release } from "../src/pins";
import { type FixtureOptions, fixture, forget, pin } from "./fixture";

function forgotten(options: FixtureOptions = {}, oldestLedger = 51) {
  const f = fixture(options);
  f.reader.getTransaction = forget(oldestLedger);
  return { ...f, client: testnetRpc(f.reader, pin) };
}

describe("pinned read-only Testnet RPC", () => {
  test("release digests match both public JSON and on-chain verification-key encodings", async () => {
    const path = `${import.meta.dir}/../../../circuits/release/`;
    const file = async (name: string) => new Uint8Array(await Bun.file(path + name).arrayBuffer());
    expect(asHex(hash(await file("manifest.json")))).toBe(release.manifest);
    for (const kind of ["mission", "payments"] as const) {
      const raw = await file(`${kind}.vk.json`);
      expect(asHex(hash(raw))).toBe(release[kind].keyHash);
      expect(asHex(hash(keyArg(JSON.parse(new TextDecoder().decode(raw))).toXdr()))).toBe(
        release[kind].xdrHash,
      );
    }
  });

  test("checks deployment, authoritative job, exact result, invocation and matching payment effect", async () => {
    const f = fixture();
    const client = testnetRpc(f.reader, pin);
    await client.verifyDeployment();
    expect(await client.readJob(f.action.id)).toEqual(f.head);
    expect(await client.readReceipt(f.action.id, 1)).toEqual(f.row);
    const effects = invocationEffects(f.transaction, pin, f.action);
    expect(transferEffect(effects, pin, pin.core, pin.payee, 750_000_000n)).toBe(0);
    expect(settlementEvent(f.transaction, pin, f.action, f.row)).toEqual(f.confirmed);
    expect(await client.confirmSettlement(f.confirmed.hash, f.action)).toEqual({
      job: f.head,
      row: f.row,
      confirmed: f.confirmed,
    });
    expect(await checkReceipt(f.bundle, { pin, settlement: client.settlement })).toEqual({
      source: "pinned",
      economics: "valid",
      ledger: "confirmed",
      freshness: "latest",
      proof: "unavailable",
    });
  });

  test("normalizes decimal close times returned by public Testnet RPC but rejects ambiguous strings", () => {
    const f = fixture();
    const withTime = (value: unknown) =>
      invocationEffects({ ...f.transaction, createdAt: value as number }, pin, f.action);
    expect(withTime("300").closedAt).toBe(300);
    for (const invalid of ["0", "03", "300.0", "300s", "3e2", " 300", 0, 3.5, -5, "9007199254740992"])
      expect(() => withTime(invalid)).toThrow(LedgerError);
  });

  test("pins the outer hash and the fee bump's success to the actual inner transaction", async () => {
    const f = fixture({ feeBump: true });
    expect(settlementEvent(f.transaction, pin, f.action, f.row)).toEqual(f.confirmed);
    expect(() => invocationEffects({ ...f.transaction, feeBump: false }, pin, f.action)).toThrow(
      LedgerError,
    );
    f.transaction.txHash = "00".repeat(32);
    expect(() => invocationEffects(f.transaction, pin, f.action)).toThrow(LedgerError);
  });

  test("checks all three funding sources, partial claims, incremental correction and refunds", async () => {
    for (const source of ["simulator", "contract", "observer"] as const) {
      for (const [prior, close] of [
        [false, false],
        [true, true],
        [false, true],
        [true, false],
      ] as const) {
        if (source === "simulator" && prior && !close) continue;
        const f = fixture({ source, prior, close });
        const client = testnetRpc(f.reader, pin);
        expect(await client.settlement(f.bundle, pin)).toEqual({
          result: "confirmed",
          latest: prior ? 2 : 1,
        });
        if (source === "contract" && prior && close) {
          expect(f.bundle.fees.refunded).toBe("10000000");
          expect(f.bundle.principal?.refunded).toBe("100000000");
          expect(
            transferEffect(
              invocationEffects(f.transaction, pin, f.action),
              pin,
              pin.core,
              pin.sponsor,
              110_000_000n,
            ),
          ).toBe(0);
        }
        if (source === "observer") expect(f.bundle.principal).toBeNull();
      }
    }
  });

  test("marks an accurate earlier receipt historical while a missing revision stays unavailable", async () => {
    const f = fixture({ historical: true });
    const client = testnetRpc(f.reader, pin);
    expect((await client.readJob(f.action.id)).revision).toBe(2);
    expect((await client.readReceipt(f.action.id, 1)).revision).toBe(1);
    expect((await checkReceipt(f.bundle, { pin, settlement: client.settlement })).freshness).toBe(
      "historical",
    );
    await expect(client.readReceipt(f.action.id, 2)).rejects.toMatchObject({
      code: "HISTORY_UNAVAILABLE",
    });
  });

  test("rejects unsupported endpoints, networks, contracts and swapped releases before reading", () => {
    const { reader } = fixture();
    for (const url of ["http://example.com/", "https://u:p@example.com", "data:text/plain,bad"])
      expect(() => testnetRpc(url, pin)).toThrow(LedgerError);
    for (const p of [
      { ...pin, network: "local" as const },
      { ...pin, networkId: "00".repeat(32) },
      { ...pin, asset: pin.core, core: NATIVE },
      { ...pin, mission: { ...pin.mission, keyHash: pin.payments.keyHash } },
      { ...pin, payments: { ...pin.payments, provingKeyHash: pin.mission.provingKeyHash } },
      { ...pin, payments: { ...pin.payments, programHash: pin.mission.programHash } },
      { ...pin, payments: { ...pin.payments, circuitHash: pin.mission.circuitHash } },
    ])
      expect(() => testnetRpc(reader, p)).toThrow(LedgerError);
  });

  test("rejects substitutions in settlement evidence even with a well-formed success response", async () => {
    for (const mutation of [
      "contract",
      "asset",
      "sender",
      "recipient",
      "transfer",
      "credit",
      "debit",
      "divert",
      "return",
      "revision",
      "record",
      "eventId",
      "context",
      "duplicate",
      "success",
      "result",
      "authority",
      "key",
      "code",
      "job",
      "network",
      "head",
      "root",
    ] as const) {
      const f = fixture({ mutation });
      expect(await testnetRpc(f.reader, pin).settlement(f.bundle, pin), mutation).toEqual({
        result: "mismatch",
      });
    }
  });

  test("checks every public confirmation attribute, proof bytes and trusted release selection", async () => {
    const f = fixture();
    const client = testnetRpc(f.reader, pin);
    const wrongProof = structuredClone(f.bundle);
    wrongProof.proof!.proof.pi_a[0] = "99";
    for (const copy of [
      ...[{ eventIndex: 0 }, { ledger: 51 }, { hash: "aa".repeat(32) }].map((change) => ({
        ...f.bundle,
        confirmed: { ...f.confirmed, ...change },
      })),
      { ...f.bundle, settledAt: 301, confirmed: { ...f.confirmed, closedAt: 301 } },
      wrongProof,
    ])
      expect(await client.settlement(copy, pin)).toEqual({ result: "mismatch" });
    expect(await client.settlement(f.bundle, { ...pin, coreHash: "ab".repeat(32) })).toEqual({
      result: "mismatch",
    });
    expect(() => settlementEvent(f.transaction, pin, f.action, { ...f.row, paid: 0n })).toThrow();
  });

  test("unavailable history, provider failures, failed transactions and contradicting indexes stay distinct", async () => {
    for (const mutation of ["missing", "stale"] as const) {
      const f = fixture({ mutation });
      expect(await testnetRpc(f.reader, pin).settlement(f.bundle, pin)).toEqual({
        result: "unavailable",
      });
    }
    const f = fixture();
    const client = testnetRpc(f.reader, pin);
    f.reader.getTransaction = async () => ({
      ...f.transaction,
      status: rpc.Api.GetTransactionStatus.NOT_FOUND,
    });
    expect(await client.settlement(f.bundle, pin)).toEqual({ result: "unavailable" });
    f.reader.getTransaction = async () => ({
      ...f.transaction,
      status: rpc.Api.GetTransactionStatus.FAILED,
    });
    expect(await client.settlement(f.bundle, pin)).toEqual({ result: "mismatch" });
    f.reader.getTransaction = async () => ({
      ...f.transaction,
      events: { contractEventsXdr: [[]], transactionEventsXdr: [] },
    });
    expect(await client.settlement(f.bundle, pin)).toEqual({ result: "mismatch" });
    f.reader.getTransaction = async () => {
      throw Error("private provider message");
    };
    expect(await client.settlement(f.bundle, pin)).toEqual({ result: "unavailable" });
    await expect(client.confirmSettlement(f.confirmed.hash, f.action)).rejects.toMatchObject({
      code: "RPC_UNAVAILABLE",
    });
  });
});

describe("receipts older than the RPC's transaction history", () => {
  test("match the contract record for every source, partial claim, correction and refund", async () => {
    for (const source of ["simulator", "contract", "observer"] as const)
      for (const [prior, close] of [
        [false, false],
        [true, true],
        [false, true],
        [true, false],
      ] as const) {
        if (source === "simulator" && prior && !close) continue;
        const { client, bundle, confirmed, action } = forgotten({ source, prior, close });
        expect(await client.settlement(bundle, pin)).toEqual({
          result: "recorded",
          latest: prior ? 2 : 1,
        });
        // The transaction itself stays unconfirmed for anyone who asks for it by hash.
        await expect(client.confirmSettlement(confirmed.hash, action)).rejects.toMatchObject({
          code: "HISTORY_UNAVAILABLE",
        });
      }
  });

  test("a superseded revision keeps its own row and stays historical", async () => {
    const { client, bundle } = forgotten({ historical: true });
    expect(await checkReceipt(bundle, { pin, settlement: client.settlement })).toMatchObject({
      ledger: "recorded",
      freshness: "historical",
    });
  });

  test("a well-formed receipt that disagrees with any stored field is a mismatch", async () => {
    const flight = forgotten();
    const { bundle } = flight;
    const at = (change: object, settledAt = 300) => ({
      ...bundle,
      settledAt,
      confirmed: { ...bundle.confirmed, ...change },
    });
    // A complete forgery: the full bonus, with outcome, fees, increase and signal all agreeing.
    const bonus = structuredClone(bundle);
    Object.assign(bonus, {
      outcome: 1,
      delta: "1000000000",
      fees: { ...bundle.fees, paid: "1000000000", held: "0" },
    });
    bonus.proof!.publicSignals[0] = "1";
    for (const copy of [
      bonus,
      at({ ledger: 49 }),
      at({ ledger: 51 }),
      at({ closedAt: 301 }, 301),
      fixture({ evidenceRoot: "124" }).bundle,
      fixture({ policyRoot: "43" }).bundle,
      { ...bundle, agreement: { ...bundle.agreement, openedAt: 101 } },
    ]) {
      // The file itself is consistent, so only the contract can contradict it.
      expect(await flight.client.settlement(parseReceipt(copy), pin)).toEqual({ result: "mismatch" });
    }
    const repair = forgotten({ source: "contract", prior: true });
    const increase = parseReceipt({ ...repair.bundle, delta: "20000000" });
    expect(await repair.client.settlement(increase, pin)).toEqual({ result: "mismatch" });
    const refund = forgotten({ close: true });
    const fees = { ...refund.bundle.fees, paid: "750000000", refunded: "250000000" };
    const smaller = parseReceipt({ ...refund.bundle, fees });
    expect(await refund.client.settlement(smaller, pin)).toEqual({ result: "mismatch" });
    for (const mutation of ["code", "key", "authority", "network", "job", "head", "root"] as const) {
      const { client, bundle } = forgotten({ mutation });
      expect((await client.settlement(bundle, pin)).result, mutation).toBe("mismatch");
    }
    // The row and the job are each valid alone, but the job has paid less than the row says.
    const payout = forgotten({ source: "contract", mutation: "payout" });
    expect(await payout.client.settlement(payout.bundle, pin)).toEqual({ result: "mismatch" });
  });

  test("the stored row cannot reveal a substituted hash or event index", async () => {
    const { client, bundle } = forgotten();
    const confirmed = { ...bundle.confirmed!, hash: "ab".repeat(32), eventIndex: 7 };
    expect(await client.settlement({ ...bundle, confirmed }, pin)).toEqual({
      result: "recorded",
      latest: 1,
    });
  });

  test("a hash missing from history that still covers its ledger is never a match", async () => {
    const recent = forgotten({}, 50);
    expect(await recent.client.settlement(recent.bundle, pin)).toEqual({ result: "unavailable" });
    const moved = { ...recent.bundle, confirmed: { ...recent.confirmed, ledger: 51 } };
    expect(await recent.client.settlement(moved, pin)).toEqual({ result: "mismatch" });
  });

  test("an outage and archived, missing or restored entries stay unavailable", async () => {
    const down = forgotten();
    let reads = 0;
    down.reader.getLedgerEntries = async () => {
      reads++;
      throw Error("private provider message");
    };
    expect(await down.client.settlement(down.bundle, pin)).toEqual({ result: "unavailable" });
    expect(reads).toBe(1);
    down.reader.getTransaction = async () => {
      throw Error("private provider message");
    };
    expect(await down.client.settlement(down.bundle, pin)).toEqual({ result: "unavailable" });
    expect(reads).toBe(1);

    const absent = forgotten({ mutation: "missing" });
    expect(await absent.client.settlement(absent.bundle, pin)).toEqual({ result: "unavailable" });
    for (const change of [{ liveUntilLedgerSeq: 54 }, { lastModifiedLedgerSeq: undefined }]) {
      const f = forgotten();
      const entries = f.reader.getLedgerEntries;
      f.reader.getLedgerEntries = async (...keys) => ({
        entries: (await entries(...keys)).entries.map((e) => ({ ...e, ...change })),
        latestLedger: 55,
      });
      expect(await f.client.settlement(f.bundle, pin)).toEqual({ result: "unavailable" });
    }
    // One retained ledger gives no pace to date the row by.
    const single = forgotten({}, 55);
    expect(await single.client.settlement(single.bundle, pin)).toEqual({ result: "unavailable" });
  });

  test("a restored row proves no ledger, and an original row exposes any false one", async () => {
    const check = (settled: number, written: number, window: object = {}) => {
      const { reader, client, bundle, confirmed } = forgotten();
      const entries = reader.getLedgerEntries;
      reader.getLedgerEntries = async (...keys) => ({
        entries: (await entries(...keys)).entries.map((e) => ({ ...e, lastModifiedLedgerSeq: written })),
        latestLedger: 820_960,
      });
      const lookup = forget(700_001, 820_960, settled);
      reader.getTransaction = async (hash) => ({ ...(await lookup(hash)), ...window });
      return async (ledger: number) =>
        (await client.settlement({ ...bundle, confirmed: { ...confirmed, ledger } }, pin)).result;
    };
    // The first ledger at which Stellar could evict and restore a row, then a much later one.
    for (const written of [180_050, 600_000]) {
      const restored = check(50, written);
      // Neither the true ledger nor a copy rewritten to the restore can be confirmed.
      for (const ledger of [50, 49, written]) expect(await restored(ledger)).toBe("unavailable");
    }
    // Without a usable clock, the RPC cannot tell a restore from the original write.
    for (const window of [
      { latestLedgerCloseTime: 0, oldestLedgerCloseTime: 0 },
      { latestLedgerCloseTime: 300, oldestLedgerCloseTime: 900 },
      { latestLedgerCloseTime: undefined },
    ])
      expect(await check(50, 600_000, window)(600_000)).toBe("unavailable");
    const original = check(600_000, 600_000);
    expect(await original(600_000)).toBe("recorded");
    for (const ledger of [599_999, 600_001, 420_000, 50])
      expect(await original(ledger)).toBe("mismatch");
  });
});
