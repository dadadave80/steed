import { inspect } from "node:util";
import { type FundingRoute, publicSponsorship, type Sponsorship } from "@steed/db";
import type { FundingGateway } from "@steed/testnet";

type Env = Readonly<Record<string, string | undefined>>;
export type RuntimeConfig = {
  role: "worker" | "api" | "combined" | "paid";
  port: number;
  hosted: boolean;
  /** An immutable preview has a disposable origin. Only sponsored guests can use it. */
  preview?: boolean;
  writing: boolean;
  origin: string;
  workerUrl?: URL;
  paidUrl?: URL;
  postgresUrl: string;
  databaseKey: Uint8Array;
  deliveryKey: Uint8Array;
  gateway?: { model: string; key: string; limit: number };
  sponsorship?: Sponsorship;
  fundingGateway?: FundingGateway;
  localModel?: string;
  apple?: boolean;
};
function missing(field: string): never {
  throw new Error("Missing or invalid Steed setting " + field);
}
/** Missing queue or status metadata cannot authorize a fresh Testnet start. */
export function matchesFundingRoute(route: FundingRoute | null | undefined, pin?: FundingRoute) {
  if (!pin) return route === null;
  return (
    route?.address === pin.address &&
    route.wasmHash === pin.wasmHash &&
    route.policyHash === pin.policyHash
  );
}
/** This pin is supplied by the sponsor operator, never by a receipt, agent or RPC. */
export function fundingGateway(input: string | undefined): FundingGateway | undefined {
  if (input === undefined) return;
  const fields = input.split(":");
  const [address, wasmHash, policyHash] = fields;
  if (
    fields.length !== 3 ||
    !address ||
    !/^C[A-Z2-7]{55}$/.test(address) ||
    !wasmHash ||
    !policyHash ||
    wasmHash === policyHash ||
    ![wasmHash, policyHash].every((hash) => /^[0-9a-f]{64}$/.test(hash) && !/^0+$/.test(hash))
  )
    missing("STEED_FUNDING_GATEWAY");
  return { address, wasmHash, policyHash };
}
function url(input: string | undefined, field: string) {
  try {
    return new URL(input ?? "");
  } catch {
    return missing(field);
  }
}
function integer(input: string | undefined, max: number, field: string) {
  if (!input || !/^[1-9]\d{0,5}$/.test(input) || Number(input) > max) missing(field);
  return Number(input);
}

// Stable hosted writes require explicit public sponsorship. Operator overrides can only
// tighten those ceilings. The durable store also keeps the strictest values seen per epoch.
const sponsorFields = {
  STEED_SPONSOR_EPOCH_XLM: "epochXlm",
  STEED_SPONSOR_HOUR_XLM: "hourXlm",
  STEED_SPONSOR_WORKSPACE_EPOCH_XLM: "workspaceEpochXlm",
  STEED_SPONSOR_WORKSPACE_HOUR_XLM: "workspaceHourXlm",
  STEED_SPONSOR_FEES_XLM: "feesXlm",
} as const satisfies Record<string, keyof Sponsorship>;

