// Deliberately no browser globals, persistence or requests. Only measurements leave these helpers.
import type { ProofTiming } from "@steed/prover-worker";

export function localDiagnostics(env: Readonly<Record<string, string | undefined>>) {
  return (
    env.STEED_LOCAL_DIAGNOSTICS === "1" &&
    env.STEED_HOSTED !== "1" &&
    env.STEED_ARCHIVE_ONLY !== "1" &&
    !env.VERCEL &&
    !env.VERCEL_ENV
  );
}

export function optedIn({
  protocol,
  hostname,
  pathname,
  search,
}: Pick<Location, "protocol" | "hostname" | "pathname" | "search">) {
  return (
    (protocol === "http:" || protocol === "https:") &&
    ["localhost", "127.0.0.1", "[::1]"].includes(hostname) &&
    pathname === "/" &&
    search === "?measure=1"
  );
}

const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
export type ClaimSample = ProofTiming & { confirmationMs: number };
export function claimSample(key: readonly unknown[], value: unknown): ClaimSample | null {
  if (
    key.length !== 5 ||
    key[0] !== "private" ||
    key[2] !== "timing" ||
    !value ||
    typeof value !== "object"
  )
    return null;
  const { loadMs, witnessMs, proveMs, verifyMs, totalMs, confirmationMs } =
    value as Partial<ClaimSample>;
  if (
    !valid(loadMs) ||
    !valid(witnessMs) ||
    !valid(proveMs) ||
    !valid(verifyMs) ||
    !valid(totalMs) ||
    !valid(confirmationMs)
  )
    return null;
  return { loadMs, witnessMs, proveMs, verifyMs, totalMs, confirmationMs };
}

export function summary(values: number[]) {
  const sorted = values.filter(valid).sort((a, b) => a - b);
  const count = sorted.length;
  if (!count) return null;
  const mid = Math.floor(count / 2);
  return { count, median: (sorted[mid]! + sorted[count - 1 - mid]!) / 2, worst: sorted[count - 1]! };
}

// Match Event Timing to captured trusted activations using the monotonic start only.
// Browser-reported durations are thresholded. Never pool them with the frame estimates.
export class Clicks {
  private samples: { start: number; frame?: number; paint?: number }[] = [];
  begin(start: number) {
    if (!valid(start)) return;
    this.samples.push({ start });
    if (this.samples.length > 50) this.samples.shift();
  }
  frame(start: number, end: number) {
    const item = this.samples.findLast((s) => s.start === start);
    if (item && valid(end) && end >= start) item.frame = end - start;
  }
  paint(start: number, duration: number) {
    const item = this.samples.findLast((s) => Math.abs(s.start - start) < 1);
    if (!item || !valid(duration)) return false;
    item.paint = duration;
    return item.frame !== undefined;
  }
  snapshot() {
    const complete = this.samples.filter((s) => s.frame !== undefined);
    return {
      frames: summary(complete.map((s) => s.frame!)),
      paints: summary(complete.flatMap((s) => s.paint ?? [])),
      latestFrame: complete.at(-1)?.frame,
      latestPaint: complete.at(-1)?.paint,
    };
  }
  clear() {
    this.samples = [];
  }
}

export type Files = { transferred: number; reused: number; unknown: number; bytes: number };
function emptyFiles(): Files {
  return { transferred: 0, reused: 0, unknown: 0, bytes: 0 };
}
type Resource = Pick<
  PerformanceResourceTiming,
  "name" | "encodedBodySize" | "transferSize" | "decodedBodySize"
> & { deliveryType?: string; responseStatus?: number; workerStart?: number; startTime?: number };
const staticFile =
  /^\/(?:_next\/static\/(?:chunks|media)\/[^?#]+\.(?:js|css|woff2?)|exhibits\/(?:dispatch|disbursement)\.(?:glb|webp)|bay\/(?:ortho\.jpg|relief\.png))$/;
const proofFile =
  /^\/proofs\/(?:manifest\.json|worker\.js|(?:mission|payments)\.(?:wasm|zkey|vk\.json))$/;

// Only fixed, same-origin public files. Skip service-worker ambiguity and missing size data.
// A connection or a revalidation is not enough to infer an uncached response body.
export function files(rows: Resource[], origin: string, group: "home" | "proof", since = 0): Files {
  let totals = emptyFiles();
  for (const row of rows) {
    if ((row.startTime ?? 0) < since || !row.name.startsWith(`${origin}/`)) continue;
    const file = row.name.slice(origin.length);
    if (!(group === "home" ? staticFile : proofFile).test(file)) continue;
    if (file === "/proofs/manifest.json") totals = emptyFiles();
    const { transferSize: wire, encodedBodySize: encoded, decodedBodySize: decoded } = row;
    if (valid(decoded)) totals.bytes += decoded;
    if (row.deliveryType === "cache" || row.responseStatus === 304) totals.reused++;
    else if (row.workerStart || !valid(wire) || !valid(encoded) || !valid(decoded) || !decoded)
      totals.unknown++;
    else if (wire === 0 && encoded > 0) totals.reused++;
    else if (encoded > 0 && wire > encoded) totals.transferred++;
    else totals.unknown++;
  }
  return totals;
}
