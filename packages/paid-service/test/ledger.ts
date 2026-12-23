import { spyOn } from "bun:test";
import { NATIVE } from "@steed/chain";
import {
  Account,
  Address,
  FeeBumpTransaction,
  Horizon,
  Keypair,
  Networks,
  nativeToScVal,
  rpc,
  SorobanDataBuilder,
  StrKey,
  Transaction,
  xdr,
} from "@stellar/stellar-sdk";
import type { FacilitatorClient } from "@x402/core/server";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme as Facilitator } from "@x402/stellar/exact/facilitator";
import { mockSuccess } from "../../sdk/test/fixture.ts";
import { NETWORK, now } from "../src/transfer.ts";

/** Only replace transport-bound ledger reads and writes. Both Charge adapters sign and verify genuine Testnet XDR. */
export function fixtureLedger({ feeBump = false } = {}) {
  const buyer = Keypair.random(),
    seller = Keypair.random().publicKey(),
    mppFeePayer = Keypair.random();
  const signer = Keypair.random();
  const feeSource = Keypair.random();
  const url = "https://ledger.invalid";
  const state = {
    ledger: 9500,
    closeTime: String(now()),
    nonce: 1n,
    broadcasts: 0,
    verifies: 0,
    settles: 0,
    wrongEvent: false,
    wrongInvocation: false,
    network: String(Networks.TESTNET),
    delay: false,
    missing: false,
    lostSettlement: false,
    reportInnerHash: false,
    authorized: "",
  };
  const confirmed = new Map<string, rpc.Api.GetSuccessfulTransactionResponse>();
  function event() {
    return new xdr.ContractEvent({
      contractId: xdr.ContractId.fromXdrObject(StrKey.decodeContract(NATIVE)),
      ext: xdr.ExtensionPoint.v0(),
      type: xdr.ContractEventType.contract,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({
          topics: [
            xdr.ScVal.scvSymbol("transfer"),
            new Address(buyer.publicKey()).toScVal(),
            new Address(seller).toScVal(),
          ],
          data: nativeToScVal(state.wrongEvent ? 100001n : 100000n, { type: "i128" }),
        }),
      ),
    });
  }
  function auth(func: xdr.HostFunction) {
    if (func.type !== "hostFunctionTypeInvokeContract") throw new Error("Not a transfer");
    const invocation = func.invokeContract;
    const fn = xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(invocation);
    const root = new xdr.SorobanAuthorizedInvocation({ function: fn, subInvocations: [] });
    return new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
        new xdr.SorobanAddressCredentials({
          address: new Address(buyer.publicKey()).toScAddress(),
          nonce: state.nonce++,
          signatureExpirationLedger: 0,
          signature: xdr.ScVal.scvVoid(),
        }),
      ),
      rootInvocation: state.wrongInvocation
        ? new xdr.SorobanAuthorizedInvocation({ function: fn, subInvocations: [root] })
        : root,
    });
  }
  const spies = [
    spyOn(Horizon.Server.prototype, "ledgers").mockImplementation(() => {
      throw new Error("Use SDK ledger estimate");
    }),
    spyOn(rpc.Server.prototype, "getNetwork").mockImplementation(async () => ({
      passphrase: state.network,
      protocolVersion: "30",
    })),
    spyOn(rpc.Server.prototype, "getLatestLedger").mockImplementation(
      async () =>
        ({ sequence: state.ledger, closeTime: state.closeTime }) as rpc.Api.GetLatestLedgerResponse,
    ),
    spyOn(rpc.Server.prototype, "getAccount").mockImplementation(
      async (addr) => new Account(addr, String(state.ledger)),
    ),
    spyOn(rpc.Server.prototype, "simulateTransaction").mockImplementation(async (tx) => {
      const op = (tx as Transaction).operations[0];
      if (op?.type !== "invokeHostFunction") throw new Error("Not an invocation");
      return {
        id: "fixture",
        _parsed: true,
        latestLedger: state.ledger,
        events: [new xdr.DiagnosticEvent({ inSuccessfulContractCall: true, event: event() })],
        transactionData: new SorobanDataBuilder().setResourceFee(1000),
        minResourceFee: "1000",
        result: { auth: op.auth?.length ? op.auth : [auth(op.func)], retval: xdr.ScVal.scvVoid() },
      };
    }),
    spyOn(rpc.Server.prototype, "sendTransaction").mockImplementation(async (tx) => {
      const bumped = tx instanceof FeeBumpTransaction;
      if (bumped) {
        const sig = tx.signatures[0];
        if (
          !feeBump ||
          tx.feeSource !== feeSource.publicKey() ||
          tx.signatures.length !== 1 ||
          !sig ||
          !feeSource.verify(tx.hash(), sig.signature)
        )
          throw new Error("Invalid fee payer");
      }
      const inner = bumped ? tx.innerTransaction : tx;
      const sig = inner.signatures[0];
      if (
        inner.signatures.length !== 1 ||
        !sig ||
        !Keypair.fromPublicKey(inner.source).verify(inner.hash(), sig.signature)
      )
        throw new Error("Missing sponsored transaction signature");
      const hash = Buffer.from(tx.hash()).toString("hex");
      state.broadcasts++;
      state.ledger++;
      const result = mockSuccess([event()], [], xdr.ScVal.scvVoid(), bumped ? inner.hash() : undefined);
      confirmed.set(hash, {
        status: rpc.Api.GetTransactionStatus.SUCCESS,
        ledger: state.ledger,
        // Public RPC returns decimal strings despite the generated number type.
        createdAt: String(now()) as unknown as number,
        txHash: hash,
        envelopeXdr: tx.toEnvelope(),
        ...result,
        feeBump: bumped,
        applicationOrder: 1,
        latestLedger: state.ledger,
        latestLedgerCloseTime: now(),
        oldestLedger: 1,
        oldestLedgerCloseTime: now() - 500,
      });
      return { status: "PENDING", hash, latestLedger: state.ledger, latestLedgerCloseTime: now() };
    }),
    spyOn(rpc.Server.prototype, "getTransaction").mockImplementation(async (hash) => {
      if (state.missing || !confirmed.has(hash))
        return {
          status: rpc.Api.GetTransactionStatus.NOT_FOUND,
          txHash: hash,
          latestLedger: state.ledger,
          latestLedgerCloseTime: now(),
          oldestLedger: 1,
          oldestLedgerCloseTime: now() - 500,
        };
      const tx = confirmed.get(hash)!;
      return { ...tx, events: { contractEventsXdr: [[event()]], transactionEventsXdr: [] } };
    }),
  ];
  const sdk = new Facilitator([createEd25519Signer(signer.secret(), NETWORK)], {
    rpcConfig: { url, horizonUrl: url },
    areFeesSponsored: true,
    feeBumpSigner: feeBump ? createEd25519Signer(feeSource.secret(), NETWORK) : undefined,
  });
  const facilitator: FacilitatorClient = {
    getSupported: async () => ({
      kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK, extra: sdk.getExtra(NETWORK) }],
      extensions: [],
      signers: { "stellar:*": sdk.getSigners(NETWORK) },
    }),
    verify: async (payload, req) => {
      state.verifies++;
      return sdk.verify(payload, req);
    },
    settle: async (payload, req) => {
      state.settles++;
      const material = payload.payload.transaction;
      if (typeof material !== "string") throw new Error("Expected an exact Stellar payment");
      const authorized = new Transaction(material, Networks.TESTNET).toEnvelope();
      if (authorized.type !== "envelopeTypeTx") throw new Error("Unexpected payment envelope");
      state.authorized = authorized.value.tx.operations[0]!.toXdr("hex");
      const response = await sdk.settle(payload, req);
      if (state.lostSettlement) throw new Error("Facilitator reply lost after submission");
      if (state.reportInnerHash && response.success) {
        const result = confirmed.get(response.transaction)?.resultXdr.result;
        if (result?.type !== "txFeeBumpInnerSuccess") throw new Error("Missing fee bump");
        return { ...response, transaction: result.innerResultPair.transactionHash.toXdr("hex") };
      }
      if (state.delay) state.missing = true;
      return response;
    },
  };
  return {
    state,
    confirmed,
    source: signer.publicKey(),
    feeSource: feeSource.publicKey(),
    config: {
      buyer,
      seller,
      mppFeePayer,
      rpcUrl: url,
      horizonUrl: url,
      facilitator,
      origin: "https://case.invalid",
      secret: crypto.getRandomValues(new Uint8Array(32)),
    },
    close: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}
