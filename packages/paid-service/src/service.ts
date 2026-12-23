import { createHmac } from "node:crypto";
import { NATIVE } from "@steed/chain";
import {
  type Attempt,
  type Effect,
  type EffectJournal,
  equalToken,
  type ReportExpiry,
  ServiceError,
  type Store,
} from "@steed/db";
import { reconcile } from "@steed/payment-agent";
import { ledgerTimestamp } from "@steed/sdk/rpc";
import { type Keypair, rpc, StrKey } from "@stellar/stellar-sdk";
import { readLimitedText } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import { Hono } from "hono";
import { z } from "zod";
import { mppAuthorization, mppRail } from "./mpp.ts";
import { PRICE, PROVIDER, type Rail, type ServiceReceipt } from "./receipt.ts";
import {
  checkNetwork,
  confirmTransfer,
  digest,
  NETWORK,
  now,
  requirePayment,
  type SignedCharge,
  TTL,
} from "./transfer.ts";
import { x402Authorization, x402Rail } from "./x402.ts";

const prefix = "/api/v1/paid";
const hashPattern = /^[a-f0-9]{64}$/;
const pending = () => new ServiceError("PENDING_CHAIN");
const unavailable = () => new ServiceError("SERVICE_UNAVAILABLE");
const credentialKey = (rail: Rail) => (rail === "x402" ? "payment-signature" : "authorization");
const offerKey = (rail: Rail) => (rail === "x402" ? "payment-required" : "www-authenticate");
const confirmedReceipt = z.strictObject({
  status: z.literal("confirmed"),
  rail: z.enum(["x402", "mpp"]),
  provider: z.literal(PROVIDER),
  priceStroops: z.literal(PRICE),
  chargedStroops: z.literal(PRICE),
  asset: z.literal("XLM"),
  hash: z.string().regex(hashPattern),
  ledger: z.int().positive(),
});
type Confirmed = z.infer<typeof confirmedReceipt>;

export interface PaidServiceOptions {
  store: Pick<Store, "cas" | "epoch" | "network"> & Partial<Pick<Store, "resolveQuarantinedReport">>;
  /** A dedicated machine-payment identity. Never reuse the principal or provider fee account. */
  buyer: Keypair;
  seller: string;
  origin: string;
  secret: Uint8Array;
  /** Supplying a dedicated fee payer enables the second, sponsored Charge rail. */
  mppFeePayer?: Keypair;
  rpcUrl?: string;
  horizonUrl?: string;
  facilitator?: FacilitatorClient;
  transport?: (request: Request) => Promise<Response>;
  /** Check deployment health only after authenticating the complete report request. */
  beforeReport?: () => Promise<void>;
}
export interface Purchase {
  caseId: string;
  rail: Rail;
  effects: EffectJournal;
  confirmed: readonly number[];
}
const sealedCredential = z.strictObject({
  rail: z.enum(["x402", "mpp"]),
  credential: z.string().min(1).max(49152),
  authHash: z.string().regex(hashPattern),
  expires: z.int().gt(TTL),
});
type Authorization = { rail: Rail; authHash: string; started: number };
type ChargeRecord = Authorization & {
  candidate?: string;
  /** Existing rows can hold an unverified legacy hash. Only a receipt makes it final. */
  hash?: string;
  receipt?: Confirmed;
};

function sameAuthorization(a: Authorization, b: Authorization) {
  requirePayment(a.rail === b.rail && a.authHash === b.authHash);
}

function snapshot(count: number) {
  return reconcile(Array.from({ length: count }, (_, index) => index));
}

function endpoint(url: string) {
  const parsed = new URL(url);
  requirePayment(parsed.protocol === "https:" && !parsed.username && !parsed.password);
  return parsed;
}

