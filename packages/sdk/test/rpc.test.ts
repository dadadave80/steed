import { describe, expect, test } from "bun:test";
import { asHex, keyArg, NATIVE } from "@steed/chain";
import { checkReceipt } from "@steed/sdk/check";
import {
  invocationEffects,
  LedgerError,
  settlementEvent,
  testnetRpc,
  transferEffect,
} from "@steed/sdk/rpc";
import { hash, rpc } from "@stellar/stellar-sdk";
import { release } from "../src/pins";
import { fixture, pin } from "./fixture";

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
