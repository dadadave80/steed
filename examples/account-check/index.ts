// bun examples/account-check/index.ts --confirm-testnet-writes
// Reuse this command with the same project and deployment to reconcile a pending
// submission or recheck the surviving owners. Only --with-funded-case NAME
// adds a separate, resumable Testnet mission to the lifecycle.
import { ClientError, createServiceClient } from "@steed/api/client";
import { errors } from "@steed/db";
import type { DeskState, NetworkStatus } from "@steed/engine/desk";
import { confirmation, type Deployment, deployment, type Receipt } from "@steed/schema";
import { ReceiptError } from "@steed/sdk";
import { gatewayFundingKeys, LedgerError, ledgerTimestamp, testnetRpc } from "@steed/sdk/rpc";
import { StrKey, xdr } from "@stellar/stellar-sdk";
import { fundingGateway, matchesFundingRoute } from "../../apps/runtime/src/config";
import {
  AccountError,
  type AccountOptions,
  type ConfirmedChange,
  createSteedAccounts,
  TESTNET,
} from "../../packages/accounts/src";
import {
  defaultDirectory,
  deploymentPin,
  ProvisionError,
  testnetServer,
} from "../../packages/provision/src";
import { codeKey, instanceKey, requireNetwork } from "../../packages/provision/src/health";
import { verifyJourneyFunding } from "../../scripts/testnet-journey";
import {
  approvedMission,
  confirmed,
  type Mission,
  refund,
  type Server,
  verifyRefund,
  verifyRevocation,
} from "./mission";
import {
  API,
  authenticator,
  CheckFailure,
  caseName,
  check,
  type Journal,
  ORIGIN,
  publicRelease,
  withJournal,
} from "./state";

type Request = NonNullable<AccountOptions["fetch"]>;
type Options = {
  directory: string;
  server: Server;
  send: Request;
  configured?: string;
  log: (line: string) => void;
  wait?: (ms: number) => Promise<void>;
};
const consent = { acceptFullOwnership: true } as const;
const tokenPattern = /^[\w-]{43}$/;
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const expected = ["create", "add", "add", "remove"] as const;
const roles = ["primary", "backup", "replacement"] as const;

