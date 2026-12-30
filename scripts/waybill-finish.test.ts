import { expect, test } from "bun:test";
import { type ProofBundle, type ProofRequest, proofInputs } from "@steed/prover";
import { prove, verifyProof } from "@steed/prover/engine";
import { waybillId } from "@steed/sdk/waybill";
import {
  type Act,
  type Answer,
  type Chain,
  type Landed,
  WAYBILL_PIN as PIN,
  type Signer,
  type Waybill,
} from "@steed/sdk/waybill-types";
import { Account, Keypair, Operation, type rpc, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import oldVector from "../circuits/release/mission.vector.json";
import {
  type Evidence,
  evidenceFolder,
  type Found,
  finish,
  type Job,
  type Kind,
  kindOf,
  LIES,
  loadProver,
  lookUp,
  type Options,
  PLAN,
  recheck,
  recheckAll,
} from "./waybill-finish";

// The contract's rules over a small ledger in memory. No request leaves this file.
const assets = await loadProver();
const quick = async (request: ProofRequest): Promise<ProofBundle> => ({
  ...(oldVector as unknown as ProofBundle),
  publicSignals: proofInputs(request).publicSignals,
});
const word = (decimal: string) => BigInt(decimal).toString(16).padStart(64, "0");
const bytes = (text: string) => Buffer.from(text, "hex");
type Reply = "ok" | "lost after landing" | "lost before landing" | "stops after landing";

function world(make = quick) {
  const state = {
    ledger: 1000,
    time: 1_900_000_000,
    oldest: 1_800_000_000,
    replies: {} as Record<string, Reply[]>,
    down: false,
    // Accepts a false claim, as a broken contract or verifier would.
    gullible: false,
    contract: "ok" as "ok" | "failed",
    faucet: 0,
    sent: [] as string[],
    signed: [] as string[],
    // Whether each hash was in the folder when its transaction was sent.
    onDisk: [] as boolean[],
    payers: {} as Record<string, string>,
    proofsMade: 0,
    built: 0,
  };
  const files = new Map<string, string>();
  const published = new Map<Kind, string>();
  const ledger = new Map<string, Found>();
  const accounts = new Set<string>();
  const waybills = new Map<string, Waybill>();
  const signals = new Map<string, ProofBundle["publicSignals"]>();

  /** What the contract answers, and what it does when commit is set. */
  function execute(
    act: Act,
    commit: boolean,
  ): { code?: number; paid?: { id: string; to: string; amount: string } } {
    const id = act.kind === "open" ? waybillId(act.terms) : act.id;
    const w = waybills.get(id);
    const pay = (next: Waybill, to: string, amount: bigint) => {
      if (commit) waybills.set(id, next);
      return { paid: { id, to, amount: String(amount) } };
    };
    if (act.kind === "open") {
      if (w) return { code: 302 };
      const fresh = { id, terms: act.terms, picked_at: 0, delivered_at: 0, closed_at: 0, root: null };
      if (commit) waybills.set(id, { ...fresh, state: "Open" });
      return {};
    }
    if (!w) return { code: 303 };
    const t = w.terms;
    if (act.kind === "pickup") {
      if (w.state !== "Open") return { code: 304 };
      return pay({ ...w, state: "Moving", picked_at: state.time }, t.carrier, t.pickup_fee);
    }
    if (act.kind === "deliver") {
      if (w.state !== "Moving") return { code: 304 };
      if (state.time < w.picked_at + 15) return { code: 306 };
      return pay({ ...w, state: "Delivered", delivered_at: state.time }, t.carrier, t.delivery_fee);
    }
    if (w.state !== "Delivered") return { code: 304 };
    const over = state.time >= w.delivered_at + t.prove_secs;
    if (act.kind === "refund") {
      if (!over) return { code: 306 };
      return pay({ ...w, state: "Refunded", closed_at: state.time }, t.sponsor, t.bonus);
    }
    if (act.kind !== "prove") throw Error("Unknown call");
    if (over) return { code: 305 };
    const about = signals.get(act.binding);
    const holds = about && word(about[2]) === act.root && about[0] === (act.cold ? "1" : "0");
    if (!holds && !state.gullible) return { code: 307 };
    const next = { ...w, closed_at: state.time, root: act.root };
    return act.cold
      ? pay({ ...next, state: "Cold" }, t.carrier, t.bonus)
      : pay({ ...next, state: "Warm" }, t.sponsor, t.bonus);
  }
  const callOf = (act: Act) => ({
    contract: PIN.contract,
    name: act.kind,
    args:
      act.kind === "prove"
        ? [
            bytes(act.id),
            { root: bytes(act.root), signature: bytes(act.signature) },
            act.cold,
            bytes(act.binding),
            {
              a: bytes(act.proof.slice(0, 128)),
              b: bytes(act.proof.slice(128, 384)),
              c: bytes(act.proof.slice(384)),
            },
          ]
        : act.kind === "open"
          ? [{ ...act.terms, nonce: bytes(act.terms.nonce), logger: bytes(act.terms.logger) }]
          : [bytes(act.id)],
  });
  async function land(
    name: string,
    payer: Signer,
    run: () => { code?: number; paid?: { id: string; to: string; amount: string } },
    call?: ReturnType<typeof callOf>,
  ): Promise<Answer<Landed>> {
    if (!accounts.has(payer.address)) return { kind: "failed", why: "funds" };
    const tx = new TransactionBuilder(new Account(payer.address, String(state.built++)), {
      fee: "100",
      networkPassphrase: PIN.passphrase,
      timebounds: { minTime: 0, maxTime: state.time + 300 },
    })
      .addOperation(Operation.bumpSequence({ bumpTo: "0" }))
      .build();
    let envelope: string;
    try {
      envelope = await payer.transaction(tx.toXDR());
    } catch {
      return { kind: "failed", why: "wallet" };
    }
    const hash = Buffer.from(TransactionBuilder.fromXDR(envelope, PIN.passphrase).hash()).toString(
      "hex",
    );
    state.signed.push(hash);
    state.payers[hash] = payer.address;
    const reply = state.replies[name]?.shift() ?? "ok";
    state.sent.push(hash);
    state.onDisk.push([...files.values()].some((text) => text.includes(`"hash":"${hash}"`)));
    if (reply === "lost before landing") return { kind: "silent", why: "timeout", hash };
    state.ledger++;
    state.time += 5;
    const { code, paid } = run();
    const at = { ledger: state.ledger, at: state.time };
    const status = code ? "FAILED" : "SUCCESS";
    ledger.set(hash, { status, ...at, fee: "100", payer: payer.address, call, code, paid });
    if (reply === "stops after landing") {
      state.down = true;
      return { kind: "silent", why: "down", hash };
    }
    if (reply === "lost after landing") return { kind: "silent", why: "timeout", hash };
    if (!code) return { kind: "ok", value: { hash, ...at } };
    return { kind: "refused", code: code as 307 };
  }
  const chain: Chain = {
    time: async () => ({ kind: "ok", value: { ledger: state.ledger, at: state.time } }),
    read: async (ids) =>
      state.contract === "failed"
        ? { kind: "failed", why: "other" }
        : { kind: "ok", value: ids.map((id) => waybills.get(id) ?? null) },
    async ask(act) {
      const { code } = execute(act, false);
      return code ? { kind: "refused", code: code as 307 } : { kind: "ok", value: { limits: "" } };
    },
    async send(act, { payer, signers }) {
      const { code } = execute(act, false);
      if (code) return { kind: "refused", code: code as 307 };
      const w = act.kind === "open" ? undefined : waybills.get(act.id);
      const needed = { pickup: [w?.terms.giver, w?.terms.carrier], deliver: [w?.terms.receiver] };
      const asked = act.kind === "pickup" || act.kind === "deliver" ? needed[act.kind] : [];
      if (asked.some((who) => !signers.some((s) => s.address === who)))
        return { kind: "failed", why: "signature" };
      return land(act.kind, payer, () => execute(act, true), callOf(act));
    },
    async recordRefusal(act, { payer }) {
      const answer = await land("lie", payer, () => execute(act, true), callOf(act));
      if (answer.kind === "ok") return { kind: "failed", why: "other" };
      const sent = state.sent.at(-1)!;
      return answer.kind === "refused" && answer.code === 307
        ? { kind: "ok", value: { hash: sent, ledger: state.ledger, at: state.time } }
        : answer;
    },
    half: async () => ({ kind: "failed", why: "other" }),
    opened: async () => ({ kind: "failed", why: "other" }),
    createAccounts: async (payer, addresses) =>
      land("accounts", payer, () => {
        for (const address of addresses) accounts.add(address);
        return {};
      }),
  };
  const lookup = async (hash: string): Promise<Found> => {
    if (state.down) throw Error("down");
    return ledger.get(hash) ?? { status: "NOT_FOUND", latest: state.time, oldest: state.oldest };
  };
  const run = (kinds: readonly Kind[] = ["opened"], change: Partial<Options> = {}) =>
    finish({
      chain,
      lookup,
      exists: async (address) => accounts.has(address),
      friendbot: async (address) => {
        state.faucet++;
        accounts.add(address);
        throw Error("no answer");
      },
      prove: async (request) => {
        state.proofsMade++;
        const bundle = await make(request);
        signals.set(word(bundle.publicSignals[3]), bundle.publicSignals);
        return bundle;
      },
      store: { load: (name) => files.get(name), save: (name, text) => void files.set(name, text) },
      publish: (kind, text) => void published.set(kind, text),
      kinds,
      sleep: async () => {
        state.time += 5;
        state.ledger++;
      },
      ...change,
    });
  const job = (kind: Kind = "opened") => JSON.parse(files.get(`${kind}.json`) ?? "{}") as Job;
  const saved = (kind: Kind) => JSON.parse(published.get(kind)!) as Evidence;
  const checks = { chain, lookup, vk: assets.vk };
  const again = (e: Evidence, kind: Kind = e.kind) => recheck(kind, e, checks);
  const together = (change: Partial<Record<Kind, Evidence>> = {}) =>
    recheckAll(
      { ...(Object.fromEntries(ALL.map((k) => [k, saved(k)])) as Record<Kind, Evidence>), ...change },
      checks,
    );
  return { state, files, published, ledger, waybills, chain, lookup, run, job, saved, again, together };
}
const steps = (job: Job) => job.sent.map((s) => `${s.step} ${s.state}`);
const ALL = Object.keys(PLAN) as Kind[];
const OPENED = [
  "open landed",
  "pickup landed",
  "deliver landed",
  "lie: changed answer refused",
  "lie: swapped readings refused",
  "prove landed",
];

test("finish · four waybills end as planned, each after two refused lies", async () => {
  const w = world((request) => prove(request, assets));
  const out = await w.run(ALL);
  expect(out.map((e) => [e.kind, e.state, e.paid.carrier, e.paid.backToSponsor])).toEqual([
    ["sealed-and-cold", "Cold", "800000000", "0"],
    ["opened", "Warm", "600000000", "200000000"],
    ["out-of-range", "Warm", "600000000", "200000000"],
    ["unproven", "Refunded", "600000000", "200000000"],
  ]);
  for (const kind of ALL) {
    const e = w.saved(kind);
    expect(await w.again(e)).toEqual([]);
    const closing = kind === "unproven" ? "refund landed" : "prove landed";
    expect(steps(w.job(kind))).toEqual([...OPENED.slice(0, 5), closing]);
    expect(await verifyProof(e.proofs.invented, assets.vk)).toBeTrue();
  }
  // The opened box stayed cold, and the warm one stayed closed.
  expect(await w.together()).toEqual([]);
  const inRange = (e: Evidence) => e.record.readings.every((r) => r.centi >= 200 && r.centi <= 800);
  const closed = (e: Evidence) => e.record.readings.every((r) => !r.opened);
  expect(ALL.map((k) => [inRange(w.saved(k)), closed(w.saved(k))])).toEqual([
    [true, true],
    [true, false],
    [false, true],
    [true, true],
  ]);
  expect(w.saved("opened").record.readings.map((r) => r.opened)).toContain(false);
  // Eight lies, eight keys, and none of them is a company's.
  const liars = ALL.flatMap((k) =>
    w
      .job(k)
      .sent.filter((s) => s.step.startsWith("lie"))
      .map((s) => s.payer),
  );
  expect(new Set(liars).size).toBe(8);
  // The same command again sends nothing and proves nothing.
  const [sent, made] = [w.state.sent.length, w.state.proofsMade];
  await w.run(ALL);
  expect([w.state.sent.length, w.state.proofsMade, w.state.faucet]).toEqual([sent, made, 1]);
}, 120_000);

test("guard · a contract that is not the pinned one, before a key or the faucet is asked", async () => {
  const w = world();
  w.state.contract = "failed";
  await expect(w.run()).rejects.toThrow("could not be read as the pinned one");
  expect([w.state.sent.length, w.state.faucet, w.files.size]).toEqual([0, 0, 0]);
});

test("guard · a log without its keys, or from another run", async () => {
  const w = world();
  await w.run();
  const keys = w.files.get("keys.json")!;
  const sent = w.state.sent.length;
  w.files.delete("keys.json");
  await expect(w.run()).rejects.toThrow("a log but no keys");
  w.files.set("keys.json", JSON.stringify({ ...JSON.parse(keys), sponsor: "11".repeat(32) }));
  await expect(w.run()).rejects.toThrow("belongs to another run");
  expect(w.state.sent).toHaveLength(sent);
});

test("guard · a lie the contract accepts stops the run, now and the next time", async () => {
  const w = world();
  w.state.gullible = true;
  await expect(w.run()).rejects.toThrow("ended as landed");
  await expect(w.run()).rejects.toThrow("ended as landed");
  expect(steps(w.job()).at(-1)).toBe("lie: changed answer landed");
  expect(w.published.size).toBe(0);
});

test("guard · no proof and no refund before both lies are refused", async () => {
  for (const kind of ["opened", "unproven"] as const) {
    const w = world();
    const never = { ...w.chain, recordRefusal: async () => ({ kind: "failed", why: "other" }) as const };
    await expect(w.run([kind], { chain: never })).rejects.toThrow("Nothing was sent");
    expect(steps(w.job(kind))).toEqual(OPENED.slice(0, 3));
  }
});

test("guard · a closed proof window is said, and no late lie is sent", async () => {
  const w = world();
  const never = { ...w.chain, recordRefusal: async () => ({ kind: "failed", why: "other" }) as const };
  await expect(w.run(["opened"], { chain: never })).rejects.toThrow("Nothing was sent");
  w.state.time += 3600;
  await expect(w.run()).rejects.toThrow("proof window");
  expect(steps(w.job())).toEqual(OPENED.slice(0, 3));
});

test("guard · an SDK that contradicts the ledger is reported", async () => {
  const w = world();
  const wrong: Chain = {
    ...w.chain,
    send: async (act, by) => {
      const answer = await w.chain.send(act, by);
      return act.kind === "pickup" ? { kind: "refused", code: 304 } : answer;
    },
  };
  await expect(w.run(["opened"], { chain: wrong })).rejects.toThrow('The SDK said "refused 304"');
});

test("guard · the evidence is outside Git and apart from the keys", () => {
  for (const [evidence, keys] of [
    ["/a/run", "/a/run"],
    ["/a/run/evidence", "/a/run"],
    ["/a", "/a/run"],
  ] as const)
    expect(() => evidenceFolder(evidence, keys)).toThrow("two separate folders");
  expect(() => evidenceFolder(import.meta.dir, "/a/run")).toThrow("outside Git");
  expect(evidenceFolder("/a/run-evidence", "/a/run")).toBe("/a/run-evidence");
});

test("stopping · every hash is in the folder before its transaction is sent", async () => {
  const w = world();
  await w.run(ALL);
  expect(w.state.sent).toHaveLength(25);
  expect(w.state.onDisk.every(Boolean)).toBeTrue();
});

test("stopping · a hash that cannot be saved is never sent", async () => {
  const w = world();
  const store: Options["store"] = {
    load: (name) => w.files.get(name),
    save(name, text) {
      if (name === "opened.json" && text.includes('"step":"pickup"')) throw Error("disk full");
      w.files.set(name, text);
    },
  };
  await expect(w.run(["opened"], { store })).rejects.toThrow("pickup: failed wallet. Nothing was sent.");
  expect(w.state.sent).toHaveLength(2);
  await w.run();
  expect(steps(w.job())).toEqual(OPENED);
});

test("stopping · killed after any step, the next run looks up first and sends nothing twice", async () => {
  for (const step of ["accounts", "open", "pickup", "deliver", "lie", "prove"]) {
    const w = world();
    w.state.replies[step] = ["stops after landing"];
    await expect(w.run()).rejects.toThrow("No certain answer yet");
    const sent = w.state.sent.length;
    const last = w.state.sent.at(-1)!;
    w.state.down = false;
    const looked: string[] = [];
    await w.run(["opened"], {
      lookup: (hash) => {
        looked.push(hash);
        return w.lookup(hash);
      },
    });
    expect(looked[0]).toBe(last);
    expect(w.state.sent.length).toBe(7);
    expect(sent).toBeLessThanOrEqual(7);
    expect(steps(w.job())).toEqual(OPENED);
  }
});

test("stopping · the saved proofs are the ones sent, also after a stop between the lies", async () => {
  const w = world();
  w.state.replies.lie = ["stops after landing"];
  await expect(w.run()).rejects.toThrow("No certain answer yet");
  const { bundles } = w.job();
  w.state.down = false;
  await w.run();
  expect(w.state.proofsMade).toBe(2);
  expect(w.saved("opened").proofs).toEqual(bundles!);
});

test("stopping · a silent answer is settled on the ledger", async () => {
  const w = world();
  for (const step of ["accounts", "open", "pickup", "deliver", "lie", "prove"])
    w.state.replies[step] = ["lost after landing"];
  await w.run();
  expect(w.state.sent).toHaveLength(7);
  expect(w.job().sent[0]?.sdk).toBe("silent timeout");
});

test("stopping · what never landed is sent again only once it no longer can land", async () => {
  const w = world();
  w.state.replies.open = ["lost before landing"];
  await expect(w.run()).rejects.toThrow("never landed");
  const [first] = w.job().sent;
  expect(first?.state).toBe("expired");
  expect(w.state.time).toBeGreaterThan(first!.deadline);
  await w.run();
  expect(steps(w.job())).toEqual(["open expired", ...OPENED]);
  expect(w.waybills.size).toBe(1);
});

test("stopping · a node that forgot those ledgers proves nothing", async () => {
  const w = world();
  w.state.replies.open = ["lost before landing"];
  w.state.oldest = 2_000_000_000;
  await expect(w.run()).rejects.toThrow("No certain answer yet");
  expect(w.job().sent.map((s) => s.state)).toEqual(["sent"]);
});

test("secrets · no key is in a log or in the evidence", async () => {
  const w = world();
  await w.run(ALL);
  const keys = Object.values(JSON.parse(w.files.get("keys.json")!) as Record<string, string>);
  expect(keys).toHaveLength(19);
  const open = [...w.files].filter(([name]) => name !== "keys.json").map(([, text]) => text);
  for (const text of [...open, ...w.published.values()])
    for (const key of keys) {
      expect(text).not.toContain(key);
      expect(text).not.toContain(Keypair.fromRawEd25519Seed(bytes(key)).secret());
    }
});

test("evidence · a changed file does not hold up", async () => {
  const w = world((request) => prove(request, assets));
  await w.run();
  const good = w.saved("opened");
  expect(await w.again(good)).toEqual([]);
  const flip = (text: string) => (text[0] === "1" ? "2" : "1") + text.slice(1);
  const cases: [string, (e: Evidence) => void][] = [
    ["do not give the record's fingerprint", (e) => (e.record.readings[0]!.centi = 700)],
    ["do not give the record's fingerprint", (e) => (e.record.salt = flip(e.record.salt))],
    ["do not give the invented fingerprint", (e) => (e.invented.salt = flip(e.invented.salt))],
    ["the logger did not sign", (e) => (e.record.signature = flip(e.record.signature))],
    ["the real proof does not verify", (e) => (e.proofs.real.publicSignals[3] = "5")],
    ["the invented proof is about something else", (e) => (e.proofs.invented = e.proofs.real)],
    ["the terms do not give", (e) => (e.terms.bonus = "1")],
    ["the saved amounts differ", (e) => (e.paid.carrier = "800000000")],
    ["not the expected transactions", (e) => e.transactions.splice(3, 1)],
    ["ended Cold, not Warm", (e) => (e.state = "Cold")],
    ["the saved claims are not", (e) => (e.lies[0]!.filing.cold = !e.lies[0]!.filing.cold)],
    ["did not make the saved payment", (e) => (e.transactions[1]!.paid!.amount = "1")],
    ["has 17 items, not 16", (e) => e.record.readings.push(e.record.readings[15]!)],
    ["has 17 items, not 16", (e) => e.invented.readings.push(e.invented.readings[15]!)],
    // Closed again after it was opened. The logger's rules would put this right without a word.
    ["the saved readings are not a logger's", (e) => (e.record.readings[15]!.opened = false)],
    ["has an unknown field at", (e) => Object.assign(e.record.readings[0]!, { at: 1 })],
    ["has an unknown field note", (e) => Object.assign(e, { note: "" })],
    ["has no closedAt", (e) => Reflect.deleteProperty(e, "closedAt")],
    ["has no code", (e) => Reflect.deleteProperty(e.transactions[3]!, "code")],
  ];
  for (const [fault, change] of cases) {
    const e = structuredClone(good);
    change(e);
    expect((await w.again(e)).join("\n")).toContain(fault);
  }
  // And a ledger that says something else about a lie.
  const lie = good.transactions.find((t) => t.step === `lie: ${LIES[0]}`)!;
  w.ledger.set(lie.hash, { ...(w.ledger.get(lie.hash) as object), code: 305 } as Found);
  expect((await w.again(good)).join("\n")).toContain("did not refuse the changed answer with 307");
}, 120_000);

test("evidence · each file and each transaction belongs to its own waybill", async () => {
  const w = world((request) => prove(request, assets));
  await w.run(ALL);
  expect(await w.together()).toEqual([]);
  const said = async (change: Partial<Record<Kind, Evidence>>) => (await w.together(change)).join("\n");
  // A file under another kind's name, also when it says it is that kind.
  const warm = w.saved("out-of-range");
  expect(await said({ opened: warm })).toContain("opened: the file.kind is not as expected");
  expect(await said({ opened: warm })).toContain("two files show the same waybill");
  expect(await said({ opened: { ...warm, kind: "opened" } })).toContain(
    "two files show the same waybill",
  );
  // Another waybill's transaction in the place of each of this one's.
  for (const i of [0, 1, 2, 3, 4, 5]) {
    const e = w.saved("opened");
    e.transactions[i] = warm.transactions[i]!;
    expect((await w.again(e)).join("\n")).toContain("is about another waybill");
  }
  // The right call, but its payment event names another waybill.
  const e = w.saved("opened");
  const pickup = e.transactions[1]!.hash;
  const found = w.ledger.get(pickup) as Extract<Found, { status: "SUCCESS" | "FAILED" }>;
  w.ledger.set(pickup, { ...found, paid: { ...found.paid!, id: warm.waybill } });
  const faults = (await w.again(e)).join("\n");
  expect(faults).toContain("did not make the saved payment for this waybill");
  expect(faults).toContain("the money did not go where the state says");
}, 120_000);

test("evidence · a sample's name follows from its readings and the ledger, not from its label", async () => {
  const w = world((request) => prove(request, assets));
  await w.run(ALL);
  expect(await w.together()).toEqual([]);
  // The two that end as Warm, swapped, with only the word changed inside each.
  const swapped = await w.together({
    opened: { ...w.saved("out-of-range"), kind: "opened" },
    "out-of-range": { ...w.saved("opened"), kind: "out-of-range" },
  });
  expect(swapped).toEqual([
    "opened: the readings and the ledger show out-of-range",
    "out-of-range: the readings and the ledger show opened",
  ]);
  // Each kind's name on each other kind's file.
  for (const kind of ALL)
    for (const other of ALL.filter((k) => k !== kind))
      expect((await w.again({ ...w.saved(other), kind })).join("\n")).toContain(
        `${kind}: the readings and the ledger show ${other}`,
      );
}, 120_000);

const box = (change: (i: number) => Partial<{ centi: number; opened: boolean }> = () => ({})) =>
  Array.from({ length: 16 }, (_, i) => ({ centi: 500, opened: false, ...change(i) }));

test("kind · sealed-and-cold: closed, all in range, Cold", () => {
  expect(kindOf(box(), "Cold")).toBe("sealed-and-cold");
  expect(
    kindOf(
      box((i) => ({ centi: i % 2 ? 200 : 800 })),
      "Cold",
    ),
  ).toBe("sealed-and-cold");
  expect(kindOf(box(), "Warm")).toBeUndefined();
  expect(kindOf(box(), "Delivered")).toBeUndefined();
});

test("kind · opened: all in range, and once opened never closed again", () => {
  expect(
    kindOf(
      box((i) => ({ opened: i >= 8 })),
      "Warm",
    ),
  ).toBe("opened");
  expect(
    kindOf(
      box((i) => ({ opened: i === 15 })),
      "Warm",
    ),
  ).toBe("opened");
  expect(
    kindOf(
      box((i) => ({ opened: i >= 8 && i < 15 })),
      "Warm",
    ),
  ).toBeUndefined();
  expect(
    kindOf(
      box((i) => ({ opened: i >= 8, centi: i === 3 ? 801 : 500 })),
      "Warm",
    ),
  ).toBeUndefined();
  expect(
    kindOf(
      box((i) => ({ opened: i >= 8 })),
      "Cold",
    ),
  ).toBeUndefined();
});

test("kind · out-of-range: closed throughout, at least one temperature outside 2 to 8 °C", () => {
  for (const centi of [199, 801])
    expect(
      kindOf(
        box((i) => (i === 3 ? { centi } : {})),
        "Warm",
      ),
    ).toBe("out-of-range");
  expect(
    kindOf(
      box(() => ({ centi: 940 })),
      "Cold",
    ),
  ).toBeUndefined();
});

test("kind · unproven: Refunded on the ledger", () => {
  expect(kindOf(box(), "Refunded")).toBe("unproven");
});

test("lookup · reads a refusal's code from the ledger's own record", async () => {
  // The last word of the host about a claim that Testnet refused, from the rehearsal.
  const real =
    "AAAAAAAAAAAAAAAAAAAAAgAAAAAAAAACAAAADwAAAA5ob3N0X2ZuX2ZhaWxlZAAAAAAAAgAAAAAAAAEzAAAAAQ==";
  const payer = Keypair.random();
  const tx = new TransactionBuilder(new Account(payer.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: PIN.passphrase,
    timebounds: { minTime: 0, maxTime: 1_900_000_000 },
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: PIN.contract,
        function: "refund",
        args: [xdr.ScVal.scvBytes(Buffer.alloc(32, 7))],
      }),
    )
    .build();
  tx.sign(payer);
  const reply = (extra: object) =>
    ({
      getTransaction: async () => ({
        status: "FAILED",
        ledger: 7,
        createdAt: "1800000000",
        envelopeXdr: xdr.TransactionEnvelope.fromXdr(tx.toXDR(), "base64"),
        resultXdr: { feeCharged: 18118n },
        ...extra,
      }),
    }) as unknown as Pick<rpc.Server, "getTransaction">;
  const event = xdr.DiagnosticEvent.fromXdr(real, "base64");
  expect(await lookUp(reply({ diagnosticEventsXdr: [event] }), "x")).toMatchObject({
    status: "FAILED",
    code: 307,
    fee: "18118",
    payer: payer.publicKey(),
    call: { contract: PIN.contract, name: "refund" },
  });
  // Without the host's word there is no code, and so no proof of a refusal.
  expect((await lookUp(reply({}), "x")) as { code?: number }).toHaveProperty("code", undefined);
  const gone = { status: "NOT_FOUND", latestLedgerCloseTime: "9", oldestLedgerCloseTime: "3" };
  expect(await lookUp(reply(gone), "x")).toEqual({ status: "NOT_FOUND", latest: 9, oldest: 3 });
});
