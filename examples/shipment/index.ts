// SPDX-License-Identifier: GPL-3.0-only
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { proofRequest, type Raw, sealRecord, toFiling } from "@steed/mission/waybill";
import type { ProofBundle, ProofRequest } from "@steed/prover";
import { prove } from "@steed/prover/engine";
import { testnetServer } from "@steed/provision";
import {
  carrierSeed,
  decodeLink,
  encodeLink,
  orderHash,
  shipmentId,
  tripNonce,
} from "@steed/sdk/shipment";
import { checkShipment, type ShipmentCheck } from "@steed/sdk/shipment-check";
import { keySigner, waybillChain, waybillId } from "@steed/sdk/waybill";
import {
  type Answer,
  type Chain,
  type Landed,
  WAYBILL_PIN as PIN,
  type Signer,
  type Waybill,
  type WaybillTerms,
} from "@steed/sdk/waybill-types";
import { Address, Keypair, type rpc, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { requestFunding } from "../../packages/provision/src/cli";
import { readPrivateFile, withDirectory, writePrivateFile } from "../../packages/provision/src/files";
import { accountKey, codeKey, instanceKey, requireNetwork } from "../../packages/provision/src/health";
import { RPC_URL } from "../../packages/provision/src/release";
import { type Lookup, loadProver, lookUp, preflight, type Store } from "../../scripts/waybill-finish";

const usage = `Runs one sample shipment of three trips on Stellar Testnet, then checks its link without a Steed server.

  bun --no-env-file examples/shipment/index.ts --check
  bun --no-env-file examples/shipment/index.ts --confirm-testnet-writes --dir <private folder>
  bun --no-env-file examples/shipment/index.ts --link <link>

--check reads the contract and makes the proofs on this machine. It sends nothing.
The run makes new keys in the private folder, which must be outside Git. The public faucet pays.
If it stops half way, run the same command with the same folder. It looks up what it sent first.
--link checks a shipment link against Stellar alone. It sends nothing.`;

const XLM = 10_000_000n;
const EACH = 5n * XLM;
const HOUR = 3600n;
/** The box is opened half way through trip 2. Everything else goes well. Fees are pickup, delivery and bonus, in XLM. */
export const TRIPS = [
  { carrier: "carrier A", giver: "factory", receiver: "port hub", fees: [10n, 50n, 20n], opened: false },
  {
    carrier: "carrier B",
    giver: "port hub",
    receiver: "city depot",
    fees: [15n, 70n, 30n],
    opened: true,
  },
  { carrier: "carrier C", giver: "city depot", receiver: "clinic", fees: [5n, 25n, 10n], opened: false },
] as const;
/** What the ledger must show at the end, in XLM. */
export const ENDS = "A 80, B 85, C 40, shipper 30, contract 0";
export const LIES = ["changed answer", "swapped readings"] as const;
/** The order file. The link carries its hash, so this label belongs to the link. */
export const ORDER = JSON.stringify({
  v: 1,
  number: "204",
  goods: [{ name: "Vaccine, single-dose vials", quantity: 400, unit: "doses" }],
  deliverTo: "Harbor Street Clinic, North point",
  needBy: "2027-01-15T09:00:00Z",
  note: "Steed's own sample on Stellar Testnet. The companies, goods, boxes, seals and loggers are made up, and one script held every key.",
});
const SEATS = [
  "shipper",
  "factory",
  "port hub",
  "city depot",
  "clinic",
  ...TRIPS.map((t) => t.carrier),
] as const;
type Seat = (typeof SEATS)[number];
/** The proof window in seconds. A stopped run has this long to go on after a delivery. */
const PROVE = 3600;
/** Seconds between a pickup and its delivery. */
const TRIP = 30;
/** How long the SDK lets a signed transaction land, in seconds on the ledger's clock. */
const VALID = 300;
const POLLS = 500;
const TRIES = 20;
/** An open renews the shared v1 verifier when it has fewer ledgers left than this and the waybill's own life. */
const VERIFIER_FLOOR = 180_000;

function must(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const word = (decimal: string) => BigInt(decimal).toString(16).padStart(64, "0");
const said = (answer: Answer<unknown>) =>
  answer.kind === "ok" ? "ok" : `${answer.kind} ${answer.kind === "refused" ? answer.code : answer.why}`;

type Step = "accounts" | "open" | "pickup" | "deliver" | `lie: ${(typeof LIES)[number]}` | "prove";
type Sent = {
  step: Step;
  hash: string;
  deadline: number;
  // sent: it may have landed. expired: it never landed, and no longer can.
  state: "sent" | "landed" | "refused" | "failed" | "expired";
  code?: number;
  paid?: { to: string; amount: string };
};
type Prove = (request: ProofRequest) => Promise<ProofBundle>;
type Secrets = {
  seats: Record<Seat, string>;
  key: string;
  box: string;
  salts: string[];
  invented: string;
};
type Log = {
  shipper: string;
  start?: number;
  bundles?: { real: ProofBundle; invented?: ProofBundle };
  sent: Sent[];
};

const addressOf = (secrets: Secrets, seat: Seat) => keySigner(secrets.seats[seat]).address;
/** The seed of the simulated logger of trip n, from 0. It is the carrier's own, as in the app. */
const loggerOf = (secrets: Secrets, n: number) =>
  carrierSeed(secrets.box, n + 1, 0, addressOf(secrets, TRIPS[n]!.carrier));
/** Every term of the three waybills follows from the saved secrets and the start time, so a second run opens the same ones. */
export function planOf(secrets: Secrets, start: number) {
  const at = (seat: Seat) => addressOf(secrets, seat);
  const parts = {
    key: secrets.key,
    sponsor: at("shipper"),
    origin: at("factory"),
    destination: at("clinic"),
    orderHash: orderHash(new TextEncoder().encode(ORDER)),
  };
  const id = shipmentId(parts);
  const trips = TRIPS.map((trip, n): WaybillTerms => {
    const seed = Buffer.from(loggerOf(secrets, n), "hex");
    // The next pickup is due after this delivery is, so a late trip does not cancel the next one.
    const from = BigInt(start) + 2n * BigInt(n) * HOUR;
    return {
      nonce: tripNonce(secrets.key, id, n + 1, 0),
      sponsor: parts.sponsor,
      carrier: at(trip.carrier),
      giver: at(trip.giver),
      receiver: at(trip.receiver),
      logger: hex(Keypair.fromRawEd25519Seed(seed).rawPublicKey()),
      pickup_fee: trip.fees[0] * XLM,
      delivery_fee: trip.fees[1] * XLM,
      bonus: trip.fees[2] * XLM,
      pickup_by: from + HOUR,
      deliver_by: from + 2n * HOUR,
      prove_secs: PROVE,
    };
  });
  const waybillIds = trips.map((terms) => waybillId(terms));
  const link = `/shipment/${id}#${encodeLink({ contract: PIN.contract, ...parts, waybillIds })}`;
  return { id, trips, waybillIds, link };
}

/** Whether the opens would also renew the verifier that v1 and this contract share. Nobody approved that. */
export function renewsVerifier(left: number, start: number, now: number) {
  const last = start + 2 * TRIPS.length * Number(HOUR);
  return left < Math.floor((last - now + PROVE) / 4) + VERIFIER_FLOOR;
}

/** What the simulated logger measured, once a second from the pickup to the delivery. A broken seal stays broken. */
function readings(opened: boolean, pickedAt: number, deliveredAt: number): Raw[] {
  const usual = [480, 455, 520, 600];
  return Array.from({ length: deliveredAt - pickedAt + 1 }, (_, s) => ({
    at: (pickedAt + s) * 1000,
    centi: usual[s % 4]!,
    opened: opened && 2 * s >= deliveredAt - pickedAt,
  }));
}
/** The logger's signed record of trip n and, on the trip where the box is opened, the liar's invented one. */
function recordsOf(
  secrets: Secrets,
  n: number,
  trip: { id: string; pickedAt: number; deliveredAt: number },
) {
  const { opened } = TRIPS[n]!;
  const raw = (open: boolean) => readings(open, trip.pickedAt, trip.deliveredAt);
  return {
    real: sealRecord({
      ...trip,
      loggerSeed: loggerOf(secrets, n),
      raw: raw(opened),
      salt: secrets.salts[n]!,
    }),
    // The liar has no logger key.
    invented: opened
      ? sealRecord({ ...trip, loggerSeed: random(), raw: raw(false), salt: secrets.invented })
      : undefined,
  };
}
/** Real proofs, both bound to the logger's record. Only one is about its readings. */
async function proofsOf({ real, invented }: ReturnType<typeof recordsOf>, make: Prove) {
  return {
    real: await make(proofRequest(real)),
    invented: invented && (await make({ ...proofRequest(invented), context: real.context })),
  };
}
const newSecrets = (): Secrets => ({
  seats: Object.fromEntries(SEATS.map((seat) => [seat, random()])) as Secrets["seats"],
  key: random(),
  box: random(),
  salts: TRIPS.map(random),
  invented: random(),
});

/** Who has what, in stroops, worked out from the terms and states the ledger holds. Carriers are in the order of the trips. */
export function amountsOf(waybills: readonly Waybill[]) {
  const ends = { carriers: [] as bigint[], shipper: 0n, contract: 0n };
  for (const { terms, state, picked_at, delivered_at } of waybills) {
    const all = terms.pickup_fee + terms.delivery_fee + terms.bonus;
    const earned =
      (picked_at ? terms.pickup_fee : 0n) +
      (delivered_at ? terms.delivery_fee : 0n) +
      (state === "Cold" ? terms.bonus : 0n);
    ends.carriers.push(earned);
    if (["Cold", "Warm", "Refunded"].includes(state)) ends.shipper += all - earned;
    else ends.contract += all - earned;
  }
  return ends;
}
const inXlm = (stroops: bigint) => String(Number(stroops) / Number(XLM));
export function amountsLine({ carriers, shipper, contract }: ReturnType<typeof amountsOf>) {
  return [
    ...carriers.map((stroops, n) => `${String.fromCharCode(65 + n)} ${inXlm(stroops)}`),
    `shipper ${inXlm(shipper)}`,
    `contract ${inXlm(contract)}`,
  ].join(", ");
}

/** Checks a link from its own text and the ledger. No Steed server is asked. */
export async function checkLink(link: string, chain: Pick<Chain, "time" | "read" | "opened">) {
  const [, id, fragment] = /\/shipment\/([a-f0-9]{64})#(.+)$/.exec(link) ?? [];
  must(id && fragment, "This is not a whole shipment link.");
  const parts = decodeLink(fragment);
  must(!("fault" in parts), `This link cannot be read: ${"fault" in parts ? parts.fault : ""}.`);
  const check = await checkShipment(id, parts, chain);
  return {
    check,
    ids: parts.waybillIds,
    amounts: amountsLine(amountsOf(check.tries.map((t) => t.waybill))),
  };
}
/** The shipment arrived and every answer holds. The search for hidden waybills only reaches back about seven days. */
export const holds = ({ state, rows }: ShipmentCheck) =>
  state === "arrived" &&
  Object.entries(rows).every(
    ([row, is]) => is === "holds" || (row === "hidden" && is === "cannot-check"),
  );

export type Options = {
  chain: Chain;
  /** Reads only. It checks the finished link. */
  reader: Pick<Chain, "time" | "read" | "opened">;
  lookup: Lookup;
  exists: (address: string) => Promise<boolean>;
  friendbot: (address: string) => Promise<void>;
  /** Ledgers left of the verifier's contract and its code, whichever ends first. */
  verifierLeft: () => Promise<number>;
  prove: Prove;
  store: Store;
  sleep?: () => Promise<unknown>;
  say?: (line: string) => void;
};

export async function ship(o: Options) {
  const { chain, lookup, store, sleep = () => Bun.sleep(1200), say = () => {} } = o;
  await preflight(chain);

  const names = ["shipment", ...TRIPS.map((_, n) => `trip-${n + 1}`)];
  if (!store.load("keys.json")) {
    must(
      names.every((name) => !store.load(`${name}.json`)),
      "This folder has a log but no keys.",
    );
    store.save("keys.json", JSON.stringify(newSecrets()));
  }
  const secrets = JSON.parse(store.load("keys.json")!) as Secrets;
  const signer = (seat: Seat) => keySigner(secrets.seats[seat]);
  const shipper = signer("shipper");

  function open(name: string) {
    const text = store.load(`${name}.json`);
    const log: Log = text ? JSON.parse(text) : { shipper: shipper.address, sent: [] };
    must(log.shipper === shipper.address, "The log in this folder belongs to another run.");
    return { log, name, save: () => store.save(`${name}.json`, JSON.stringify(log)) };
  }
  type Job = ReturnType<typeof open>;

  /** Looks one sent transaction up until its end is certain. It never sends. */
  async function settle(sent: Sent, save: () => void) {
    for (let i = 0; sent.state === "sent"; i++) {
      must(
        i < POLLS,
        `No certain answer yet for ${sent.step} ${sent.hash}. Run the same command again. It looks this up first.`,
      );
      if (i) await sleep();
      const found = await lookup(sent.hash).catch(() => undefined);
      if (!found) continue;
      if (found.status === "NOT_FOUND") {
        // Never landed: its time is over, and this node still knows every ledger it could have landed in.
        if (found.latest <= sent.deadline || found.oldest > sent.deadline - VALID) continue;
        sent.state = "expired";
      } else {
        sent.code = found.code;
        sent.paid = found.paid && { to: found.paid.to, amount: found.paid.amount };
        sent.state = found.status === "SUCCESS" ? "landed" : found.code === 307 ? "refused" : "failed";
      }
      save();
    }
  }

  /** One transaction, at most once on the ledger. Its hash is on disk before the SDK has it to send. */
  async function once(
    { log, name, save }: Job,
    step: Step,
    payer: Signer,
    go: (payer: Signer) => Promise<Answer<Landed>>,
  ) {
    const want = step.startsWith("lie: ") ? "refused" : "landed";
    const last = log.sent.findLast((s) => s.step === step);
    if (last) {
      await settle(last, save);
      if (last.state === want) return;
      must(last.state === "expired", `${name} ${step} ${last.hash} ended as ${last.state} on Testnet.`);
    }
    for (let tries = 0; ; tries++) {
      let mine: Sent | undefined;
      const noted: Signer = {
        ...payer,
        async transaction(envelope) {
          must(!mine, "The SDK asked for a second signature.");
          const signed = await payer.transaction(envelope);
          const tx = TransactionBuilder.fromXDR(signed, PIN.passphrase);
          const deadline = Number(tx instanceof Transaction && tx.timeBounds?.maxTime);
          must(deadline > 0, "A transaction without a deadline is not sent.");
          const next: Sent = { step, hash: hex(tx.hash()), deadline, state: "sent" };
          log.sent.push(next);
          save();
          mine = next;
          return signed;
        },
      };
      const answer = await go(noted);
      const sent = mine as Sent | undefined;
      if (sent) {
        await settle(sent, save);
        say(`${name} ${step} ${sent.hash} ${sent.state}${sent.code ? ` ${sent.code}` : ""}`);
        must(
          sent.state !== "expired",
          `${name} ${step} ${sent.hash} never landed (${said(answer)}). Run the same command again.`,
        );
        must(sent.state === want, `${name} ${step} ${sent.hash} ended as ${sent.state} on Testnet.`);
        must(
          answer.kind === "ok" || answer.kind === "silent",
          `The SDK said "${said(answer)}" for ${name} ${step} ${sent.hash}, but the ledger shows it as ${sent.state}.`,
        );
        return;
      }
      // Nothing was signed, so nothing was sent. No answer, and a clock that is not there yet, may pass.
      const passing = answer.kind === "silent" || (answer.kind === "refused" && answer.code === 306);
      must(passing && tries < TRIES, `${name} ${step}: ${said(answer)}. Nothing was sent.`);
      await sleep();
    }
  }

  async function told<T>(what: string, ask: () => Promise<Answer<T>>): Promise<T> {
    for (let tries = 0; ; tries++) {
      const answer = await ask();
      if (answer.kind === "ok") return answer.value;
      must(answer.kind === "silent" && tries < TRIES, `${what}: ${said(answer)}.`);
      await sleep();
    }
  }
  const clock = async () => (await told("The ledger's time", () => chain.time())).at;
  async function reach(id: string, what: string, there: (w: Waybill) => boolean): Promise<Waybill> {
    for (let i = 0; i < TRIES; i++) {
      const [w] = await told("The waybill", () => chain.read([id]));
      if (w && there(w)) return w;
      await sleep();
    }
    throw Error(`Waybill ${id} is not ${what} on Testnet.`);
  }

  const setup = open("shipment");
  // Before the first transaction, and again before the first lock: a stopped run may go on much later.
  const guard = async (start: number) =>
    must(
      !renewsVerifier(await o.verifierLeft(), start, await clock()),
      "Opening these waybills would also renew v1's verifier, which is not approved. No waybill was opened now.",
    );
  if (!setup.log.start) await guard(await clock());
  if (!(await o.exists(shipper.address))) {
    // The faucet sends its own transaction. A lost answer is settled by looking for the account.
    await o.friendbot(shipper.address).catch(() => {});
    for (let i = 0; !(await o.exists(shipper.address)); i++) {
      must(i < TRIES, "The faucet has not paid yet. Run the same command again.");
      await sleep();
    }
  }
  await once(setup, "accounts", shipper, (payer) =>
    chain.createAccounts(
      payer,
      SEATS.filter((seat) => seat !== "shipper").map((seat) => signer(seat).address),
      EACH,
    ),
  );
  if (!setup.log.start) {
    setup.log.start = await clock();
    setup.save();
  }
  const { trips, waybillIds, link } = planOf(secrets, setup.log.start);
  const jobs = TRIPS.map((_, n) => open(`trip-${n + 1}`));

  // The shipper locks all three trips before the first box moves.
  if (jobs.some(({ log }) => !log.sent.some((s) => s.step === "open" && s.state === "landed")))
    await guard(setup.log.start);
  for (const [n, terms] of trips.entries())
    await once(jobs[n]!, "open", shipper, (payer) =>
      chain.send({ kind: "open", terms }, { payer, signers: [] }),
    );

  for (const [n, trip] of TRIPS.entries()) {
    const [job, id] = [jobs[n]!, waybillIds[n]!];
    const { log, save } = job;
    await once(job, "pickup", shipper, (payer) =>
      chain.send({ kind: "pickup", id }, { payer, signers: [signer(trip.giver), signer(trip.carrier)] }),
    );
    const { picked_at: pickedAt } = await reach(id, "picked up", (w) => w.picked_at > 0);
    while ((await clock()) < pickedAt + TRIP) await sleep();
    await once(job, "deliver", shipper, (payer) =>
      chain.send({ kind: "deliver", id }, { payer, signers: [signer(trip.receiver)] }),
    );
    const { delivered_at: deliveredAt } = await reach(id, "delivered", (w) => w.delivered_at > 0);

    const made = recordsOf(secrets, n, { id, pickedAt, deliveredAt });
    if (!log.bundles) {
      log.bundles = await proofsOf(made, o.prove);
      save();
    }
    const { real, invented } = log.bundles;
    must(word(real.publicSignals[2]) === made.real.root, "The saved proof is about other readings.");
    const honest = toFiling(made.real, real);
    must(honest.cold === !trip.opened, "The real proof does not say what the box went through.");
    // The carrier whose box was opened wants the bonus anyway. The contract must refuse both ways.
    if (invented) {
      const claims = {
        "changed answer": { ...honest, cold: true },
        "swapped readings": toFiling(made.real, invented),
      };
      must(claims["swapped readings"].cold, "The invented proof must say that the trip passed.");
      for (const name of LIES)
        await once(job, `lie: ${name}`, signer(trip.carrier), async (payer) => {
          must(
            (await clock()) < deliveredAt + PROVE - 30,
            `The proof window of waybill ${id} is over. Use a new folder.`,
          );
          const limits = await chain.ask({ kind: "prove", id, ...honest });
          if (limits.kind !== "ok") return limits;
          return chain.recordRefusal(
            { kind: "prove", id, ...claims[name] },
            { payer, limits: limits.value.limits },
          );
        });
    }
    await once(job, "prove", shipper, (payer) =>
      chain.send({ kind: "prove", id, ...honest }, { payer, signers: [] }),
    );
    const ended = await reach(id, "closed", (w) => w.closed_at > 0);
    must(ended.state === (trip.opened ? "Warm" : "Cold"), `Waybill ${id} ended ${ended.state}.`);
  }

  // From the link and the ledger alone. Then the contract's own payment events must give the same amounts.
  let seen = await checkLink(link, o.reader);
  for (let i = 0; i < TRIES && (!holds(seen.check) || seen.check.rows.hidden !== "holds"); i++) {
    await sleep();
    seen = await checkLink(link, o.reader);
  }
  must(
    holds(seen.check),
    `The link does not hold: ${seen.check.state}. ${seen.check.faults.join(". ")}`,
  );
  must(seen.amounts === ENDS, `The ledger shows ${seen.amounts}, not ${ENDS}.`);
  const paid = (seat: Seat) =>
    jobs
      .flatMap(({ log }) => log.sent)
      .reduce((sum, s) => sum + (s.paid?.to === signer(seat).address ? BigInt(s.paid.amount) : 0n), 0n);
  const [carriers, back] = [TRIPS.map((t) => paid(t.carrier)), paid("shipper")];
  const locked = trips.reduce((sum, t) => sum + t.pickup_fee + t.delivery_fee + t.bonus, 0n);
  const contract = locked - back - carriers.reduce((sum, stroops) => sum + stroops, 0n);
  const events = amountsLine({ carriers, shipper: back, contract });
  must(events === ENDS, `The contract's payment events show ${events}, not ${ENDS}.`);
  return { link, amounts: seen.amounts, check: seen.check, ids: waybillIds };
}

type Entries = Pick<rpc.Server, "getLedgerEntries">;
async function lastLedger(server: Entries, keys: xdr.LedgerKey[]) {
  const { entries, latestLedger } = await server.getLedgerEntries(...keys);
  must(entries.length === keys.length, "Stellar does not hold every entry this needs.");
  return { until: Math.min(...entries.map((e) => e.liveUntilLedgerSeq ?? 0)), latestLedger };
}
/** Until when the ledger keeps what a link's check reads: the waybills, the contract and its code. */
export async function keptUntil(server: Entries, ids: readonly string[], now = Date.now()) {
  const waybills = ids.map((id) =>
    xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(PIN.contract).toScAddress(),
        key: xdr.ScVal.scvVec([
          xdr.ScVal.scvSymbol("Waybill"),
          xdr.ScVal.scvBytes(Buffer.from(id, "hex")),
        ]),
        durability: xdr.ContractDataDurability.persistent,
      }),
    ),
  );
  const { until, latestLedger } = await lastLedger(server, [
    instanceKey(PIN.contract),
    codeKey(PIN.wasmSha256),
    ...waybills,
  ]);
  const about = new Date(now + (until - latestLedger) * 5000).toISOString().slice(0, 10);
  return `Stellar keeps these waybills until ledger ${until}, about ${about} at five seconds a ledger, unless Testnet is reset first.`;
}
const VERIFIER_CODE = "de49a218ab5639787458f194b9aad4d7cfe33293a9dec042d83d5f75b665d2ac";
async function verifierLeft(server: Entries) {
  const { until, latestLedger } = await lastLedger(server, [
    instanceKey(PIN.verifier),
    codeKey(VERIFIER_CODE),
  ]);
  return until - latestLedger;
}

