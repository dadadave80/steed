import { expect, test } from "bun:test";
import { type ProofBundle, type ProofRequest, proofInputs } from "@steed/prover";
import { carrierSeed, decodeLink, orderHash, type ShipmentLink } from "@steed/sdk/shipment";
import {
  type Act,
  type Answer,
  type Chain,
  type Landed,
  WAYBILL_PIN as PIN,
  type Signer,
} from "@steed/sdk/waybill-types";
import { Account, Keypair, Operation, type rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import { loggerKey } from "../../apps/web/lib/ship/agreed";
import { fakeChain } from "../../apps/web/lib/ship/fake";
import { ORDER_FILE, TRIPS as SAMPLE } from "../../apps/web/lib/ship/sample";
import oldVector from "../../circuits/release/mission.vector.json";
import type { Found } from "../../scripts/waybill-finish";
import {
  checkLink,
  ENDS,
  keptUntil,
  LIES,
  type Options,
  ORDER,
  planOf,
  renewsVerifier,
  ship,
  TRIPS,
} from ".";

// The app's own stand-in for the contract, with a small ledger of transactions around it. No request leaves this file.
type Reply = "lost after landing" | "lost before landing" | "stops after landing";
const word = (decimal: string) => BigInt(decimal).toString(16).padStart(64, "0");

function world() {
  const state = {
    time: 1_900_000_000,
    oldest: 1_800_000_000,
    left: 250_000,
    replies: {} as Record<string, Reply[]>,
    down: false,
    faucet: 0,
    proofs: 0,
    built: 0,
    sent: [] as string[],
    names: [] as string[],
    onDisk: [] as boolean[],
  };
  const files = new Map<string, string>();
  const ledger = new Map<string, Found>();
  const signals = new Map<string, ProofBundle["publicSignals"]>();
  const accounts = new Set<string>();
  const fake = fakeChain(() => state.time);

  async function land(
    name: string,
    payer: Signer,
    run: () => Promise<Answer<Landed>>,
  ): Promise<Answer<Landed>> {
    const tx = new TransactionBuilder(new Account(payer.address, String(state.built++)), {
      fee: "100",
      networkPassphrase: PIN.passphrase,
      timebounds: { minTime: 0, maxTime: state.time + 300 },
    })
      .addOperation(Operation.bumpSequence({ bumpTo: "0" }))
      .build();
    let hash: string;
    try {
      const signed = TransactionBuilder.fromXDR(await payer.transaction(tx.toXDR()), PIN.passphrase);
      hash = Buffer.from(signed.hash()).toString("hex");
    } catch {
      return { kind: "failed", why: "wallet" };
    }
    state.sent.push(hash);
    state.names.push(name);
    state.onDisk.push([...files.values()].some((text) => text.includes(`"hash":"${hash}"`)));
    const reply = state.replies[name]?.shift();
    if (reply === "lost before landing") return { kind: "silent", why: "timeout", hash };
    state.time += 5;
    const before = new Map(fake.dump().balances);
    const answer = await run();
    const to = [...accounts].find(
      (who) => who !== payer.address && fake.balance(who) > (before.get(who) ?? 0n),
    );
    const gained =
      to ??
      (fake.balance(payer.address) > (before.get(payer.address) ?? 0n) ? payer.address : undefined);
    ledger.set(hash, {
      status: answer.kind === "ok" ? "SUCCESS" : "FAILED",
      ledger: Math.floor(state.time / 5),
      at: state.time,
      fee: "100",
      payer: payer.address,
      code: answer.kind === "refused" ? answer.code : undefined,
      paid:
        gained && name !== "accounts"
          ? { id: "", to: gained, amount: String(fake.balance(gained) - (before.get(gained) ?? 0n)) }
          : undefined,
    });
    if (reply === "stops after landing") state.down = true;
    return reply ? { kind: "silent", why: "timeout", hash } : answer;
  }
  /** The stand-in cannot check a proof. A filing is the truth when its proof is about the record it names. */
  function weigh(act: Act) {
    if (act.kind !== "prove") return;
    const about = signals.get(act.binding);
    if (about && word(about[2]) === act.root && about[0] === (act.cold ? "1" : "0"))
      fake.truth(act.id, act);
  }
  const quiet = (signer: Signer): Signer => ({
    ...signer,
    authorize: async () => "",
    transaction: async () => "",
  });
  const chain: Chain = {
    ...fake,
    async ask(act) {
      weigh(act);
      return { kind: "ok", value: { limits: "" } };
    },
    async send(act, by) {
      weigh(act);
      return land(act.kind, by.payer, () =>
        fake.send(act, { payer: quiet(by.payer), signers: by.signers.map(quiet) }),
      );
    },
    async recordRefusal(act, by) {
      const answer = await land("lie", by.payer, () =>
        fake.send(act, { payer: quiet(by.payer), signers: [] }),
      );
      const hash = state.sent.at(-1)!;
      return answer.kind === "refused" && answer.code === 307
        ? { kind: "ok", value: { hash, ledger: 1, at: state.time } }
        : answer.kind === "ok"
          ? { kind: "failed", why: "other" }
          : answer;
    },
    createAccounts: (payer, addresses, each) =>
      land("accounts", payer, async () => {
        for (const address of addresses) accounts.add(address);
        return fake.createAccounts(quiet(payer), addresses, each);
      }),
  };
  const lines: string[] = [];
  const run = (change: Partial<Options> = {}) =>
    ship({
      chain,
      reader: fake,
      lookup: async (hash) => {
        if (state.down) throw Error("down");
        return ledger.get(hash) ?? { status: "NOT_FOUND", latest: state.time, oldest: state.oldest };
      },
      exists: async (address) => accounts.has(address),
      friendbot: async (address) => {
        state.faucet++;
        accounts.add(address);
        fake.fund(address, 100_000_000_000n);
        throw Error("no answer");
      },
      verifierLeft: async () => state.left,
      prove: async (request: ProofRequest) => {
        state.proofs++;
        const { publicSignals } = proofInputs(request);
        signals.set(word(publicSignals[3]), publicSignals);
        return { ...(oldVector as unknown as ProofBundle), publicSignals };
      },
      store: { load: (name) => files.get(name), save: (name, text) => void files.set(name, text) },
      sleep: async () => {
        state.time += 5;
      },
      say: (line) => lines.push(line),
      ...change,
    });
  const steps = (name: string) =>
    (
      JSON.parse(files.get(`${name}.json`) ?? '{"sent":[]}') as {
        sent: { step: string; state: string }[];
      }
    ).sent.map((s) => `${s.step} ${s.state}`);
  return { state, files, fake, chain, lines, run, steps };
}
const PLAIN = ["open landed", "pickup landed", "deliver landed", "prove landed"];
const LIED = [...PLAIN.slice(0, 3), ...LIES.map((lie) => `lie: ${lie} refused`), "prove landed"];
const NAMES = [
  ...["accounts", "open", "open", "open"],
  ...["pickup", "deliver", "prove"],
  ...["pickup", "deliver", "lie", "lie", "prove"],
  ...["pickup", "deliver", "prove"],
];

test("plan · the app's three trips and prices, with the box opened on trip 2", () => {
  expect(TRIPS.map((t) => t.fees.map((fee) => String(fee * 10_000_000n)))).toEqual(
    SAMPLE.map((t) => [t.pickupFee, t.deliveryFee, t.bonus]),
  );
  expect(TRIPS.map((t) => t.opened)).toEqual([false, true, false]);
  // The same goods, and a label that its hash ties to the link.
  expect(JSON.parse(ORDER)).toEqual({ ...JSON.parse(ORDER_FILE), note: expect.any(String) });
  expect(ORDER).toContain("Steed's own sample");
  expect(ORDER).toContain("loggers are made up");
});

test("plan · the same secrets and start give the same waybills, and each trip follows the one before", () => {
  const seed = (n: number) => n.toString(16).padStart(64, "0");
  const seats = [
    "shipper",
    "factory",
    "port hub",
    "city depot",
    "clinic",
    "carrier A",
    "carrier B",
    "carrier C",
  ];
  const secrets = {
    seats: Object.fromEntries(seats.map((seat, n) => [seat, seed(n + 1)])),
    key: seed(20),
    box: seed(21),
    salts: [seed(22), seed(23), seed(24)],
    invented: seed(25),
  } as Parameters<typeof planOf>[0];
  const plan = planOf(secrets, 1_900_000_000);
  expect(planOf(secrets, 1_900_000_000)).toEqual(plan);
  expect(planOf(secrets, 1_900_000_001).waybillIds).not.toEqual(plan.waybillIds);
  for (const [n, terms] of plan.trips.entries()) {
    const next = plan.trips[n + 1];
    if (next) expect([next.giver, next.pickup_by > terms.deliver_by]).toEqual([terms.receiver, true]);
  }
  expect(new Set(plan.trips.map((t) => t.logger)).size).toBe(3);
  // Each logger belongs to its trip's carrier, so another carrier of that trip would have another key.
  expect(plan.trips.map((t) => t.logger)).toEqual(
    plan.trips.map(({ carrier }, n) => loggerKey(carrierSeed(secrets.box, n + 1, 0, carrier))),
  );
});

test("run · a whole shipment, two refused lies, and a link that holds by itself", async () => {
  const w = world();
  const done = await w.run();
  expect(done.amounts).toBe("A 80, B 85, C 40, shipper 30, contract 0");
  expect(done.check.tries.map((t) => t.waybill.state)).toEqual(["Cold", "Warm", "Cold"]);
  expect(new Set(Object.values(done.check.rows))).toEqual(new Set(["holds"]));
  expect(w.fake.held()).toBe(0n);
  expect(w.state.names).toEqual(NAMES);
  expect([w.steps("trip-1"), w.steps("trip-2"), w.steps("trip-3")]).toEqual([PLAIN, LIED, PLAIN]);
  expect(w.state.onDisk.every(Boolean)).toBeTrue();
  // The private folder takes files of up to 16 KB.
  expect(Math.max(...[...w.files.values()].map((text) => text.length))).toBeLessThan(16_000);
  expect((await checkLink(`https://example.org${done.link}`, w.fake)).amounts).toBe(ENDS);
  // The same command again sends nothing, proves nothing and gives the same link.
  const { proofs } = w.state;
  expect((await w.run()).link).toBe(done.link);
  expect([w.state.sent.length, w.state.proofs, w.state.faucet]).toEqual([NAMES.length, proofs, 1]);
});

test("run · stopped after any step, it looks up first and sends nothing twice", async () => {
  for (const [step, count] of Object.entries({
    accounts: 1,
    open: 3,
    pickup: 3,
    deliver: 3,
    lie: 2,
    prove: 3,
  }))
    for (let nth = 0; nth < count; nth++) {
      const w = world();
      // The first ones answer as usual.
      const usual = Array.from({ length: nth }, () => undefined as unknown as Reply);
      w.state.replies[step] = [...usual, "stops after landing"];
      await expect(w.run()).rejects.toThrow("No certain answer yet");
      w.state.down = false;
      expect((await w.run()).amounts).toBe(ENDS);
      expect(w.state.names).toEqual(NAMES);
      expect(w.state.proofs).toBe(4);
    }
});

test("run · a lost answer is settled on the ledger", async () => {
  const w = world();
  for (const step of new Set(NAMES)) w.state.replies[step] = ["lost after landing"];
  expect((await w.run()).amounts).toBe(ENDS);
  expect(w.state.names).toEqual(NAMES);
});

test("run · what never landed is sent again only once it no longer can land", async () => {
  const w = world();
  w.state.replies.open = ["lost before landing"];
  await expect(w.run()).rejects.toThrow("never landed");
  expect(w.steps("trip-1")).toEqual(["open expired"]);
  expect((await w.run()).amounts).toBe(ENDS);
  expect(w.steps("trip-1")).toEqual(["open expired", ...PLAIN]);
  // A node that forgot those ledgers proves nothing.
  const forgets = world();
  forgets.state.replies.open = ["lost before landing"];
  forgets.state.oldest = 2_000_000_000;
  await expect(forgets.run()).rejects.toThrow("No certain answer yet");
  expect(forgets.steps("trip-1")).toEqual(["open sent"]);
});

test("run · a hash that cannot be saved is never sent", async () => {
  const w = world();
  const save = (name: string, text: string) => {
    if (text.includes('"step":"pickup"')) throw Error("disk full");
    w.files.set(name, text);
  };
  await expect(w.run({ store: { load: (name) => w.files.get(name), save } })).rejects.toThrow(
    "Nothing was sent",
  );
  expect(w.state.names).toEqual(["accounts", "open", "open", "open"]);
});

test("guard · v1's verifier is never renewed by the way", async () => {
  // The contract: the waybill's life in ledgers of four seconds, and 180,000 more.
  expect(renewsVerifier(180_000 + 6300, 1000, 1000)).toBeFalse();
  expect(renewsVerifier(180_000 + 6299, 1000, 1000)).toBeTrue();
  const w = world();
  w.state.left = 180_000;
  await expect(w.run()).rejects.toThrow("renew v1's verifier");
  expect([w.state.sent.length, w.state.faucet]).toEqual([0, 0]);
  // Also when the run goes on later.
  const later = world();
  later.state.replies.accounts = ["stops after landing"];
  await expect(later.run()).rejects.toThrow("No certain answer yet");
  later.state.down = false;
  later.state.left = 180_000;
  await expect(later.run()).rejects.toThrow("renew v1's verifier");
  expect(later.state.names).toEqual(["accounts"]);
  // And between two locks.
  const between = world();
  between.state.replies.open = ["stops after landing"];
  await expect(between.run()).rejects.toThrow("No certain answer yet");
  between.state.down = false;
  between.state.left = 180_000;
  await expect(between.run()).rejects.toThrow("renew v1's verifier");
  expect(between.state.names).toEqual(["accounts", "open"]);
});

test("guard · another run's folder, and a lie the contract accepts", async () => {
  const w = world();
  await w.run();
  const keys = w.files.get("keys.json")!;
  w.files.delete("keys.json");
  await expect(w.run()).rejects.toThrow("a log but no keys");
  const other = JSON.parse(keys) as { seats: Record<string, string> };
  other.seats.shipper = "11".repeat(32);
  w.files.set("keys.json", JSON.stringify(other));
  await expect(w.run()).rejects.toThrow("belongs to another run");

  const gullible = world();
  const recordRefusal: Chain["recordRefusal"] = async (act, by) => {
    if (act.kind === "prove") gullible.fake.truth(act.id, act);
    return gullible.chain.recordRefusal(act, by);
  };
  await expect(gullible.run({ chain: { ...gullible.chain, recordRefusal } })).rejects.toThrow(
    "ended as landed",
  );
});

test("secrets · only the shipment's own key is in the link, and none is in a log or on screen", async () => {
  const w = world();
  const { link } = await w.run();
  const { seats, key, ...rest } = JSON.parse(w.files.get("keys.json")!) as {
    seats: Record<string, string>;
    key: string;
    box: string;
    salts: string[];
    invented: string;
  };
  const secrets = [...Object.values(seats), rest.box, ...rest.salts, rest.invented];
  expect(secrets).toHaveLength(13);
  const fragment = link.split("#")[1]!;
  const payload = Buffer.from(fragment.slice(3), "base64url").toString("hex");
  const parts = decodeLink(fragment) as ShipmentLink;
  expect([parts.key, parts.orderHash]).toEqual([key, orderHash(new TextEncoder().encode(ORDER))]);
  const logs = [...w.files].filter(([name]) => name !== "keys.json").map(([, text]) => text);
  for (const text of [payload, ...logs, ...w.lines])
    for (const secret of secrets) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain(Keypair.fromRawEd25519Seed(Buffer.from(secret, "hex")).secret());
    }
});

test("link · one that was cut, changed or not answered does not pass", async () => {
  const w = world();
  const { link } = await w.run();
  await expect(checkLink(link.split("#")[0]!, w.fake)).rejects.toThrow("not a whole shipment link");
  await expect(checkLink(link.slice(0, -4), w.fake)).rejects.toThrow("damaged");
  const moved = link.replace(/shipment\/[a-f0-9]{64}/, `shipment/${"ab".repeat(32)}`);
  expect((await checkLink(moved, w.fake)).check.state).toBe("fails");
  const silent = { ...w.fake, read: async () => ({ kind: "silent", why: "down" }) as const };
  expect((await checkLink(link, silent)).check.state).toBe("unread");
});

test("link · it is kept until the first of its entries runs out", async () => {
  const server = {
    getLedgerEntries: async (...keys: unknown[]) => ({
      latestLedger: 1000,
      entries: keys.map((_, n) => ({ liveUntilLedgerSeq: 100_000 - n * 17_280 })),
    }),
  } as unknown as Pick<rpc.Server, "getLedgerEntries">;
  const words = await keptUntil(server, ["11".repeat(32)], Date.UTC(2026, 11, 29));
  expect(words).toContain("until ledger 65440, about 2027-01-01");
});
