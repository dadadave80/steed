import { NATIVE } from "@steed/chain";
import type { AtomicStore } from "@steed/db";
import { Mppx as Buyer, stellar as buyerMethod } from "@stellar/mpp/charge/client";
import { Expires, Mppx as Seller, stellar as sellerMethod } from "@stellar/mpp/charge/server";
import type { Keypair, rpc } from "@stellar/stellar-sdk";
import { Challenge, Credential, Receipt } from "mppx";
import { z } from "zod";
import { PRICE, PROVIDER } from "./receipt.ts";
import {
  type AuthorizationWindow,
  inspectXdr,
  NETWORK,
  now,
  type Parties,
  requirePayment,
  type SignedCharge,
  TTL,
} from "./transfer.ts";

const charge = z.object({
  amount: z.literal(PRICE),
  currency: z.literal(NATIVE),
  recipient: z.string(),
  externalId: z.string(),
  methodDetails: z.object({
    credentialTypes: z.tuple([z.literal("transaction")]),
    feePayer: z.literal(true),
    network: z.literal(NETWORK),
    reference: z.uuid(),
    issuedAt: z.iso.datetime(),
  }),
});
const caseOf = (url: string) => new URL(url).pathname.split("/").at(-1)!;

function terms(
  challenge: Challenge.Challenge,
  url: string,
  parties: Parties,
  realm: string,
  storedExpiry?: number,
) {
  requirePayment(
    challenge.intent === "charge" &&
      challenge.method === "stellar" &&
      challenge.realm === realm &&
      challenge.expires,
  );
  const request = charge.parse(challenge.request);
  const issued = Math.floor(Date.parse(request.methodDetails.issuedAt) / 1000);
  const expires = Math.floor(Date.parse(challenge.expires) / 1000);
  const at = now();
  requirePayment(
    expires > issued &&
      expires <= issued + TTL + 1 &&
      (storedExpiry === undefined
        ? issued >= at - TTL && issued <= at + 1 && expires > at
        : expires === storedExpiry) &&
      request.recipient === parties.to &&
      request.externalId === caseOf(url),
  );
  return expires;
}

export function mppAuthorization(
  credential: string,
  url: string,
  parties: Parties,
  realm: string,
  window: AuthorizationWindow,
) {
  const signed = Credential.deserialize(credential);
  terms(
    signed.challenge,
    url,
    parties,
    realm,
    "storedExpiry" in window ? window.storedExpiry : undefined,
  );
  requirePayment(signed.source === `did:pkh:${NETWORK}:${parties.from}`);
  const data = z
    .strictObject({ type: z.literal("transaction"), transaction: z.string().max(32768) })
    .parse(signed.payload);
  return inspectXdr(data.transaction, parties, window);
}

export function mppRail(config: {
  parties: Parties;
  buyer: Keypair;
  rpcUrl: string;
  server: rpc.Server;
  feePayer: Keypair;
  realm: string;
  secretKey: string;
  store: AtomicStore;
}) {
  const { parties, server, rpcUrl, realm } = config;
  const seller = Seller.create({
    realm,
    secretKey: config.secretKey,
    methods: [
      sellerMethod.charge({
        recipient: parties.to,
        currency: NATIVE,
        network: NETWORK,
        rpcUrl,
        feePayer: { envelopeSigner: config.feePayer },
        maxFeeBumpStroops: 100_000,
        store: config.store,
        challengeLifetimeSeconds: TTL,
        allowUnsignedPush: false,
      }),
    ],
  });
  // Never let a payment client intercept the rest of the process's fetch calls.
  const buyer = Buyer.create({
    polyfill: false,
    methods: [
      buyerMethod.charge({
        keypair: config.buyer,
        rpcUrl,
        mode: "pull",
        useUpgradedAuth: true,
      }),
    ],
  });
  const credentialHash = async (credential: string, url: string) =>
    mppAuthorization(credential, url, parties, realm, {
      ledger: (await server.getLatestLedger()).sequence,
    }).authHash;
  return {
    credentialHash,
    async accept(request: Request) {
      const result = await seller.charge({
        amount: "0.01",
        currency: NATIVE,
        recipient: parties.to,
        description: PROVIDER,
        externalId: caseOf(request.url),
        expires: Expires.seconds(TTL),
      })(request);
      return result.status === 402
        ? result.challenge
        : result.withReceipt(Response.json({ authorized: true }));
    },
    async sign(response: Response, url: string): Promise<SignedCharge> {
      const header = response.headers.get("www-authenticate");
      requirePayment(response.status === 402 && header && header.length <= 16384);
      const challenges = Challenge.deserializeList(header);
      requirePayment(challenges.length === 1 && challenges[0]);
      const expires = terms(challenges[0], url, parties, realm);
      const credential = await buyer.createCredential(response);
      return { rail: "mpp", credential, authHash: await credentialHash(credential, url), expires };
    },
    reference(response: Response) {
      const header = response.headers.get("payment-receipt");
      requirePayment(response.ok && header && header.length <= 8192);
      const ref = Receipt.deserialize(header);
      requirePayment(ref.status === "success" && ref.method === "stellar");
      return ref.reference;
    },
  };
}
