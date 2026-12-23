import { ServiceError } from "@steed/db";
import { BASE_FEE, type rpc } from "@stellar/stellar-sdk";

type Server = Partial<Pick<rpc.Server, "getFeeStats">>;
type Stats = rpc.Api.GetFeeStatsResponse;
const recent = new WeakMap<Server, { at: number; quote: Promise<Stats | null> }>();
// Query alongside the simulation. Share the hint for 20 seconds per RPC and
// stop waiting after 1.25 seconds if the optional endpoint is slow.
export function feeQuote(server: Server, at: number) {
  if (!server.getFeeStats) return Promise.resolve(null);
  const cached = recent.get(server);
  if (cached && at >= cached.at && at - cached.at < 20) return cached.quote;
  const quote = new Promise<Stats | null>((resolve) => {
    const timeout = setTimeout(() => resolve(null), 1250);
    Promise.resolve()
      .then(() => server.getFeeStats!())
      .then(resolve, () => resolve(null))
      .finally(() => clearTimeout(timeout));
  });
  recent.set(server, { at, quote });
  return quote;
}

const base = BigInt(BASE_FEE);
const fallback = 10_000n;
const ceiling = 200_000n;
// One smart contract invocation, in stroops. Retain the full simulated resource
// fee inside the existing per-transaction cap, regardless of the RPC suggestion.
export function inclusionBid(quote: Stats | null, ledger: number, resource: bigint, totalLimit: bigint) {
  const remaining = totalLimit - resource;
  if (resource < 0n || remaining < base) throw new ServiceError("LIMIT_EXCEEDED");
  const value = quote?.sorobanInclusionFee?.p95;
  const suggestion =
    quote &&
    Number.isSafeInteger(ledger) &&
    ledger > 0 &&
    Number.isSafeInteger(quote.latestLedger) &&
    quote.latestLedger > 0 &&
    Math.abs(ledger - quote.latestLedger) <= 8 &&
    typeof value === "string" &&
    /^[1-9][0-9]{0,19}$/.test(value)
      ? BigInt(value)
      : fallback;
  const bounded = suggestion < fallback ? fallback : suggestion > ceiling ? ceiling : suggestion;
  return bounded > remaining ? remaining : bounded;
}