const report = (check: ShipmentCheck) => [
  ...check.tries.map((t) => `trip ${t.index} ${t.waybill.id} ${t.waybill.state}`),
  ...Object.entries(check.rows).map(([row, is]) => `${row}: ${is}`),
  ...check.faults,
  ...check.notes,
];

async function main(args: string[]) {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      check: { type: "boolean" },
      "confirm-testnet-writes": { type: "boolean" },
      dir: { type: "string" },
      link: { type: "string" },
    },
  });
  const { check, dir, link } = values;
  const write = values["confirm-testnet-writes"];
  if ([check, write, link].filter(Boolean).length !== 1 || Boolean(write) !== Boolean(dir)) return usage;

  const server = testnetServer();
  await requireNetwork(server);
  const reader = waybillChain(RPC_URL);
  if (link) {
    const seen = await checkLink(link, reader);
    const lines = [...report(seen.check), seen.amounts];
    must(holds(seen.check), [...lines, `This link does not hold: ${seen.check.state}.`].join("\n"));
    return [...lines, await keptUntil(server, seen.ids)].join("\n");
  }
  const assets = await loadProver();
  const make: Prove = (request) => prove(request, assets);
  if (check) {
    await preflight(reader);
    const left = await verifierLeft(server);
    const time = await reader.time();
    must(time.kind === "ok", "Stellar did not answer.");
    must(
      !renewsVerifier(left, time.value.at, time.value.at),
      "A run now would also renew v1's verifier.",
    );
    const at = 1_800_000_000;
    const rehearsed = await proofsOf(
      recordsOf(newSecrets(), 1, { id: random(), pickedAt: at, deliveredAt: at + TRIP }),
      make,
    );
    must(
      rehearsed.real.publicSignals[0] === "0" && rehearsed.invented?.publicSignals[0] === "1",
      "The proofs do not say what they should.",
    );
    return [
      `Contract ${PIN.contract} is the pinned one. Nothing was sent.`,
      `v1's verifier has ${left} ledgers left, so a run now does not renew it.`,
      "The real proof of the opened box says failed. The proof about invented readings says passed.",
      `A run must end with ${ENDS}.`,
    ].join("\n");
  }

  const outcome = await withDirectory(resolve(dir!), async (_, own) => {
    try {
      const result = await ship({
        chain: reader,
        reader: waybillChain(RPC_URL),
        lookup: (id) => lookUp(server, id),
        exists: async (address) => {
          const { entries } = await server.getLedgerEntries(accountKey(address));
          return entries.length > 0;
        },
        friendbot: requestFunding,
        verifierLeft: () => verifierLeft(server),
        prove: make,
        store: {
          load: (name) => (existsSync(join(own, name)) ? readPrivateFile(join(own, name)) : undefined),
          save: (name, text) => writePrivateFile(own, name, text),
        },
        say: (line) => console.log(line),
      });
      return { result };
    } catch (error) {
      return { error };
    }
  });
  if (!outcome.result) throw outcome.error;
  const { result } = outcome;
  return [
    ...report(result.check),
    result.amounts,
    result.link,
    await keptUntil(server, result.ids),
  ].join("\n");
}

if (import.meta.main) {
  try {
    console.log(await main(process.argv.slice(2)));
    process.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "The run stopped.");
    process.exit(1);
  }
}
