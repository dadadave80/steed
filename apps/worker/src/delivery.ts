import { createHmac } from "node:crypto";
import { equalToken, type Store } from "@steed/db";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Worker } from "./index.ts";

interface DeliveryOptions {
  store: Store;
  worker: Worker;
  secret: Uint8Array;
  /** Identities other than this deployment are never used for a lookup. */
  maxAge?: number;
}

function signature(secret: Uint8Array, epoch: string, time: string, body: string) {
  if (secret.byteLength < 32) throw new Error("Use an independent 32-byte delivery key");
  return createHmac("sha256", secret)
    .update(["steed-worker-v1", "POST", "/jobs", epoch, time, body].join("\n"))
    .digest("base64url");
}

export function signDelivery(
  operationId: string,
  epoch: string,
  secret: Uint8Array,
  now = Math.floor(Date.now() / 1000),
) {
  const body = JSON.stringify({ version: 1, operationId });
  const time = String(now);
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-steed-time": time,
      "x-steed-signature": signature(secret, epoch, time, body),
    },
    body,
  };
}

export function createDeliveryApp({ store, worker, secret, maxAge = 60 }: DeliveryOptions) {
  if (secret.byteLength < 32) throw new Error("Use an independent 32-byte delivery key");
  const app = new Hono();
  app.onError((_error, c) => c.json({ error: "DELIVERY_UNAVAILABLE" }, 503));
  app.post("/jobs", bodyLimit({ maxSize: 1024 }), async (c) => {
    const time = c.req.header("x-steed-time") ?? "";
    const mac = c.req.header("x-steed-signature") ?? "";
    const body = await c.req.text();
    if (
      !/^\d{1,12}$/.test(time) ||
      Math.abs(store.now() - Number(time)) > maxAge ||
      !equalToken(signature(secret, store.epoch, time, body), mac)
    ) {
      return c.json({ error: "NOT_AUTHORIZED" }, 403);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return c.json({ error: "BAD_REQUEST" }, 400);
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Object.keys(parsed).length !== 2 ||
      !("version" in parsed) ||
      parsed.version !== 1 ||
      !("operationId" in parsed) ||
      typeof parsed.operationId !== "string" ||
      !/^[a-f0-9-]{36}$/.test(parsed.operationId)
    ) {
      return c.json({ error: "BAD_REQUEST" }, 400);
    }
    // An authenticated duplicate acknowledges without restarting the operation.
    const processed = await worker.runOnce(parsed.operationId);
    return c.json({ processed }, 200);
  });
  return app;
}