async function preflight({ server, send, directory }: Options, funded: boolean) {
  const { pin, dir, deployment: local } = publicRelease(directory);
  const get = async (path: string) => {
    const response = await send(API + path, {
      headers: { origin: ORIGIN },
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    check(response.ok && !response.redirected, "LOCAL_API");
    return response.json();
  };
  const network = async () => {
    const status = (await get("/network")) as NetworkStatus;
    check(
      status?.network === "testnet" &&
        (status.paused === false ||
          (funded && status.paused === true && status.admissionPausedOnly === true)) &&
        status.passkeys === true,
      "TESTNET_DISABLED",
    );
    check(status.epoch === local.epoch && status.core === local.core, "DEPLOYMENT");
    return status;
  };
  const status = await network();
  const live = deployment.parse(await get("/public/deployments/current"));
  check(deploymentPin(live) === pin, "PIN");

  // Confirm SAK code is still live after Testnet resets before creating any credentials.
  await requireNetwork(server);
  const verifier = instanceKey(TESTNET.webauthnVerifierAddress);
  const { entries } = await server.getLedgerEntries(
    codeKey(TESTNET.accountWasmHash),
    codeKey(TESTNET.verifierWasmHash),
    verifier,
  );
  const value = (key: xdr.LedgerKey) =>
    entries.find((entry) => entry.key.toXdr("hex") === key.toXdr("hex"))?.val;
  function hasCode(hash: string) {
    const v = value(codeKey(hash));
    return v?.type === "contractCode" && xdr.encodeBytes(v.contractCode.hash.toBytes(), "hex") === hash;
  }
  check(hasCode(TESTNET.accountWasmHash), "SAK_ACCOUNT_WASM");
  check(hasCode(TESTNET.verifierWasmHash), "SAK_VERIFIER_WASM");
  const contract = value(verifier);
  const instance = contract?.type === "contractData" ? contract.contractData.val : undefined;
  const executable = instance?.type === "scvContractInstance" ? instance.instance.executable : undefined;
  check(
    executable?.type === "contractExecutableWasm" &&
      xdr.encodeBytes(executable.wasmHash.toBytes(), "hex") === TESTNET.verifierWasmHash,
    "SAK_VERIFIER_INSTANCE",
  );
  if (funded) await testnetRpc(server, live).verifyDeployment();
  return { dir, pin, live, status, network };
}

function admission(
  { server, configured }: Options,
  { live, status, network }: Awaited<ReturnType<typeof preflight>>,
  { state, save }: Journal,
): NonNullable<Mission["admission"]> {
  state.mission ??= {};
  const progress = state.mission;
  function review(current: NetworkStatus) {
    check(!current.paused, "SPONSOR_PAUSED");
    let expected: ReturnType<typeof fundingGateway>;
    try {
      expected = fundingGateway(configured);
    } catch {
      throw new CheckFailure("STEED_FUNDING_GATEWAY");
    }
    check(
      matchesFundingRoute(current.fundingRoute, expected) &&
        (progress.fundingRoute === undefined || matchesFundingRoute(progress.fundingRoute, expected)),
      "STEED_FUNDING_GATEWAY",
    );
    if (expected) gatewayFundingKeys(live, expected);
    return expected ?? null;
  }
  if (!progress.start) {
    check(!progress.runId && state.changes.length <= 2, "MISSION");
    // Check before sponsoring any owner change and persist before the first approval.
    progress.fundingRoute = review(status);
    save();
  } else if (progress.fundingRoute === undefined) {
    // Earlier account journals only supported direct starts.
    progress.fundingRoute = null;
    save();
  }
  const original = progress.fundingRoute;
  return {
    async beforeStart() {
      review(await network());
    },
    async verify(s) {
      const funding = confirmation.parse(s.history.find((h) => h.method === "fund")?.confirmed);
      const id = s.agreement.id;
      const [snapshot, tx] = await Promise.all([
        testnetRpc(server, live).readJob(id),
        server.getTransaction(funding.hash),
      ]);
      try {
        verifyJourneyFunding(live, id, snapshot, tx, funding, original);
      } catch {
        throw new CheckFailure("FUNDING_EFFECTS");
      }
    },
  };
}

function validate(result: ConfirmedChange, index: number, changes: ConfirmedChange[]) {
  check(
    index < expected.length &&
      idPattern.test(result.operationId) &&
      result.type === expected[index] &&
      result.ruleId === (index === 3 ? 0 : index) &&
      typeof result.hash === "string" &&
      /^[0-9a-f]{64}$/.test(result.hash) &&
      !changes
        .slice(0, index)
        .some((c) => c.hash === result.hash || c.operationId === result.operationId) &&
      typeof result.address === "string" &&
      StrKey.isValidContract(result.address) &&
      (!index || result.address === changes[0]!.address),
    "RECEIPT",
  );
}

function confirm(journal: Journal, result: ConfirmedChange) {
  const { changes, pending } = journal.state;
  check(pending && result.operationId === pending.operationId, "RECEIPT");
  validate(result, changes.length, changes);
  changes.push(result);
  delete journal.state.pending;
  journal.save();
}

const missionPath = (method: string | undefined, path: string) =>
  method === "GET"
    ? /^\/(?:runs|(?:runs|operations)\/[a-f0-9-]{36}|public\/receipts\/[\w-]+\/bundle)$/.test(path)
    : method === "POST" &&
      /^\/(?:draft|runs|runs\/lookup|runs\/[a-f0-9-]{36}\/(?:revoke|close|resume))$/.test(path);

async function lifecycle(
  { send, log, server, wait = (ms) => Bun.sleep(ms) }: Options,
  live: Deployment,
  journal: Journal,
  policy?: Mission["admission"],
) {
  const core = live.core;
  const { state, save } = journal;
  const { changes } = state;
  changes.forEach(validate);
  const address = () => changes[0]!.address;
  const profile = (index?: number, cookie = "") => {
    let token = cookie;
    let ownerExpiry = 0;
    let originalGuest = false;
    const baseUrl = `${ORIGIN}/api/v1`;
    const request: Request = async (url, init) => {
      const path = url.slice(baseUrl.length);
      check(
        url === baseUrl + path &&
          ([
            "/guest-sessions",
            "/guest-sessions/logout",
            "/auth/capabilities",
            "/auth/challenges",
            "/auth/verify",
            "/auth/relay",
            "/auth/reconcile",
          ].includes(path) ||
            (state.name && missionPath(init.method, path))),
        "URL",
      );
      const headers = new Headers(init.headers);
      headers.set("Origin", ORIGIN);
      if (token && init.credentials !== "omit") {
        check(tokenPattern.test(token), "COOKIE");
        headers.set("Cookie", `steed_testnet=${token}`);
      }
      if (path === "/auth/relay") {
        const { challengeId } = JSON.parse(String(init.body));
        check(!state.pending && token && idPattern.test(challengeId) && changes.length < 4, "PENDING");
        state.pending = { operationId: challengeId, token };
        save();
      }
      const response = await send(API + path, { ...init, headers, redirect: "error" });
      check(!response.redirected, "REDIRECT");
      for (const set of response.headers.getSetCookie()) {
        if (!set.startsWith("steed_testnet=")) continue;
        token = set.slice("steed_testnet=".length).split(";")[0]!;
        check(!token || tokenPattern.test(token), "COOKIE");
      }
      if (path === "/auth/relay") {
        if (response.ok) {
          confirm(journal, (await response.clone().json()) as ConfirmedChange);
        } else if (response.status === 400 || response.status === 403) {
          // An explicit preflight refusal can be retried. Keep ambiguous results for reconciliation.
          delete state.pending;
          save();
        }
      }
      return response;
    };
    const controller = createSteedAccounts({
      origin: ORIGIN,
      core,
      fetch: request,
      passkeys: authenticator(journal, index),
      onSession: (session) => {
        ownerExpiry = 0;
        originalGuest = session?.principalId === null && !!cookie && token === cookie;
        if (!session?.principalId) return;
        check(
          session.principalId === address() &&
            (!state.workspace || state.workspace === session.workspaceId),
          "WORKSPACE",
        );
        if (!state.workspace) {
          state.workspace = session.workspaceId;
          save();
        }
        ownerExpiry = session.expiresAt;
      },
    });
    return {
      controller,
      accounts: controller,
      api: createServiceClient<DeskState, Receipt>({
        baseUrl,
        fetch: (url, init) => request(url, init ?? {}),
      }),
      hasOwnerSession: () => !!ownerExpiry,
      hasOriginalGuest: () => originalGuest && token === cookie,
      snapshot: () => {
        check(ownerExpiry > Date.now() / 1000 && tokenPattern.test(token), "SESSION");
        return { token, expiresAt: ownerExpiry };
      },
      valid: async () =>
        (
          await request(`${ORIGIN}/api/v1/guest-sessions`, {
            method: "GET",
            signal: AbortSignal.timeout(10_000),
          })
        ).status,
    };
  };

  if (state.pending) {
    log("Reconciling a previous submission");
    const { token, operationId } = state.pending;
    check(idPattern.test(operationId) && tokenPattern.test(token), "STATE");
    let pending = profile(undefined, token);
    // A completed owner change revokes all previous sessions. Sign back in with a surviving key.
    if (changes.length > 0 && (await pending.valid()) === 401) {
      const survivor = changes.length === 1 ? 0 : 1;
      pending = profile(survivor);
      await pending.controller.signIn({ address: address(), ruleId: survivor });
    }
    try {
      confirm(journal, await pending.controller.reconcile(operationId));
    } catch (error) {
      // Retire only an explicitly fenced request, checked by the original guest
      // during setup or a verified owner afterward. Never infer this from a timeout.
      if (
        !(error instanceof AccountError && error.code === "UNSUBMITTED") ||
        !(changes.length ? pending.hasOwnerSession() : pending.hasOriginalGuest()) ||
        changes.length >= expected.length ||
        state.pending?.operationId !== operationId
      )
        throw error;
      delete state.pending;
      save();
      await pending.controller.disconnect().catch(() => log("Could not confirm sign-out."));
      // Stop before enrolling a fresh credential or authorizing another action.
      throw new CheckFailure("OWNER_REQUEST_RETIRED");
    }
    await pending.controller.disconnect();
  }
  const login = async (index: number) => {
    const p = profile(index);
    const account = await p.controller.signIn({ address: address(), ruleId: index });
    check(
      account.address === address() &&
        account.ruleId === index &&
        account.mode === "passkey" &&
        account.owners.some((o) => o.ruleId === index && o.role === roles[index] && o.verified),
      "OWNER",
    );
    if (changes.length === 4) {
      check(
        account.owners.length === 2 && account.owners.every((o) => o.ruleId === 1 || o.ruleId === 2),
        "REVOKE",
      );
    }
    // Exercise the same address-bound SAK signatures as settlement, without submitting an approval.
    await p.controller.signIntent({
      core,
      owner: address(),
      mandateHash: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex"),
      expires: Math.floor(Date.now() / 1000) + 300,
    });
    return p;
  };
  if (!changes.length) {
    const { controller } = profile();
    const caps = await controller.capabilities();
    check(caps.passkey && caps.sponsorship, "SPONSORSHIP");
    log("Creating a synthetic owner on Stellar Testnet");
    await controller.createPasskey();
    await controller.disconnect();
  }
  if (changes.length === 1) {
    log("Enrolling an independent backup");
    const primary = await login(0);
    await primary.controller.addBackup(consent);
    await primary.controller.disconnect();
  }
  const progress = state.mission;
  const mission: Mission | undefined = progress
    ? { owner: address(), deployment: live, progress, save, admission: policy }
    : undefined;
  if (changes.length === 2 || changes.length === 3) {
    log("Checking independent sign-in and replacing the original owner");
    const original = await login(0);
    if (mission && progress) {
      // The primary must have read this exact case before its cached session is tested.
      const funded = await approvedMission(original, mission, { log, wait });
      await verifyRevocation(mission, funded, server);
      progress.stale = original.snapshot();
      save();
    }
    const backup = await login(1);
    const active = changes.length === 2 ? backup : await login(2);
    if (changes.length === 2) await active.controller.replacePasskey(0, consent);
    else await active.controller.revokePasskey(0);
    await active.controller.disconnect();
    check((await original.valid()) === 401, "STALE_SESSION");
  }
  check(changes.length === 4, "INCOMPLETE");
  log("Checking revoked access and both surviving owners");
  const stale = profile(0);
  try {
    await stale.controller.signIn({ address: address(), ruleId: 0 });
    throw new CheckFailure("REVOKED_LOGIN");
  } catch (error) {
    if (!(error instanceof AccountError && error.code === "SIGN_IN")) throw error;
  }
  const runId = progress?.runId;
  if (progress) {
    check(runId && idPattern.test(runId) && progress.start && progress.revoke, "MISSION");
    const denied = async (p: ReturnType<typeof profile>, status: 401 | 404) => {
      try {
        await p.api.run(runId);
      } catch (error) {
        if (
          error instanceof ClientError &&
          error.status === status &&
          error.detail.code === (status === 401 ? "NO_SESSION" : "NOT_FOUND")
        )
          return;
        throw error;
      }
      throw new CheckFailure("PRIVATE_CASE_VISIBLE");
    };
    // A failed login leaves only a guest. Test it before logging out, then
    // replay the original authenticated cookie without refreshing or clearing it.
    await denied(stale, 404);
    if (progress.stale) {
      const { token, expiresAt } = progress.stale;
      check(tokenPattern.test(token) && Number.isSafeInteger(expiresAt), "STATE");
      await denied(profile(undefined, token), 401);
      progress.staleCheck = expiresAt > Date.now() / 1000 ? "denied" : "expired";
      delete progress.stale;
      save();
    }
    check(progress.staleCheck === "denied" || progress.staleCheck === "expired", "STALE_SESSION");
  }
  await stale.controller.disconnect();
  const result = {
    network: "testnet",
    synthetic: true,
    account: address(),
    owners: [1, 2],
    revoked: [0],
    transactions: changes.map(({ type, ruleId, hash }) => ({ type, ruleId, hash })),
  };
  for (const index of [1, 2]) {
    const current = await login(index);
    try {
      if (!mission || !progress || !runId) continue;
      const opened = confirmed(await current.api.run(runId), mission);
      check(opened.revoked, "REVOKE");
      if (index !== 2) continue;
      check(policy, "MISSION");
      await policy.verify(opened);
      const transactions = await verifyRevocation(mission, opened, server);
      const deadline = opened.agreement.claimEnd;
      const access = {
        recoveredBy: [1, 2],
        retiredOwnerDenied: true,
        staleSession: progress.staleCheck,
        sponsorPolicyHash: progress.fundingRoute?.policyHash ?? null,
      };
      if (ledgerTimestamp((await server.getLatestLedger()).closeTime) < deadline) {
        log(
          `Rerun the same command after ${new Date(deadline * 1000).toISOString()} to verify the refund.`,
        );
        return { ...result, mission: { ...access, transactions, status: "awaiting-refund", deadline } };
      }
      const id = await refund(current, mission, { log, wait });
      const closed = await verifyRefund(current.api, mission, opened, id, transactions, server);
      return { ...result, mission: { ...access, status: "refunded", ...closed } };
    } finally {
      await current.controller.disconnect();
    }
  }
  return result;
}

export async function run(args: string[], options?: Options) {
  const name = args[2];
  check(
    args[0] === "--confirm-testnet-writes" &&
      (args.length === 1 ||
        (args.length === 3 && args[1] === "--with-funded-case" && name && caseName.test(name))),
    "CONFIRM",
  );
  const config: Options = options ?? {
    directory: defaultDirectory(),
    server: testnetServer(),
    configured: process.env.STEED_FUNDING_GATEWAY,
    send: (url, init) => fetch(url, { ...init, proxy: false, verbose: false }),
    log: (message) => process.stderr.write(`${message}\n`),
  };
  const release = await preflight(config, !!name);
  return withJournal(
    release.dir,
    release.pin,
    (journal) =>
      lifecycle(config, release.live, journal, name ? admission(config, release, journal) : undefined),
    name,
  );
}

export function reason(error: unknown) {
  if (error instanceof CheckFailure) return error.message;
  if (error instanceof ClientError && Object.hasOwn(errors, error.detail.code)) return error.detail.code;
  if (
    error instanceof AccountError ||
    error instanceof ProvisionError ||
    error instanceof LedgerError ||
    error instanceof ReceiptError
  )
    return error.code;
  return "UNAVAILABLE";
}

if (import.meta.main) {
  try {
    const summary = await run(Bun.argv.slice(2));
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } catch (error) {
    const code = reason(error);
    process.stderr.write(
      code === "CONFIRM"
        ? "Requires --confirm-testnet-writes for up to four synthetic owner changes. Add --with-funded-case NAME for one sponsored 100 XLM Testnet mission.\n"
        : code === "OWNER_REQUEST_RETIRED"
          ? "The passkey request expired before submission. Run the command again for a fresh approval.\n"
          : `Synthetic account check stopped (${code}).\n`,
    );
    process.exitCode = 1;
  }
}
