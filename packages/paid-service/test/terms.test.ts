import { expect, test } from "bun:test";
import { openStore } from "@steed/db";
import { Keypair, rpc, StrKey } from "@stellar/stellar-sdk";
import { decodePaymentRequiredHeader, encodePaymentRequiredHeader } from "@x402/core/http";
import { Challenge } from "mppx";
import { mppRail } from "../src/mpp.ts";
import { x402Rail } from "../src/x402.ts";
import { fixtureLedger } from "./ledger.ts";

test("T19 · both buyers reject price, seller, asset, location, expiry and network substitutions before authorizing", async () => {
  const fixture = fixtureLedger();
  const store = await openStore({ sqlitePath: ":memory:" });
  try {
    const { config } = fixture;
    const parties = { from: config.buyer.publicKey(), to: config.seller };
    const server = new rpc.Server(config.rpcUrl);
    const url = config.origin + "/api/v1/paid/v1/reports/" + "d".repeat(64);
    const x = x402Rail({ ...config, parties, server });
    const m = mppRail({
      ...config,
      parties,
      server,
      feePayer: config.mppFeePayer,
      realm: new URL(url).host,
      secretKey: crypto.randomUUID(),
      store: store.cas("mpp"),
    });
    const wrongAccount = Keypair.random().publicKey();
    const wrongAsset = StrKey.encodeContract(new Uint8Array(32));
    const xChallenge = decodePaymentRequiredHeader(
      (await x.accept(new Request(url))).headers.get("payment-required")!,
    );
    for (const patch of [
      { network: "stellar:pubnet" as const },
      { payTo: wrongAccount },
      { amount: "100001" },
      { asset: wrongAsset },
      { maxTimeoutSeconds: 0 },
      { extra: { areFeesSponsored: false } },
    ]) {
      const header = encodePaymentRequiredHeader({
        ...xChallenge,
        accepts: [{ ...xChallenge.accepts[0]!, ...patch }],
      });
      await expect(
        x.sign(new Response(null, { status: 402, headers: { "payment-required": header } }), url),
      ).rejects.toThrow();
    }
    await expect(x.sign(await x.accept(new Request(url)), url + "/substitute")).rejects.toThrow();
    const mChallenge = Challenge.deserialize(
      (await m.accept(new Request(url))).headers.get("www-authenticate")!,
    );
    for (const patch of [
      { recipient: wrongAccount },
      { amount: "100001" },
      { currency: wrongAsset },
      { externalId: "another" },
      { methodDetails: { ...(mChallenge.request.methodDetails as object), network: "stellar:pubnet" } },
    ]) {
      const header = Challenge.serialize({
        ...mChallenge,
        request: { ...mChallenge.request, ...patch },
      });
      await expect(
        m.sign(new Response(null, { status: 402, headers: { "www-authenticate": header } }), url),
      ).rejects.toThrow();
    }
    const expired = Challenge.serialize({ ...mChallenge, expires: new Date(0).toISOString() });
    await expect(
      m.sign(new Response(null, { status: 402, headers: { "www-authenticate": expired } }), url),
    ).rejects.toThrow();
    expect(fixture.state.nonce).toBe(1n);
    expect(fixture.state.broadcasts).toBe(0);
  } finally {
    await store.close();
    fixture.close();
  }
});
