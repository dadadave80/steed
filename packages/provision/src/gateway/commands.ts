// SPDX-License-Identifier: GPL-3.0-only
import { Account, BASE_FEE, Contract, rpc, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { check, ProvisionError } from "../errors";
import { rpcInteger } from "../health";
import { PASSPHRASE } from "../release";
import { type Artifacts, type Gateway, kinds } from "./artifacts";
import type { Operator } from "./operator";
import { gatewaySnapshot, type Snapshot } from "./state";
import { type Change, intent, prepareGateway, resolveGateway, role } from "./transaction";

export type GatewayRpc = Pick<
  rpc.Server,
  | "getNetwork"
  | "getLedgerEntries"
  | "getLatestLedger"
  | "getTransaction"
  | "simulateTransaction"
  | "sendTransaction"
>;
export type Command = { step: "deploy" } | Extract<Change, { target: unknown }>;

export function nextAction(
  command: Command,
  s: Snapshot,
  now: number,
  confirmed: string[],
): Change | undefined {
  if (command.step === "deploy") {
    if (!s.keys.proposer) {
      check(!confirmed.includes("roles"), "MISSING");
      return { step: "roles" };
    }
    for (const build of kinds) {
      if (!s.uploaded.has(build)) {
        check(!confirmed.includes("upload-" + build), "MISSING");
        return { step: "upload", build };
      }
    }
    if (!s.live) {
      check(!confirmed.includes("deploy"), "MISSING");
      return command;
    }
    return;
  }
  const g = s.live;
  check(g, "MISSING");
  if (confirmed.includes(intent(command))) return;
  // Cancellation only matches the pending hash and revision. An inactive
  // candidate may have expired on the ledger since the proposal was made.
  if (command.step !== "cancel") check(s.uploaded.has(command.target), "MISSING");
  const p = g.pending;
  if (command.step === "propose") {
    check(
      g.active !== command.target && g.revision + 1 === command.revision && (!p || now >= p.expiresAt),
      "PROPOSAL",
    );
  } else {
    check(p && p.revision === command.revision && p.target === command.target, "PROPOSAL");
    if (command.step === "execute") {
      check(now >= p.readyAt, "EARLY");
      check(now < p.expiresAt, "PROPOSAL");
    }
  }
  return command;
}

async function commitPending(op: Operator, server: GatewayRpc) {
  const { log, persist } = op;
  const record = log.submitted;
  check(record, "CONFIG");
  try {
    const result = await resolveGateway(record, server);
    check(!log.confirmed.some((r) => r.hash === result.hash || r.intent === result.intent), "MISMATCH");
    log.confirmed.push(result);
    log.checkpoint = Math.max(log.checkpoint, result.ledger);
    delete log.submitted;
    persist(log);
  } catch (error) {
    if (error instanceof ProvisionError && (error.code === "DROPPED" || error.code === "FAILED")) {
      delete log.submitted;
      persist(log);
    }
    throw error;
  }
}

export async function administer(
  server: GatewayRpc,
  op: Operator,
  files: Artifacts,
  command: Command,
  confirmed: boolean,
) {
  check(confirmed, "CONFIRM");
  const { log, spec, m } = op;
  for (let count = 0; count < 8; count++) {
    if (log.submitted) {
      const inFlight = log.submitted.intent;
      check(
        command.step === "deploy"
          ? /^(roles|deploy|upload-)/.test(inFlight)
          : intent(command) === inFlight,
        "PENDING",
      );
      await commitPending(op, server);
    }
    const now = rpcInteger((await server.getLatestLedger()).closeTime);
    const s = await gatewaySnapshot(server, spec, m.coreHash, log.checkpoint);
    const action = nextAction(
      command,
      s,
      now,
      log.confirmed.map((r) => r.intent),
    );
    if (!action) {
      check(s.live, "MISSING");
      if (command.step !== "deploy" && command.revision === s.live.revision) {
        if (command.step === "execute")
          check(!s.live.pending && s.live.active === command.target, "MISMATCH");
        if (command.step === "cancel") check(!s.live.pending, "MISMATCH");
      }
      return { ledger: s.ledger, gateway: s.live, confirmed: log.confirmed };
    }
    check(log.confirmed.length < 48, "QUOTA");
    const signer = role(action),
      account = s.keys[signer];
    check(account, "MISSING");
    const { tx, record } = await prepareGateway({
      spec,
      files,
      action,
      payer: op.payer(signer),
      account,
      checkpoint: s.ledger,
      now,
      version: s.live?.version ?? 0,
      server,
    });
    log.submitted = record;
    log.checkpoint = s.ledger;
    op.persist(log);
    try {
      const response = await server.sendTransaction(tx);
      check(
        response.hash === record.hash &&
          (response.status === "PENDING" || response.status === "DUPLICATE"),
        "PENDING",
      );
    } catch {
      throw new ProvisionError("PENDING", record.hash);
    }
  }
  throw new ProvisionError("PENDING");
}

/** Unsigned read-only probes show the effect of a change on future sponsorship only. */
export async function probe(server: GatewayRpc, spec: Gateway, s: Snapshot) {
  const live = s.live;
  check(live, "MISSING");
  const rows: Record<string, { accepted: boolean; ledger: number }> = {};
  for (const [name, source, file] of [
    ["mission", 1, 300],
    ["payment", 2, 300],
    ["observer", 3, 300],
    ["shortPayment", 2, 30],
  ] as const) {
    const tx = new TransactionBuilder(
      new Account(spec.owners.sponsor, s.keys.sponsor.seqNum.toString()),
      {
        fee: BASE_FEE,
        networkPassphrase: PASSPHRASE,
        timebounds: { minTime: 0, maxTime: 0 },
      },
    )
      .addOperation(
        new Contract(spec.address).call(
          "allows",
          ...[source, 600, file].map((n) => xdr.ScVal.scvU32(n)),
        ),
      )
      .build();
    const response = await server.simulateTransaction(tx, undefined, "enforce");
    check(
      rpc.Api.isSimulationSuccess(response) &&
        !rpc.Api.isSimulationRestore(response) &&
        response.latestLedger >= s.ledger &&
        response.result?.retval.type === "scvBool" &&
        !response.result.auth.length,
      "MISMATCH",
    );
    const accepted = response.result.retval.b;
    check(accepted === (file === 300 || live.active === "v1"), "MISMATCH");
    rows[name] = { accepted, ledger: response.latestLedger };
  }
  const last = await gatewaySnapshot(
    server,
    spec,
    live.coreHash,
    Math.max(...Object.values(rows).map((x) => x.ledger)),
  );
  check(
    last.live && last.live.version === live.version && last.live.policyHash === live.policyHash,
    "MISMATCH",
  );
  return rows;
}
