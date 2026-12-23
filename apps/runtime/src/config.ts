import { inspect } from "node:util";
import type { FundingRoute } from "@steed/db";
import type { FundingGateway } from "@steed/testnet";

type Env = Readonly<Record<string, string | undefined>>;
export type RuntimeConfig = {
  role: "worker" | "api" | "combined";
  port: number;
  hosted: boolean;
  writing: boolean;
  origin: string;
  workerUrl?: URL;
  postgresUrl: string;
  databaseKey: Uint8Array;
  deliveryKey: Uint8Array;
  gateway?: { model: string; key: string; limit: number };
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
function secret(input: string | undefined, field: string) {
  if (!input || !/^[a-f0-9]{64}$/.test(input) || /^0+$/.test(input)) missing(field);
  return Buffer.from(input, "hex");
}
export function runtimeConfig(env: Env): RuntimeConfig {
  if (env.STEED_NETWORK !== "testnet") missing("STEED_NETWORK");
  const hosted = env.STEED_HOSTED === "1";
  const role = env.STEED_SERVICE ?? (hosted ? undefined : "combined");
  if (role !== "api" && role !== "worker" && !(role === "combined" && !hosted)) missing("STEED_SERVICE");
  const port = integer(env.PORT ?? (hosted ? "8080" : "4311"), 65535, "PORT");
  const base = url(env.STEED_ORIGIN, "STEED_ORIGIN");
  const local = new Set(["localhost", "127.0.0.1", "[::1]"]);
  if (
    base.origin !== env.STEED_ORIGIN ||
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
  let workerUrl: URL | undefined;
  if (role === "api") {
    const address = url(env.STEED_WORKER_URL, "STEED_WORKER_URL");
    if (
      address.username ||
      address.password ||
      address.hash ||
      address.search ||
      !(
        address.protocol === "https:" ||
        (address.protocol === "http:" &&
          (local.has(address.hostname) ||
            address.hostname === "worker" ||
            address.hostname.endsWith(".internal")))
      )
    )
      missing("STEED_WORKER_URL");
    if (!address.pathname.endsWith("/")) address.pathname += "/";
    workerUrl = new URL("jobs", address);
  }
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
  const config: RuntimeConfig = {
    role,
    port,
    hosted,
    writing: env.STEED_TESTNET_WRITES === "enabled",
    origin: base.origin,
    workerUrl,
    postgresUrl: database.href,
    databaseKey,
    deliveryKey,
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
