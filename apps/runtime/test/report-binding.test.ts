import { expect, test } from "bun:test";
import { Hono } from "hono";
import { runtimeConfig } from "../src/config";
import { privateReports, reportTransport } from "../src/reports";

const origin = "https://preview.invalid";
const path = "/api/v1/paid/v1/reports/" + "a".repeat(64);
const env = {
  STEED_HOSTED: "1",
  STEED_NETWORK: "testnet",
  STEED_SERVICE: "worker",
  STEED_ORIGIN: origin,
  STEED_TESTNET_CONFIG: "synthetic",
  STEED_TESTNET_PIN: "1".repeat(64),
  STEED_DATABASE_URL: "postgresql://postgres.invalid/test?sslmode=require",
  STEED_DATABASE_KEY: "01".repeat(32),
  STEED_WORKER_SECRET: "02".repeat(32),
};

test("a worker must have a valid, independent binding, even in read-only mode", () => {
  for (const value of [
    undefined,
    "",
    origin,
    origin + "/paid/",
    "http://public.invalid",
    "file:///reports",
    "https://user:pass@service.invalid",
    "https://service.invalid/?a=1",
    "https://service.invalid/#part",
  ])
    expect(() => runtimeConfig({ ...env, STEED_PAID_URL: value })).toThrow("STEED_PAID_URL");
  expect(() => reportTransport(origin, undefined)).toThrow("STEED_PAID_URL");
  expect(() => reportTransport(origin, new URL(origin))).toThrow("STEED_PAID_URL");
  const bound = runtimeConfig({ ...env, STEED_PAID_URL: "https://service.invalid/bind/opaque" });
  expect(bound.paidUrl?.href).toBe("https://service.invalid/bind/opaque/");
  expect(bound.workerUrl).toBeUndefined();
  const paid = runtimeConfig({ ...env, STEED_SERVICE: "paid" });
  expect(paid.workerUrl).toBeUndefined();
  expect(paid.paidUrl).toBeUndefined();
});

test("private transport forwards only exact report requests once and never forwards browser state", async () => {
  const sent: Request[] = [];
  const binding = new URL("https://service.invalid/bind/opaque/");
  const send = reportTransport(origin, binding, async (request) => {
    sent.push(request);
    throw Error("Private delivery failed");
  });
  for (const request of [
    new Request("https://other.invalid" + path),
    new Request(origin + path + "?q=1"),
    new Request(origin + path + "#fragment"),
    new Request(origin + path + "/extra"),
    new Request(origin + path, { method: "POST" }),
    new Request(origin + "/jobs"),
  ])
    await expect(send(request)).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
  expect(sent).toHaveLength(0);
  const request = new Request(origin + path, {
    headers: { cookie: "session", "x-forwarded-host": "other.invalid", "x-steed-case": "case" },
  });
  await expect(send(request)).rejects.toThrow("Private delivery failed");
  expect(sent).toHaveLength(1);
  expect(sent[0]!.url).toBe(binding.origin + "/bind/opaque" + path);
  expect(sent[0]!.redirect).toBe("error");
  expect([...sent[0]!.headers.entries()]).toEqual([["x-steed-case", "case"]]);
});

test("the bound seller restores only the configured resource and rejects malformed requests", async () => {
  let calls = 0;
  const router = new Hono();
  router.get("/v1/reports/:opaque", (c) => {
    calls++;
    return c.json({ url: c.req.url, headers: c.req.header() });
  });
  const app = privateReports(origin, router);
  for (const suffix of ["?case=other", "/more", "1", "%2F"])
    expect((await app.request(path + suffix)).status).toBe(404);
  expect((await app.request(path, { method: "POST" })).status).toBe(404);
  expect((await app.request("/jobs")).status).toBe(404);
  expect(calls).toBe(0);
  const response = await app.request("http://container.internal" + path, {
    headers: { "x-forwarded-host": "other.invalid", cookie: "session", "x-payment": "conflict" },
  });
  expect(await response.json()).toEqual({ url: origin + path, headers: { "x-payment": "conflict" } });
  expect(calls).toBe(1);
});
