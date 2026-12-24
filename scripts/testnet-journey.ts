import { Database } from "bun:sqlite";
import { closeSync, constants, fstatSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ClaimInput,
  ClientError,
  createServiceClient,
  type Operation,
  type StartInput,
} from "@steed/api/client";
import type { ChainJob } from "@steed/chain";
import { type FundingRoute, releaseKeys } from "@steed/engine";
import type { DeskState, NetworkStatus } from "@steed/engine/desk";
import { validBundle } from "@steed/prover";
import { prove, verifyProof } from "@steed/prover/engine";
import { defaultDirectory, deploymentPin, RPC_URL, testnetServer } from "@steed/provision";
import {
  type Confirmation,
  type Deployment,
  deployment,
  feeCap,
  type Receipt,
  TERMS,
  xlm,
} from "@steed/schema";
import { archiveReceipt, checkArchive } from "@steed/sdk";
import {
  gatewayFundingEffects,
  gatewayFundingKeys,
  invocationEffects,
  planFor,
  testnetRpc,
  transferEffect,
} from "@steed/sdk/rpc";
import { fundingGateway, matchesFundingRoute } from "../apps/runtime/src/config";
import { localSettings } from "../apps/runtime/src/loopback";
import { rehearsalClient } from "./quality/preview-client";

class Failure extends Error {}
function ensure(value: unknown, reason: string): asserts value {
  if (!value) throw new Failure(reason);
}
const cases = {
  clean: { kind: "mission", deviation: false },
  offroute: { kind: "mission", deviation: true },
  x402: { kind: "payments", rail: "x402" },
  mpp: { kind: "payments", rail: "mpp" },
} as const satisfies Record<string, StartInput>;
type Case = keyof typeof cases;
type Progress = {
  previewOrigin?: string;
  cookie?: string;
  runId?: string;
  proof?: ClaimInput;
  keys: Record<string, string>;
  /** Locally reviewed CLI pin, never copied from the API. Null records a direct start. */
  fundingRoute?: FundingRoute | null;
};
type JourneyStart = {
  api: Pick<
    ReturnType<typeof createServiceClient>,
    "session" | "guest" | "findStart" | "start" | "resume"
  >;
  status: NetworkStatus;
  state: Progress;
  save: () => void;
  input: StartInput;
  pin: Deployment;
  configured?: string;
};

/** Look up an ambiguous submission first. A recovered run never needs another start. */
export async function beginJourney({ api, status, state, save, input, pin, configured }: JourneyStart) {
  ensure(
    status.network === "testnet" && status.core === pin.core && status.epoch === pin.epoch,
    "Service does not match Testnet pin",
  );
  const key = state.keys.start;
  ensure(
    !(key || state.runId) || (key && state.cookie),
    "Missing original journey session or request key",
  );
  if (state.cookie) await api.session();
  if (key) {
    const { operation } = await api.findStart(key);
    if (operation) {
      ensure(!state.runId || state.runId === operation.runId, "Journey checkpoint mismatch");
      const original =
        state.fundingRoute === undefined ? (fundingGateway(configured) ?? null) : state.fundingRoute;
      state.runId = operation.runId;
      save();
      if (operation.status === "pending" || operation.status === "queued")
        await api.resume(operation.runId);
      return { job: operation, original };
    }
    ensure(!state.runId, "The original journey is unavailable");
  }
  ensure(!status.paused, "Testnet sponsorship is paused");
  const expected = fundingGateway(configured);
  ensure(
    matchesFundingRoute(status.fundingRoute, expected),
    "Check STEED_FUNDING_GATEWAY against the service before starting a new journey",
  );
  ensure(
    state.fundingRoute === undefined || matchesFundingRoute(state.fundingRoute, expected),
    "Use the original sponsor policy or a new journey name",
  );
  if (expected) gatewayFundingKeys(pin, expected);
  if (!state.cookie) await api.guest();
  state.fundingRoute = expected ?? null;
  state.keys.start = key ?? crypto.randomUUID();
  save();
  const job = await api.start(input, state.keys.start);
  state.runId = job.runId;
  save();
  return { job, original: state.fundingRoute };
}

