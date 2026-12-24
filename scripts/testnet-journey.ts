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
import { defaultDirectory, deploymentPin, testnetServer } from "@steed/provision";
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
  type LedgerReader,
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
  api: Pick<ReturnType<typeof createServiceClient>, "session" | "guest" | "findStart" | "start">;
  status: NetworkStatus;
  state: Progress;
  save: () => void;
  input: StartInput;
  pin: Deployment;
  configured?: string;
};

function checkService(status: NetworkStatus, pin: Deployment) {
  ensure(
    status.network === "testnet" && status.core === pin.core && status.epoch === pin.epoch,
    "Service does not match Testnet pin",
  );
  ensure(
    status.paused === false || (status.paused === true && status.admissionPausedOnly === true),
    "Testnet service writes are paused",
  );
  ensure(Number.isSafeInteger(status.now) && status.now > 0, "Missing Testnet service time");
}

/** Look up an ambiguous submission first. A recovered run never needs another start. */
export async function beginJourney({ api, status, state, save, input, pin, configured }: JourneyStart) {
  checkService(status, pin);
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

type Offline = {
  reader: LedgerReader;
  send: (url: string, init: RequestInit) => Promise<Response>;
  tick: () => Promise<unknown>;
  log: (...args: unknown[]) => void;
};

export async function testnetJourney(args: string[], env: NodeJS.ProcessEnv, offline?: Offline) {
  const start = performance.now();
  const log =
    offline?.log ??
    ((...values: unknown[]) =>
      console.info(Math.round((performance.now() - start) / 100) / 10 + "s", ...values));
  const [scenario, run, ...flags] = args;
  ensure(
    scenario && Object.hasOwn(cases, scenario) && run && /^[a-z][a-z0-9-]{0,35}$/.test(run),
    "Use clean, offroute, x402 or mpp, then a unique lowercase run name and --confirm-testnet-writes",
  );
  const pause = flags.includes("--pause-after-claim");
  ensure(
    !pause || scenario === "x402" || scenario === "mpp",
    "Only a payment journey can pause for correction",
  );
  ensure(!offline || !flags.includes("--protected-preview"), "Fixtures are loopback only");
  const preview = flags.includes("--protected-preview") ? rehearsalClient(env) : undefined;
  const {
    writing,
    apiPort,
    origin: localOrigin,
  } = localSettings(
    flags.filter((flag) => flag !== "--pause-after-claim" && flag !== "--protected-preview"),
    env,
  );
  const origin = preview?.origin ?? localOrigin;
  ensure(writing, "This synthetic journey needs --confirm-testnet-writes");
  const input = cases[scenario as Case];
  const dir = realpathSync(env.STEED_TESTNET_DIR ?? defaultDirectory());
  const stat = fstatSyncAndClose(openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY));
  ensure(stat.uid === process.getuid?.() && !(stat.mode & 0o077), "Use the private Testnet directory");
  const pin = deployment.parse(await Bun.file(join(dir, "deployment.json")).json());
  ensure(
    pin.network === "testnet" &&
      deploymentPin(pin) === (await Bun.file(join(dir, "deployment.sha256")).text()).trim(),
    "Missing independent pin",
  );
  const keys = releaseKeys();
  const rpc = offline?.reader ?? testnetServer();
  const network = testnetRpc(rpc, pin);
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
          : await (offline?.send ?? fetch)("http://127.0.0.1:" + apiPort + path, { ...init, headers });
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
  const tick = offline?.tick ?? (() => Bun.sleep(1500));
  const currentStatus = async () => {
    const status = await api.network<NetworkStatus>();
    checkService(status, pin);
    if (preview)
      ensure(status.passkeys === false && status.wallet === false, "Use a guest-only Testnet preview");
    return status;
  };
  const verify = async (s: DeskState) => {
    const summary = s.receipts.at(-1);
    ensure(summary, "Expected a settlement receipt");
    const id = summary.publicId;
    const archive = await archiveReceipt(await reader.receipt(id), reader.receipt);
    const check = await checkArchive(archive, {
      pin,
      proof: async (kind, bundle) => validBundle(bundle) && verifyProof(bundle, keys[kind]),
      settlement: network.settlement,
    });
    const { agreement, action, confirmed, revision, fees } = archive.receipt;
    ensure(
      confirmed &&
        confirmed.hash === summary.confirmed?.hash &&
        agreement.id === s.agreement.id &&
        revision === s.revision &&
        action === (s.stage === "returned" ? "close" : "claim") &&
        check.ledger === "confirmed" &&
        check.source === "pinned" &&
        check.economics === "valid" &&
        (check.proof === "valid" ||
          (action === "close" && revision === 1 && check.proof === "not-required")),
      "Check archive and ledger history",
    );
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
      confirmed.hash,
      JSON.stringify(check),
    );
    writeFileSync(join(dir, "receipt-" + id + ".json"), JSON.stringify(archive, null, 2) + "\n", {
      mode: 0o600,
    });
    return archive.receipt;
  };
  try {
    log(scenario, run, state.keys.start ? "resuming" : "starting");
    const { job, original } = await beginJourney({
      api,
      state,
      input,
      save,
      pin,
      configured: env.STEED_FUNDING_GATEWAY,
      status: await currentStatus(),
    });
    const id = job.runId;
    // A private POST can wake a suspended worker. Never use the returned operation
    // as a substitute for the one we're awaiting. The server may have moved on.
    let nextWake = 0;
    const wake = async (now: number) => {
      if (now < nextWake) return;
      nextWake = now + 8;
      const { operation } = await api.resume(id);
      ensure(!operation || operation.runId === id, "Unexpected resumed journey");
    };
    const ready = async (first: Operation) => {
      const deadline = Date.now() + 170_000;
      let op = first;
      for (let attempt = 0; ; attempt++) {
        ensure(op.runId === id && op.operationId === first.operationId, "Unexpected operation");
        if (op.status === "succeeded") return;
        if (op.status === "failed") throw new Failure(op.error?.code ?? "Operation failed");
        ensure(attempt < 110 && Date.now() < deadline, "Operation in progress, resume the same journey");
        if (op.status === "pending" || op.status === "queued") await wake((await currentStatus()).now);
        await tick();
        op = await api.operation(first.operationId);
      }
    };
    await ready(job);
    const deadline = Date.now() + 200_000;
    let last = "";
    let closing = false;
    for (let attempt = 0; ; attempt++) {
      ensure(attempt < 130 && Date.now() < deadline, "Execution incomplete, resume the same journey");
      const view = await api.run(id);
      const s = view.state;
      ensure(
        s &&
          view.runId === id &&
          s.agreement.kind === input.kind &&
          (input.kind !== "payments" || s.payment?.rail === input.rail),
        "Check the confirmed journey and its agreement",
      );
      if (last !== s.stage) {
        if (!last) {
          const funding = s.history.find((entry) => entry.method === "fund")?.confirmed;
          ensure(funding, "Missing funding record");
          log("funding", funding.hash, "ledger", funding.ledger);
          const [snapshot, tx] = await Promise.all([
            network.readJob(s.agreement.id),
            rpc.getTransaction(funding.hash),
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
      const { now } = await currentStatus();
      const { workEnd, claimEnd } = s.agreement;
      const due = now >= claimEnd;
      const holding = pause && s.stage === "held" && s.payment && !due;
      const pending = view.progress || view.settling;
      if (!view.terminal && !holding && (due || pending || s.stage === "executing")) {
        if (due && !closing) {
          log(
            "Filing ended. Checking outstanding work and refund eligibility. No refund confirmed yet.",
          );
          closing = true;
        }
        if (!due && !pending && s.payment && now >= workEnd)
          throw new Failure(
            "Payment work expired. Resume the same journey after filing closes at " + claimEnd,
          );
        if (due || pending || now >= (s.mission?.endsAt ?? s.agreement.openedAt + 1)) await wake(now);
        await tick();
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
        // Proof generation may have crossed the deadline or a service pause.
        if ((await currentStatus()).now >= claimEnd) continue;
        await ready(await api.claim(id, state.proof, key("claim" + s.revision)));
        continue;
      }
      const receipt = await verify(s);
      if (s.stage === "returned") {
        const refunded = BigInt(receipt.fees.refunded) + BigInt(receipt.principal?.refunded ?? 0);
        log("Refund confirmed", xlm(refunded), "Testnet XLM returned to the sponsor.");
        ensure(
          scenario === "offroute" && receipt.fees.paid === "750000000" && refunded === 250000000n,
          "Refund verified, but the requested journey did not complete",
        );
        break;
      }
      if (s.stage === "held" && s.payment) {
        ensure(
          s.fees.paid === "30000000" &&
            s.principal?.paid === "300000000" &&
            s.payment.transfers.length === 3,
          "Unexpected initial disbursements",
        );
        const checkedAt = (await currentStatus()).now;
        if (checkedAt >= claimEnd) continue;
        if (checkedAt >= workEnd)
          throw new Failure(
            "Correction window expired. Resume the same journey after filing closes at " + claimEnd,
          );
        if (holding) {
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
          s.stage === "held" && s.fees.paid === "750000000" && s.fees.held === "250000000",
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
    process.umask(0o077);
    await testnetJourney(Bun.argv.slice(2), process.env);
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
