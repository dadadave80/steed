import { NATIVE } from "@steed/chain";
import { authorizeEntry, type Keypair, Networks, type rpc } from "@stellar/stellar-sdk";
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  decodePaymentSignatureHeader,
  encodePaymentSignatureHeader,
} from "@x402/core/http";
import { type FacilitatorClient, HTTPFacilitatorClient } from "@x402/core/server";
import { type PaymentRequirements, paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactStellarScheme as Buyer } from "@x402/stellar/exact/client";
import { ExactStellarScheme as Seller } from "@x402/stellar/exact/server";
import { Hono } from "hono";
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
  verifyEntry,
} from "./transfer.ts";

function terms(required: PaymentRequirements, parties: Parties) {
  requirePayment(
    required.scheme === "exact" &&
      required.network === NETWORK &&
      required.asset === NATIVE &&
      required.amount === PRICE &&
      required.payTo === parties.to &&
      required.maxTimeoutSeconds === TTL &&
      required.extra?.areFeesSponsored === true,
  );
}

export function x402Authorization(
  credential: string,
  url: string,
  parties: Parties,
  window: AuthorizationWindow,
) {
  const signed = decodePaymentSignatureHeader(credential);
  requirePayment(signed.x402Version === 2 && signed.resource?.url === url);
  terms(signed.accepted, parties);
  return inspectXdr(signed.payload.transaction, parties, window);
}

export function x402Rail(config: {
  parties: Parties;
  buyer: Keypair;
  rpcUrl: string;
  horizonUrl: string;
  server: rpc.Server;
  facilitator?: FacilitatorClient;
}) {
  const { parties, buyer, server } = config;
  const facilitator =
    config.facilitator ?? new HTTPFacilitatorClient({ url: "https://www.x402.org/facilitator" });
  const seller = new x402ResourceServer(facilitator).register(NETWORK, new Seller());
  // The protected resource returns only a marker until the independent ledger check completes.
  const createRoute = () =>
    new Hono()
      .use(
        "*",
        paymentMiddleware(
          {
            accepts: {
              scheme: "exact",
              network: NETWORK,
              price: { amount: PRICE, asset: NATIVE },
              payTo: parties.to,
              maxTimeoutSeconds: TTL,
            },
            description: PROVIDER,
            mimeType: "application/json",
          },
          seller,
        ),
      )
      .get("*", (c) => c.json({ authorized: true }));
  let route: ReturnType<typeof createRoute> | undefined;
  const credentialHash = async (credential: string, url: string) =>
    x402Authorization(credential, url, parties, { ledger: (await server.getLatestLedger()).sequence })
      .authHash;
  return {
    credentialHash,
    accept(request: Request) {
      route ??= createRoute();
      return route.request(request);
    },
    async sign(response: Response, url: string): Promise<SignedCharge> {
      const header = response.headers.get("payment-required");
      requirePayment(response.status === 402 && header && header.length <= 16384);
      const challenge = decodePaymentRequiredHeader(header);
      const required = challenge.accepts[0];
      requirePayment(
        challenge.x402Version === 2 &&
          challenge.resource.url === url &&
          challenge.accepts.length === 1 &&
          required,
      );
      terms(required, parties);
      const latest = (await server.getLatestLedger()).sequence;
      const expires = now() + TTL;
      const scheme = new Buyer(
        {
          address: parties.from,
          signAuthEntry: async () => {
            throw new Error("A scoped transfer invocation is required");
          },
          authorizeEntry: async (entry, _signer, until, passphrase) => {
            requirePayment(
              passphrase === Networks.TESTNET &&
                until > latest &&
                until <= latest + TTL + 10 &&
                now() < expires,
            );
            verifyEntry(entry, parties, false);
            return authorizeEntry(entry, buyer, until, passphrase);
          },
        },
        { url: config.rpcUrl, horizonUrl: config.horizonUrl },
      );
      const payment = await scheme.createPaymentPayload(2, required);
      const credential = encodePaymentSignatureHeader({
        ...payment,
        accepted: required,
        resource: challenge.resource,
      });
      return { rail: "x402", credential, authHash: await credentialHash(credential, url), expires };
    },
    reference(response: Response) {
      const header = response.headers.get("payment-response");
      requirePayment(response.ok && header && header.length <= 8192);
      const reference = decodePaymentResponseHeader(header);
      requirePayment(
        reference.success &&
          reference.network === NETWORK &&
          (!reference.payer || reference.payer === parties.from) &&
          (!reference.amount || reference.amount === PRICE),
      );
      return reference.transaction;
    },
  };
}