export function createPaidService(options: PaidServiceOptions) {
  const { store, buyer, seller, origin, mppFeePayer } = options;
  const parties = { from: buyer.publicKey(), to: seller };
  const host = endpoint(origin);
  requirePayment(
    host.origin === origin &&
      options.secret.byteLength === 32 &&
      store.network === "testnet" &&
      buyer.canSign() &&
      StrKey.isValidEd25519PublicKey(seller) &&
      seller !== parties.from &&
      (!mppFeePayer ||
        (mppFeePayer.canSign() && ![parties.from, seller].includes(mppFeePayer.publicKey()))),
  );
  const secret = Buffer.from(options.secret);
  const mac = (label: string, ...data: (string | number)[]) =>
    createHmac("sha256", secret)
      .update(JSON.stringify([label, store.epoch, ...data]))
      .digest("hex");
  const alias = (caseId: string) => {
    requirePayment(/^[A-Za-z0-9_-]{8,128}$/.test(caseId));
    return mac("case-v1", caseId);
  };
  const url = (opaque: string) => `${origin}${prefix}/v1/reports/${opaque}`;
  // The private transport rewrites the network host. The buyer and seller must
  // agree on the original HTTPS identity before either side accepts a challenge.
  const requestMac = (opaque: string, rail: Rail, count: number, expires: number, credential: string) =>
    mac("request-v2", url(opaque), rail, count, expires, digest(credential));
  // The buyer can retain the authorization without winning the seller's submission slot.
  const buyers = store.cas<Authorization>("report.buyer.v1");
  const cases = store.cas<ChargeRecord>("report.case.v1");
  const references = store.cas<string>("report.reference.v1");
  const rpcUrl = endpoint(options.rpcUrl ?? "https://soroban-testnet.stellar.org").href;
  const horizonUrl = endpoint(options.horizonUrl ?? "https://horizon-testnet.stellar.org").href;
  const server = new rpc.Server(rpcUrl);
  const common = { buyer, parties, rpcUrl, server };
  const x402 = x402Rail({ ...common, horizonUrl, facilitator: options.facilitator });
  const mpp = mppFeePayer
    ? mppRail({
        ...common,
        feePayer: mppFeePayer,
        realm: host.host,
        secretKey: mac("mpp-v1"),
        store: store.cas("report.mpp.v1"),
      })
    : undefined;
  function adapter(rail: Rail) {
    const service = rail === "x402" ? x402 : mpp;
    if (!service) throw unavailable();
    return service;
  }

  async function bind(identity: string, opaque: string) {
    await references.update(identity, (prior) => {
      if (prior && prior !== opaque) throw new ServiceError("ALREADY_APPLIED");
      if (prior) return { op: "noop", result: undefined };
      return { op: "set", value: opaque, result: undefined };
    });
  }

  // One entitlement spans both rails and every later revision of the case.
  const effectFor = (opaque: string): Effect => ({
    name: "report.v1",
    source: parties.from,
    fingerprint: JSON.stringify([opaque, origin, NETWORK, NATIVE, PRICE, seller]),
  });

  function original(opaque: string, saved: Attempt) {
    // The lease-bound encrypted attempt is the only source of recovery authority. Check
    // its case, Testnet signature and transfer even after the live offer has expired.
    try {
      const charge = sealedCredential.parse(JSON.parse(saved.material));
      requirePayment(
        saved.validUntil === charge.expires && saved.reference === `report:${charge.authHash}`,
      );
      const window = { storedExpiry: charge.expires };
      const authorization =
        charge.rail === "x402"
          ? x402Authorization(charge.credential, url(opaque), parties, window)
          : mppAuthorization(charge.credential, url(opaque), parties, host.host, window);
      requirePayment(authorization.authHash === charge.authHash);
      return {
        ...charge,
        started: charge.expires - TTL,
        signatureExpirationLedger: authorization.expires,
      };
    } catch {
      throw new ServiceError("NOT_AUTHORIZED");
    }
  }

  async function remember(opaque: string, signed: SignedCharge) {
    const value: Authorization = {
      rail: signed.rail,
      authHash: signed.authHash,
      started: signed.expires - TTL,
    };
    await bind(`auth:${signed.authHash}`, opaque);
    await buyers.update(opaque, (prior) => {
      if (prior) {
        sameAuthorization(prior, value);
        requirePayment(prior.started === value.started);
        return { op: "noop", result: undefined };
      }
      return { op: "set", value, result: undefined };
    });
  }

  async function confirm(opaque: string, charge: ChargeRecord, hash: string) {
    requirePayment(hashPattern.test(hash));
    if (charge.receipt) {
      requirePayment(charge.receipt.hash === hash && charge.hash === hash);
      return charge.receipt;
    }
    // A facilitator may have returned an inner hash. A trusted candidate can replace
    // an unverified hint only after proving the original authorization was consumed.
    const receipt = confirmedReceipt.parse(await confirmTransfer(server, parties, { ...charge, hash }));
    await bind(`tx:${hash}`, opaque);
    return cases.update(opaque, (current) => {
      if (current) sameAuthorization(current, charge);
      if (current?.receipt) {
        requirePayment(current.receipt.hash === hash && current.hash === hash);
        return { op: "noop", result: current.receipt };
      }
      const { rail, authHash, started } = charge;
      return { op: "set", value: { rail, authHash, started, hash, receipt }, result: receipt };
    });
  }

  const reportBody = (opaque: string, count: number, receipt: Confirmed) =>
    JSON.stringify({
      caseId: opaque,
      assessment: snapshot(count),
      receipt,
    });
  const report = (opaque: string, count: number, receipt: Confirmed) => {
    const body = reportBody(opaque, count, receipt);
    return new Response(body, {
      headers: { "Content-Type": "application/json", "X-Steed-Report": mac("report-v1", body) },
    });
  };
  const router = new Hono();
  router.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  });
  router.onError((error, c) => {
    const status = error instanceof ServiceError ? error.status : 503;
    return c.json({ error: "Report unavailable" }, status);
  });
  router.get("/v1/reports/:opaque", async (c) => {
    const request = c.req.raw;
    const opaque = c.req.param("opaque");
    const [rail, n, time, signature, ...extra] = (request.headers.get("x-steed-case") ?? "").split(".");
    const count = Number(n),
      expires = Number(time);
    requirePayment(
      request.method === "GET" &&
        hashPattern.test(opaque) &&
        request.url === url(opaque) &&
        !extra.length &&
        (rail === "x402" || rail === "mpp") &&
        (count === 3 || count === 4) &&
        Number.isSafeInteger(expires) &&
        expires >= now() &&
        expires <= now() + TTL &&
        signature,
    );
    const credential = request.headers.get(credentialKey(rail)) ?? "";
    requirePayment(
      credential.length <= 49152 &&
        !request.headers.has("x-payment") &&
        !request.headers.has(credentialKey(rail === "x402" ? "mpp" : "x402")) &&
        equalToken(signature, requestMac(opaque, rail, count, expires, credential)),
    );
    await options.beforeReport?.();
    const prior = await cases.get(opaque);
    if (prior) {
      if (prior.receipt) return report(opaque, count, prior.receipt);
      const hint = prior.candidate ?? prior.hash;
      if (!hint) throw pending();
      return report(opaque, count, await confirm(opaque, prior, hint));
    }
    const expected = await buyers.get(opaque);
    if (!credential && expected) throw pending();
    const processor = adapter(rail);
    if (!credential) {
      const challenge = await processor.accept(request);
      if (challenge.status !== 402) throw unavailable();
      const name = offerKey(rail);
      const value = challenge.headers.get(name);
      requirePayment(value);
      return new Response(null, {
        status: 402,
        headers: {
          [name]: value,
          "x-steed-offer": mac("offer-v1", opaque, rail, count, signature, value),
        },
      });
    }

    await checkNetwork(server);
    const authHash = await processor.credentialHash(credential, request.url);
    const authorization: Authorization = { rail, authHash, started: expected?.started ?? now() };
    if (expected) sameAuthorization(expected, authorization);
    await bind(`auth:${authHash}`, opaque);
    // Leave the durable lock in place on any unknown outcome, including a lost facilitator response.
    const record = await cases.update<ChargeRecord>(opaque, (current) => {
      if (current) throw pending();
      return { op: "set", value: authorization, result: authorization };
    });
    const response = await processor.accept(request);
    const hash = processor.reference(response);
    requirePayment(hashPattern.test(hash));
    await cases.update(opaque, (current) => {
      requirePayment(current);
      sameAuthorization(current, record);
      if (current.receipt) return { op: "noop", result: undefined };
      return { op: "set", value: { ...current, candidate: hash }, result: undefined };
    });
    return report(opaque, count, await confirm(opaque, record, hash));
  });
  const local = new Hono().route(prefix, router);

  async function request(opaque: string, rail: Rail, count: number, credential = "") {
    const expires = now() + TTL;
    const signature = requestMac(opaque, rail, count, expires, credential);
    const req = new Request(url(opaque), {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      credentials: "omit",
      headers: {
        accept: "application/json",
        "x-steed-case": `${rail}.${count}.${expires}.${signature}`,
        ...(credential ? { [credentialKey(rail)]: credential } : {}),
      },
    });
    const response = await (options.transport ? options.transport(req) : local.request(req));
    if (response.status === 402) {
      const offer = response.headers.get(offerKey(rail));
      requirePayment(
        offer &&
          offer.length <= 16384 &&
          equalToken(
            mac("offer-v1", opaque, rail, count, signature, offer),
            response.headers.get("x-steed-offer") ?? "",
          ),
      );
    }
    return response;
  }

  async function read(response: Response, opaque: string, count: number) {
    if (!response.ok) throw pending();
    const text = await readLimitedText(response, 8192);
    requirePayment(equalToken(mac("report-v1", text), response.headers.get("x-steed-report") ?? ""));
    const receipt = confirmedReceipt.parse(JSON.parse(text).receipt);
    requirePayment(text === reportBody(opaque, count, receipt));
    return receipt;
  }

  async function buy({ caseId, rail, confirmed, effects }: Purchase): Promise<ServiceReceipt> {
    const opaque = alias(caseId);
    const count = confirmed.length;
    requirePayment(
      (rail === "x402" || rail === "mpp") &&
        (count === 3 || count === 4) &&
        confirmed.every((ticket, index) => ticket === index),
    );
    const effect = effectFor(opaque);
    let state = await effects.reserve(effect);
    if (state.phase === "rejected") throw new ServiceError("NOT_AUTHORIZED");
    let submitted = state.phase === "broadcast";
    try {
      if (state.phase === "confirmed") {
        const known = confirmedReceipt.parse(state.result);
        const refreshed = await read(await request(opaque, known.rail, count), opaque, count);
        requirePayment(JSON.stringify(refreshed) === JSON.stringify(known));
        return known;
      }
      if (state.phase === "reserved") {
        await checkNetwork(server);
        const processor = adapter(rail);
        const response = await request(opaque, rail, count);
        if (response.status !== 402) throw unavailable();
        const signed = await processor.sign(response, url(opaque));
        state = await effects.prepare(effect, {
          reference: `report:${signed.authHash}`,
          material: JSON.stringify(signed),
          validUntil: signed.expires,
        });
      }
      if (!state.attempt) throw pending();
      const attempt = original(opaque, state.attempt);
      let credential = "";
      if (state.phase === "prepared") {
        if (attempt.expires <= now()) throw new ServiceError("EXPIRED");
        if (await effects.beginBroadcast(effect)) credential = attempt.credential;
      }
      // A competing worker can win beginBroadcast, so either path now needs reconciliation.
      submitted = true;
      await remember(opaque, attempt);
      const receipt = await read(await request(opaque, attempt.rail, count, credential), opaque, count);
      requirePayment(receipt.rail === attempt.rail);
      const verified = await confirmTransfer(server, parties, {
        rail: attempt.rail,
        authHash: attempt.authHash,
        hash: receipt.hash,
        started: attempt.started,
      });
      requirePayment(verified.ledger === receipt.ledger);
      await effects.settle(effect, "confirmed", receipt);
      return receipt;
    } catch (error) {
      if (submitted) throw pending();
      if (error instanceof ServiceError) throw error;
      throw unavailable();
    }
  }

  return {
    router,
    buy,
    /** Supply a read-only journal scoped to the existing broadcast and lease.
     * The caller decides when both deadlines have elapsed. This never sends a credential. */
    async reportExpiry({
      caseId,
      rail,
      effects,
    }: {
      caseId: string;
      rail: Rail;
      effects: Pick<EffectJournal, "reserve">;
    }): Promise<ReportExpiry> {
      const opaque = alias(caseId);
      const state = await effects.reserve(effectFor(opaque));
      requirePayment(state.phase === "broadcast" && state.attempt);
      const { reference, validUntil } = state.attempt;
      const charge = original(opaque, state.attempt);
      requirePayment(charge.rail === rail);
      try {
        await checkNetwork(server);
        const latest = await server.getLatestLedger();
        const observedLedger = ledgerTimestamp(latest.sequence);
        if (observedLedger > 0xffff_ffff) throw unavailable();
        return {
          reference,
          validUntil,
          signatureExpirationLedger: charge.signatureExpirationLedger,
          observedLedger,
          observedAt: ledgerTimestamp(latest.closeTime),
        };
      } catch (error) {
        if (error instanceof ServiceError) throw error;
        throw unavailable();
      }
    },
    /** Trusted reconciliation only. No public route accepts a transaction reference. */
    async reconcileCharge({ caseId, hash }: { caseId: string; hash: string }) {
      const opaque = alias(caseId);
      const accepted = await cases.get(opaque);
      const buyer = await buyers.get(opaque);
      if (buyer && accepted) sameAuthorization(accepted, buyer);
      const prior = accepted ?? buyer;
      if (!prior) throw new ServiceError("NOT_FOUND");
      // A confirmed receipt is durable before cleanup. A crash between these writes can
      // retry the same hash even after the ledger has fallen out of the RPC history.
      const receipt = confirmedReceipt.parse(await confirm(opaque, prior, hash));
      requirePayment(receipt.rail === prior.rail && receipt.hash === hash);
      await store.resolveQuarantinedReport?.({
        runId: caseId,
        effect: effectFor(opaque),
        reference: `report:${prior.authHash}`,
        verify(saved, record) {
          const charge = original(opaque, saved);
          sameAuthorization(charge, prior);
          requirePayment(
            charge.signatureExpirationLedger === record.signatureExpirationLedger &&
              charge.started === prior.started,
          );
          return receipt;
        },
      });
      return receipt;
    },
  };
}