export function sponsorship(env: Env, requirePublic = false): Sponsorship | undefined {
  const mode = env.STEED_SPONSORSHIP;
  if (requirePublic && mode !== "public") missing("STEED_SPONSORSHIP");
  const limits = { ...publicSponsorship };
  for (const [field, value] of Object.entries(env)) {
    if (!field.startsWith("STEED_SPONSOR_") || value === undefined) continue;
    if (!Object.hasOwn(sponsorFields, field)) missing("STEED_SPONSOR_*");
    if (mode !== "public") missing("STEED_SPONSORSHIP");
    const key = sponsorFields[field as keyof typeof sponsorFields];
    limits[key] = integer(value, publicSponsorship[key], field);
  }
  if (mode === undefined) return;
  if (mode !== "public") missing("STEED_SPONSORSHIP");
  return limits;
}
function secret(input: string | undefined, field: string) {
  if (!input || !/^[a-f0-9]{64}$/.test(input) || /^0+$/.test(input)) missing(field);
  return Buffer.from(input, "hex");
}
const local = new Set(["localhost", "127.0.0.1", "[::1]"]);
// Vercel assigns the immutable deployment hostname after the build is submitted.
// Bind to the operator's project and team, never an incoming Host or Origin header.
function previewOrigin(env: Env, hosted: boolean) {
  const scope = env.STEED_PREVIEW_SCOPE;
  if (scope === undefined) return;
  const [project, team] = scope.split(":");
  const host = env.VERCEL_URL ?? "";
  const suffix = "-" + team + ".vercel.app";
  if (
    !hosted ||
    env.VERCEL_ENV !== "preview" ||
    (env.VERCEL_TARGET_ENV !== undefined && env.VERCEL_TARGET_ENV !== "preview") ||
    env.STEED_ORIGIN !== undefined ||
    !project ||
    !team ||
    scope !== project + ":" + team ||
    ![project, team].every((value) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(value)) ||
    host.length > 63 + ".vercel.app".length ||
    !host.startsWith(project + "-") ||
    !host.endsWith(suffix) ||
    !/^[a-z0-9]{9}$/.test(host.slice(project.length + 1, -suffix.length))
  )
    missing("STEED_PREVIEW_SCOPE or Vercel preview origin");
  return "https://" + host;
}
function binding(input: string | undefined, service: "worker" | "paid", base: URL) {
  const field = service === "worker" ? "STEED_WORKER_URL" : "STEED_PAID_URL";
  const address = url(input, field);
  if (
    address.username ||
    address.password ||
    /[?#]/.test(address.href) ||
    address.origin === base.origin ||
    !(
      address.protocol === "https:" ||
      (address.protocol === "http:" &&
        (local.has(address.hostname) ||
          address.hostname === service ||
          address.hostname.endsWith(".internal")))
    )
  )
    missing(field);
  // A service binding may include an opaque base path. Only append relative paths.
  if (!address.pathname.endsWith("/")) address.pathname += "/";
  return address;
}
export function runtimeConfig(env: Env): RuntimeConfig {
  if (env.STEED_NETWORK !== "testnet") missing("STEED_NETWORK");
  const hosted = env.STEED_HOSTED === "1";
  const role = env.STEED_SERVICE ?? (hosted ? undefined : "combined");
  if (role !== "api" && role !== "worker" && role !== "paid" && !(role === "combined" && !hosted))
    missing("STEED_SERVICE");
  const port = integer(env.PORT ?? (hosted ? "8080" : "4311"), 65535, "PORT");
  const preview = previewOrigin(env, hosted);
  const origin = preview ?? env.STEED_ORIGIN;
  const base = url(origin, "STEED_ORIGIN");
  if (
    base.origin !== origin ||
    !(
      base.protocol === "https:" ||
      (!hosted && base.protocol === "http:" && base.hostname === "localhost")
    )
  )
    missing("STEED_ORIGIN");
  if (hosted && local.has(base.hostname)) missing("STEED_ORIGIN");
  if (hosted && (!env.STEED_TESTNET_CONFIG || !env.STEED_TESTNET_PIN))
    missing("STEED_TESTNET_CONFIG or STEED_TESTNET_PIN");
  const database = url(env.STEED_DATABASE_URL, "STEED_DATABASE_URL");
  if (
    !["postgres:", "postgresql:"].includes(database.protocol) ||
    (hosted && local.has(database.hostname)) ||
    (!local.has(database.hostname) &&
      ["disable", "allow", "prefer"].includes(database.searchParams.get("sslmode") ?? ""))
  )
    missing("STEED_DATABASE_URL");
  const databaseKey = secret(env.STEED_DATABASE_KEY, "STEED_DATABASE_KEY");
  const deliveryKey = secret(env.STEED_WORKER_SECRET, "STEED_WORKER_SECRET");
  if (databaseKey.equals(deliveryKey)) missing("STEED_WORKER_SECRET must be independent");
  const workerUrl =
    role === "api" ? new URL("jobs", binding(env.STEED_WORKER_URL, "worker", base)) : undefined;
  const paidUrl = role === "worker" ? binding(env.STEED_PAID_URL, "paid", base) : undefined;
  const {
    STEED_GATEWAY_MODEL: model,
    STEED_GATEWAY_KEY: key,
    STEED_GATEWAY_LIMIT: limit,
    STEED_OLLAMA_MODEL: localModel,
  } = env;
  let gateway: RuntimeConfig["gateway"];
  if (model || key || limit) {
    if (!model || !key || key.length < 12 || localModel)
      missing("STEED_GATEWAY_MODEL, STEED_GATEWAY_KEY and STEED_GATEWAY_LIMIT");
    gateway = { model, key, limit: integer(limit, 1000, "STEED_GATEWAY_LIMIT") };
  }
  if (localModel && hosted) missing("STEED_OLLAMA_MODEL is local only");
  const apple = env.STEED_APPLE_PLANNER === "1";
  if (apple && (hosted || gateway || localModel))
    missing("STEED_APPLE_PLANNER must run locally by itself");
  if (env.STEED_TESTNET_WRITES && !["enabled", "disabled"].includes(env.STEED_TESTNET_WRITES))
    missing("STEED_TESTNET_WRITES");
  const writing = env.STEED_TESTNET_WRITES === "enabled";
  const config: RuntimeConfig = {
    role,
    port,
    hosted,
    preview: preview !== undefined,
    writing,
    origin: base.origin,
    workerUrl,
    paidUrl,
    postgresUrl: database.href,
    databaseKey,
    deliveryKey,
    sponsorship: sponsorship(env, hosted && writing && preview === undefined),
    fundingGateway: fundingGateway(env.STEED_FUNDING_GATEWAY),
    gateway,
    localModel,
    apple,
  };
  const hide = () => "[Steed runtime configuration]";
  Object.defineProperty(config, "toJSON", { value: hide });
  Object.defineProperty(config, inspect.custom, { value: hide });
  return config;
}
