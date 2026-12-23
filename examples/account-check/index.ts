// bun examples/account-check/index.ts --confirm-testnet-writes
// Reuse this command with the same project and deployment to reconcile a pending
// submission or recheck the surviving owners. Never send a settlement transaction.
import type { NetworkStatus } from "@steed/engine/desk";
import { deployment } from "@steed/schema";
import { StrKey, xdr } from "@stellar/stellar-sdk";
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
  type ReadRpc,
  testnetServer,
} from "../../packages/provision/src";
import { codeKey, instanceKey, requireNetwork } from "../../packages/provision/src/health";
import {
  API,
  authenticator,
  CheckFailure,
  check,
  type Journal,
  ORIGIN,
  publicRelease,
  withJournal,
} from "./state";

type Request = NonNullable<AccountOptions["fetch"]>;
type Options = { directory: string; server: ReadRpc; send: Request; log: (line: string) => void };
const consent = { acceptFullOwnership: true } as const;
const tokenPattern = /^[\w-]{43}$/;
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const expected = ["create", "add", "add", "remove"] as const;
const roles = ["primary", "backup", "replacement"] as const;

async function preflight({ server, send, directory }: Options) {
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
  const status = (await get("/network")) as NetworkStatus;
  check(
    status?.network === "testnet" && status.paused === false && status.passkeys === true,
    "TESTNET_DISABLED",
  );
  check(status.epoch === local.epoch && status.core === local.core, "DEPLOYMENT");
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
  return { dir, pin, core: live.core };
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

async function lifecycle({ send, log }: Options, core: string, journal: Journal) {
  const { state, save } = journal;
  const { changes } = state;
  changes.forEach(validate);
  const address = () => changes[0]!.address;
  const profile = (index?: number, cookie = "") => {
    let token = cookie;
    let ownerSession = false;
    const request: Request = async (url, init) => {
      const path = url.slice(ORIGIN.length + "/api/v1".length);
      check(
        url === `${ORIGIN}/api/v1${path}` &&
          [
            "/guest-sessions",
            "/guest-sessions/logout",
            "/auth/capabilities",
            "/auth/challenges",
            "/auth/verify",
            "/auth/relay",
            "/auth/reconcile",
          ].includes(path),
        "URL",
      );
      const headers = new Headers(init.headers);
      headers.set("Origin", ORIGIN);
      if (token) {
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
        ownerSession = false;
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
        ownerSession = true;
      },
    });
    return {
      controller,
      hasOwnerSession: () => ownerSession,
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
      // Only the original owner's check of an expired, unused challenge can
      // retire this intent. A timeout or missing record must keep the journal.
      if (
        !(error instanceof AccountError && error.code === "UNSUBMITTED") ||
        !pending.hasOwnerSession() ||
        !changes.length ||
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
  if (changes.length === 2 || changes.length === 3) {
    log("Checking independent sign-in and replacing the original owner");
    const original = await login(0);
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
  await stale.controller.disconnect();
  for (const index of [1, 2]) {
    const { controller } = await login(index);
    await controller.disconnect();
  }
  return {
    network: "testnet",
    synthetic: true,
    account: address(),
    owners: [1, 2],
    revoked: [0],
    transactions: changes.map(({ type, ruleId, hash }) => ({ type, ruleId, hash })),
  };
}

export async function run(args: string[], options?: Options) {
  check(args.length === 1 && args[0] === "--confirm-testnet-writes", "CONFIRM");
  const config: Options = options ?? {
    directory: defaultDirectory(),
    server: testnetServer(),
    send: (url, init) => fetch(url, { ...init, proxy: false, verbose: false }),
    log: (message) => process.stderr.write(`${message}\n`),
  };
  const { dir, pin, core } = await preflight(config);
  return withJournal(dir, pin, (journal) => lifecycle(config, core, journal));
}

export function reason(error: unknown) {
  if (error instanceof CheckFailure) return error.message;
  if (error instanceof AccountError || error instanceof ProvisionError) return error.code;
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
        ? "Requires --confirm-testnet-writes for up to four sponsored synthetic owner changes.\n"
        : code === "OWNER_REQUEST_RETIRED"
          ? "The owner request expired before submission. Run the command again to start a fresh change.\n"
          : `Synthetic account check stopped (${code}).\n`,
    );
    process.exitCode = 1;
  }
}
