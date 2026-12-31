import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { NextConfig } from "next";

if (typeof Bun === "undefined" || Bun.version !== "1.5.0")
  throw Error("Next.js must run under the pinned Bun runtime");
console.info("Next.js configuration · Bun", Bun.version);
const root = resolve(process.cwd(), "../..");
const api = process.env.STEED_API_ORIGIN ?? "http://127.0.0.1:" + (process.env.STEED_API_PORT ?? "4311");
const pin = createHash("sha256")
  .update(readFileSync(resolve(process.cwd(), "public/proofs/manifest.json")))
  .digest("hex");

const hosted = process.env.STEED_HOSTED === "1";
const archive = process.env.STEED_ARCHIVE_ONLY === "1";
const config: NextConfig = {
  ...(hosted ? { output: "standalone" as const } : {}),
  devIndicators: false,
  agentRules: false,
  experimental: { agentUpgrade: false },
  poweredByHeader: false,
  reactStrictMode: true,
  outputFileTracingRoot: root,
  turbopack: { root },
  env: {
    NEXT_PUBLIC_STEED_ARCHIVE: archive ? "1" : "0",
    NEXT_PUBLIC_PROOFS_HASH: pin,
    NEXT_PUBLIC_SPLIT_PROOFS: hosted ? "1" : "0",
    NEXT_PUBLIC_STEED_SHIP_FAKE: !hosted && !archive && process.env.STEED_SHIP_FAKE === "1" ? "1" : "0",
  },
  async rewrites() {
    if (hosted || archive) return [];
    return [{ source: "/api/v1/:path*", destination: api + "/api/v1/:path*" }];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          {
            key: "Permissions-Policy",
            value:
              "camera=(), microphone=(), geolocation=(), publickey-credentials-create=(self), publickey-credentials-get=(self)",
          },
          {
            key: "Content-Security-Policy",
            // The pages talk to this site, to Stellar's Testnet node and to its faucet. blob: is for files they make
            // themselves. A script that got in anyway has nowhere else to send what it finds.
            value:
              "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'; worker-src 'self' blob:; connect-src 'self' blob: https://soroban-testnet.stellar.org https://friendbot.stellar.org",
          },
        ],
      },
      {
        source: "/proofs/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=0, must-revalidate" }],
      },
    ];
  },
};
export default config;
