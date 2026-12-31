import { beforeEach, expect, test } from "bun:test";
import type { Act, Answer, Landed, Signer, Waybill, WaybillTerms } from "@steed/sdk/waybill-types";
import { askedWords, waitWords } from "../../components/ship/apart";
import { pageSignedIn } from "./acting";
import { type Asking, asking } from "./asking";
import { SHIPMENT } from "./sample";
import { noting } from "./sent";
import { untilSignOut } from "./wallet";

const [one] = SHIPMENT.trips;
if (!one) throw Error("The sample has no trip");
const id = "ab".repeat(32);
const trips = [{ ...one, waybillId: id }];
// The company with a passkey, an ordinary wallet and another passkey company are all on this waybill.
const terms = {
  ...{ sponsor: "C", carrier: one.carrier?.address, giver: "GW", receiver: "CO" },
  ...{ pickup_fee: 100_000_000n, delivery_fee: 500_000_000n, bonus: 200_000_000n },
} as WaybillTerms;
const ok = { kind: "ok", value: { hash: "", ledger: 1, at: 1 } } satisfies Answer<Landed>;
const no = () => Promise.reject(Error("closed"));

/** Every state a page would show, in its order. */
let seen: (Asking | null)[] = [];
asking.watch(() => void seen.push(asking.now()));
beforeEach(() => {
  asking.over();
  seen = [];
});
const words = () => seen.map((at) => askedWords(at, trips));

const passkey = (over: Partial<Signer> = {}): Signer =>
  untilSignOut({
    address: "C",
    message: async () => "p1.",
    authorize: no,
    transaction: async (envelope) => envelope,
    entry: async (entry) => entry,
    feePayer: async () => "G",
    ...over,
  });
/** The order in which the real chain asks: who pays, the company's own permission, then the payer. */
const chain = noting(
  {
    read: async (ids: readonly string[]) => ({
      kind: "ok" as const,
      value: ids.map((each) => ({ id: each, terms }) as Waybill),
    }),
    async send(_act: Act, { payer, signers }: { payer: Signer; signers: Signer[] }) {
      await payer.feePayer?.();
      // Each company once. An ordinary address that pays gives its permission with the transaction.
      for (const signer of new Map([...signers, payer].map((each) => [each.address, each])).values())
        if (signer.entry) await signer.entry("", 1);
        else if (signer.address !== payer.address) await signer.authorize("");
      await payer.transaction("");
      return ok;
    },
    async half(_act: Act, signer: Signer) {
      await signer.entry?.("", 1);
      return { kind: "ok", value: { entry: "", until: 1 } } as const;
    },
  },
  () => id,
);

test("a passkey's company is told about the fee, then asked with the carrier and the money, then the ledger is waited for", async () => {
  expect(askedWords(asking.now(), trips)).toBe("Reading the ledger. Nobody is asked yet.");
  const me = passkey();
  await chain.send({ kind: "open", terms }, { payer: me, signers: [me] });
  expect([...new Set(words())]).toEqual([
    "Getting the network fee ready. You will be asked after it.",
    "Your device asks now: lock 80 XLM for Brine Line Marine.",
    "Checking what you signed.",
    "Waiting for the next Stellar ledger. About 5 seconds.",
  ]);
  expect(asking.now()?.step).toBe("sent");
});

test("a wallet is asked for each thing that it signs, and only then the ledger is waited for", async () => {
  const wallet = untilSignOut({
    address: "GW",
    message: async () => "",
    authorize: async () => "",
    transaction: async (envelope) => envelope,
  });
  const asks = "Your wallet asks now: sign for the box. Brine Line Marine gets 50 XLM.";
  const sent = "Waiting for the next Stellar ledger. About 5 seconds.";
  await chain.send({ kind: "deliver", id }, { payer: wallet, signers: [wallet] });
  expect(words()).toEqual([asks, sent]);
  seen = [];
  const other = { ...passkey(), address: "CO" };
  await chain.send({ kind: "deliver", id }, { payer: other, signers: [other, wallet] });
  expect(words().filter((line) => line === asks)).toHaveLength(1);
});

test("a half is asked for and never waits for the ledger", async () => {
  await chain.half({ kind: "pickup", id }, passkey());
  expect(words()).toEqual([
    "Your device asks now: sign the pickup. Brine Line Marine gets 10 XLM.",
    "Checking what you signed.",
  ]);
});

test("a report is a signature about no call, also after one", async () => {
  const me = passkey();
  await chain.send({ kind: "deliver", id }, { payer: me, signers: [me] });
  seen = [];
  await me.message("report");
  expect(words()).toEqual(["Your device asks now: sign your report.", "Checking what you signed."]);
});

test("a prompt that was closed, and a sign-out, leave nobody asked", async () => {
  const closed = passkey({ entry: no });
  await expect(closed.entry?.("", 1)).rejects.toThrow("closed");
  expect(asking.now()).toBeNull();
  const old = passkey();
  pageSignedIn();
  await expect(old.entry?.("", 1)).rejects.toMatchObject({ code: "NO_SESSION" });
  expect(asking.now()).toBeNull();
});

test("the other calls name their money, and an unknown trip names none", () => {
  const said = (act: Act, over: object = {}) =>
    askedWords({ step: "device", act }, [{ ...trips[0], ...over } as (typeof trips)[number]]);
  expect(said({ kind: "refund", id }, { status: "open" })).toBe(
    "Your device asks now: send 80 XLM back to the shipper.",
  );
  expect(said({ kind: "prove", id } as Act)).toBe("Your device asks now: file the proof.");
  expect(said({ kind: "pickup", id: "cd" })).toBe("Your device asks now: sign this step.");
  expect(said({ kind: "open", terms: { ...terms, carrier: "GX" } })).toBe(
    "Your device asks now: lock 80 XLM for the carrier.",
  );
});

test("the page never says that it waits for the ledger while the person's own company is being asked", () => {
  const ledger = "Waiting for the next Stellar ledger. About 5 seconds.";
  const tab = "This ledger is slow. You can close the tab. The shipment is saved.";
  const at = (step: Asking["step"]): Asking => ({ step, act: null });
  const say = (over: Partial<Parameters<typeof waitWords>[0]>) =>
    waitWords({ own: true, at: null, slow: false, trips, ...over });
  for (const step of ["fee", "device", "wallet", "signed"] as const)
    expect([step, say({ at: at(step) })].join()).not.toMatch(/ledger|tab/);
  expect(say({ at: at("sent") })).toBe(ledger);
  expect(say({ at: at("sent"), slow: true })).toBe(tab);
  // What the page makes by itself is said until somebody is asked.
  const makes = "This browser makes it.";
  expect(say({ meanwhile: makes })).toBe(makes);
  expect(say({ meanwhile: makes, at: at("device") })).toStartWith("Your device asks now");
  // The demo's companies ask nobody, whatever a signer of the person's own company said before.
  expect(say({ own: false, at: at("device") })).toBe(ledger);
  expect(say({ own: false, meanwhile: makes })).toBe(makes);
});
