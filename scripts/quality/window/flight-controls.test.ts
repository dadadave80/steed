// SPDX-License-Identifier: GPL-3.0-only
import { expect, test } from "bun:test";
import type { rpc } from "@stellar/stellar-sdk";
import { simulationCode } from "./flight-controls";

const code = (body: Record<string, unknown>) =>
  simulationCode({
    latestLedger: 16,
    events: [],
    ...body,
  } as unknown as rpc.Api.SimulateTransactionResponse);

test("Flight controls require the precise Stellar simulation result", () => {
  expect(code({ error: "HostError: Error(Contract, #6)\nEvent log" })).toBe(6);
  expect(code({ error: "Error(Contract, #3)" })).toBe(3);
  expect(code({ error: "Error(Contract, #14)" })).toBe(14);
  expect(code({ error: "HostError: Error(Crypto, InvalidInput)" })).toBe("signature");
  expect(code({ error: "Connection failed\nHostError: Error(Contract, #6)" })).toBeNull();
  expect(code({ error: "Error(Contract, #3)", result: {} })).toBeNull();
  expect(code({ error: "Error(Contract, #3)", restorePreamble: {} })).toBeNull();
  expect(code({ error: "Error(Contract, #6)", latestLedger: 0 })).toBeNull();
  expect(code({ error: "Timeout" })).toBeNull();
  expect(code({})).toBeNull();
});