export function verifyJourneyFunding(
  pin: Deployment,
  id: string,
  job: ChainJob,
  tx: Parameters<typeof invocationEffects>[0],
  funding: Confirmation,
  original: FundingRoute | null,
) {
  const plan = planFor(pin, id, job);
  const action = { method: "fund", plan } as const;
  const effects = original
    ? gatewayFundingEffects(tx, pin, action, original)
    : invocationEffects(tx, pin, action);
  if (!original) {
    const fees = feeCap(plan.source === "simulator" ? "mission" : "payments");
    const principal = plan.source === "contract" ? BigInt(TERMS.count) * TERMS.beneficiary : 0n;
    transferEffect(effects, pin, pin.sponsor, pin.core, fees + principal);
  }
  ensure(
    effects.hash === funding.hash &&
      effects.ledger === funding.ledger &&
      effects.closedAt === funding.closedAt,
    "Funding record mismatch",
  );
}

const start = performance.now();
function log(...args: unknown[]) {
  console.info(Math.round((performance.now() - start) / 100) / 10 + "s", ...args);
}
async function main() {
  const [scenario, run, ...flags] = Bun.argv.slice(2);
  ensure(
    scenario && Object.hasOwn(cases, scenario) && run && /^[a-z][a-z0-9-]{0,35}$/.test(run),
    "Use clean, offroute, x402 or mpp, then a unique lowercase run name and --confirm-testnet-writes",
  );
  const pause = flags.includes("--pause-after-claim");
  ensure(
    !pause || scenario === "x402" || scenario === "mpp",
    "Only a payment journey can pause for correction",
  );
  const preview = flags.includes("--protected-preview") ? rehearsalClient(process.env) : undefined;
  const {
    writing,
    apiPort,
    origin: localOrigin,
  } = localSettings(
    flags.filter((flag) => flag !== "--pause-after-claim" && flag !== "--protected-preview"),
    process.env,
  );
  const origin = preview?.origin ?? localOrigin;
  ensure(writing, "This synthetic journey needs --confirm-testnet-writes");
  const input = cases[scenario as Case];
  process.umask(0o077);
  const dir = realpathSync(process.env.STEED_TESTNET_DIR ?? defaultDirectory());
  const stat = fstatSyncAndClose(openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY));
  ensure(stat.uid === process.getuid?.() && !(stat.mode & 0o077), "Use the private Testnet directory");
  const pin = deployment.parse(await Bun.file(join(dir, "deployment.json")).json());
  ensure(
    pin.network === "testnet" &&
      deploymentPin(pin) === (await Bun.file(join(dir, "deployment.sha256")).text()).trim(),
    "Missing independent pin",
  );
  const keys = releaseKeys();
  const network = testnetRpc(RPC_URL, pin);
  await network.verifyDeployment();
  const statePath = join(dir, "journey-" + scenario + "-" + run + ".sqlite");
  const lock = fstatSyncAndClose(
    openSync(statePath, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600),
  );
  ensure(
    lock.isFile() && lock.uid === process.getuid?.() && lock.nlink === 1 && !(lock.mode & 0o077),
    "Unsafe checkpoint",
  );
  const database = new Database(statePath);
  database.exec("CREATE TABLE IF NOT EXISTS progress(epoch TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const saved = database
    .query<{ value: string }, [string]>("SELECT value FROM progress WHERE epoch=?")
    .get(pin.epoch);
  const state: Progress = saved ? JSON.parse(saved.value) : { keys: {}, previewOrigin: preview?.origin };
  ensure(state.previewOrigin === preview?.origin, "Use the original deployment for this journey");
  const statements = database.prepare("INSERT OR REPLACE INTO progress VALUES (?,?)");
  const save = () => statements.run(pin.epoch, JSON.stringify(state));
  const key = (name: string) => {
    const k = state.keys[name] ?? crypto.randomUUID();
    state.keys[name] = k;
    save();
    return k;
  };
  const client = (anonymous = false) =>
    createServiceClient<DeskState, Receipt>({
      fetch: async (path, init) => {
        const headers = new Headers(init?.headers);
        if (!anonymous && state.cookie) headers.set("cookie", state.cookie);
        headers.set("origin", origin);
        const result = preview
          ? await preview.request(path, { ...init, headers })
          : await fetch("http://127.0.0.1:" + apiPort + path, { ...init, headers });
        const name = preview ? "__Host-steed=" : "steed_testnet=";
        const header = result.headers.getSetCookie().find((v) => v.startsWith(name));
        const cookie = header?.split(";")[0];
        if (!anonymous && result.ok && path === "/api/v1/guest-sessions" && init?.method === "POST") {
          ensure(cookie && cookie.length > name.length, "Missing guest session");
          if (preview)
            ensure(
              header && /;\s*Secure(?:;|$)/i.test(header) && /;\s*HttpOnly(?:;|$)/i.test(header),
              "Expected a secure guest cookie",
            );
        }
        if (!anonymous && cookie) {
          state.cookie = cookie;
          save();
        }
        return result;
      },
    });
  const api = client(),
    reader = client(true);
  const ready = async (op: Operation) => {
    const deadline = Date.now() + 170_000;
    const first = op;
    while (op.status !== "succeeded") {
      if (op.status === "failed") throw new Failure(op.error?.code ?? "Operation failed");
      ensure(Date.now() < deadline, "Operation in progress, resume the same journey");
      await Bun.sleep(1500);
      op = await api.operation(first.operationId);
    }
    return op;
  };
  const verify = async (id: string) => {
    const archive = await archiveReceipt(await reader.receipt(id), reader.receipt);
    const check = await checkArchive(archive, {
      pin,
      proof: async (kind, bundle) => validBundle(bundle) && verifyProof(bundle, keys[kind]),
      settlement: network.settlement,
    });
    const { confirmed, revision, fees } = archive.receipt;
    log(
      "receipt",
      revision,
      id,
      "paid",
      xlm(fees.paid),
      "held",
      xlm(fees.held),
      "refunded",
      xlm(fees.refunded),
      "XLM",
      confirmed?.hash,
      JSON.stringify(check),
    );
    ensure(
      confirmed &&
        check.ledger === "confirmed" &&
        check.source === "pinned" &&
        check.economics === "valid" &&
        check.proof === "valid",
      "Check archive and ledger history",
    );
    writeFileSync(join(dir, "receipt-" + id + ".json"), JSON.stringify(archive, null, 2) + "\n", {
      mode: 0o600,
    });
  };
  try {
    log(scenario, run, state.keys.start ? "resuming" : "starting");
    const status = await api.network<NetworkStatus>();
    if (preview)
      ensure(
        status.passkeys === false && status.wallet === false && status.network === "testnet",
        "Use a guest-only Testnet preview",
      );
    const { job, original } = await beginJourney({
      api,
      state,
      input,
      save,
      pin,
      configured: process.env.STEED_FUNDING_GATEWAY,
      status,
    });
    await ready(job);
    const id = job.runId;
    const deadline = Date.now() + 200_000;
    let last = "";
    while (true) {
      const view = await api.run(id);
      const s = view.state;
      ensure(s, "The confirmed start has no run state");
      if (last !== s.stage) {
        if (!last) {
          const funding = s.history.find((entry) => entry.method === "fund")?.confirmed;
          ensure(funding, "Missing funding record");
          log("funding", funding.hash, "ledger", funding.ledger);
          const [snapshot, tx] = await Promise.all([
            network.readJob(s.agreement.id),
            testnetServer().getTransaction(funding.hash),
          ]);
          verifyJourneyFunding(pin, s.agreement.id, snapshot, tx, funding, original);
          if (state.fundingRoute === undefined) {
            state.fundingRoute = original;
            save();
          }
          if (original) log("verified sponsor policy", original.policyHash);
        }
        last = s.stage;
        log(
          s.stage,
          "revision",
          s.revision,
          s.history.at(-1)?.method,
          s.history.at(-1)?.confirmed?.hash,
        );
        if (s.payment?.steps.length)
          log(
            "planner decisions",
            s.payment.steps.filter((step) => step.mode === "Live AI planner").length,
            "live of",
            s.payment.steps.length,
          );
        if (s.payment?.report)
          log(
            s.payment.rail,
            s.payment.report.status,
            s.payment.report.chargedStroops,
            s.payment.report.hash,
          );
      }
      if (s.stage === "executing") {
        ensure(Date.now() < deadline, "Execution incomplete, resume the same journey");
        await Bun.sleep(1800);
        continue;
      }
      if (s.stage === "provable") {
        ensure(s.request, "Missing proof inputs");
        const policy = s.agreement.kind;
        if (state.proof?.revision !== s.revision) {
          const base = "circuits/release/" + policy;
          const before = performance.now();
          const { proof, publicSignals } = await prove(s.request, {
            vk: keys[policy],
            wasm: await Bun.file(base + ".wasm").bytes(),
            zkey: await Bun.file(base + ".zkey").bytes(),
          });
          log("verified proof", Math.round(performance.now() - before), "ms");
          state.proof = {
            revision: s.revision,
            proof: { ...proof, curve: "bn128", protocol: "groth16" },
            publicSignals,
          };
          save();
        }
        await ready(await api.claim(id, state.proof, key("claim" + s.revision)));
        continue;
      }
      const receipt = s.receipts.at(-1);
      ensure(receipt, "Expected a claim receipt");
      await verify(receipt.publicId);
      if (s.stage === "held" && s.payment) {
        ensure(
          s.fees.paid === "30000000" &&
            s.principal?.paid === "300000000" &&
            s.payment.transfers.length === 3,
          "Unexpected initial disbursements",
        );
        if (pause) {
          log("Paused after revision 1. Resume the same journey without --pause-after-claim.");
          break;
        }
        await ready(await api.command(id, "repair", key("repair")));
        continue;
      }
      if (s.payment) {
        ensure(
          s.stage === "paid" &&
            s.payment.report?.status === "confirmed" &&
            s.payment.report.hash &&
            s.payment.rail === scenario &&
            s.payment.report.chargedStroops === "100000" &&
            s.payment.transfers.length === 4 &&
            s.fees.paid === "40000000" &&
            s.principal?.paid === "400000000",
          "Check the paid report and repaired payout",
        );
      } else if (scenario === "clean")
        ensure(s.stage === "paid" && s.fees.paid === "1000000000", "Expected 100 XLM");
      else
        ensure(
          s.fees.paid === "750000000" &&
            (s.fees.held === "250000000" || s.fees.refunded === "250000000"),
          "Expected a 75/25 split",
        );
      break;
    }
  } finally {
    database.close();
  }
}
function fstatSyncAndClose(fd: number) {
  try {
    return fstatSync(fd);
  } finally {
    closeSync(fd);
  }
}
if (import.meta.main)
  try {
    await main();
  } catch (error) {
    console.error(
      "Testnet check stopped ·",
      error instanceof Failure
        ? error.message
        : error instanceof ClientError
          ? error.detail.code
          : "Check the service, proof artifacts, trusted deployment and ledger access.",
    );
    process.exitCode = 1;
  } finally {
    // snarkjs keeps a verification thread pool alive beyond the final database checkpoint.
    process.exit(process.exitCode ?? 0);
  }
