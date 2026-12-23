import { ServiceError } from "@steed/db";
import { Hono } from "hono";

const report = /^\/api\/v1\/paid\/v1\/reports\/[a-f0-9]{64}$/;

function reportPath(request: Request, origin?: string) {
  const url = new URL(request.url);
  if (
    request.method !== "GET" ||
    !report.test(url.pathname) ||
    request.url !== (origin ?? url.origin) + url.pathname
  )
    return null;
  return url.pathname;
}

function reportHeaders(request: Request) {
  const headers = new Headers();
  // Preserve all payment headers, including conflicting ones that the seller must reject.
  for (const name of ["accept", "x-steed-case", "authorization", "payment-signature", "x-payment"]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

/** Only the network hop uses the binding. Challenge, credential and recovery use the HTTPS identity. */
export function reportTransport(
  origin: string,
  binding: URL | undefined,
  send: (request: Request) => Promise<Response> = fetch,
) {
  if (!binding || binding.origin === origin)
    throw Error("Missing or invalid Steed setting STEED_PAID_URL");
  return async (request: Request) => {
    const path = reportPath(request, origin);
    if (!path) throw new ServiceError("NOT_AUTHORIZED");
    return send(
      new Request(new URL(path.slice(1), binding), {
        headers: reportHeaders(request),
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(55_000),
      }),
    );
  };
}

/** Reconstitute the signed resource from configuration. Never use a forwarded host or scheme. */
export function privateReports(origin: string, router: Hono) {
  const canonical = new Hono().route("/api/v1/paid", router);
  return new Hono().get("/api/v1/paid/v1/reports/:opaque", (c) => {
    const path = reportPath(c.req.raw);
    if (!path) return c.notFound();
    return canonical.request(origin + path, { headers: reportHeaders(c.req.raw) });
  });
}
