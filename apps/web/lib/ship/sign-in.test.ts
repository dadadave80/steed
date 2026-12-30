import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { type AccountOptions, createSteedAccounts, type Session } from "@steed/accounts";
import { ownsNow, passkeysOf } from "@steed/accounts/owned";
import { deploymentFor, passkeyMark } from "@steed/accounts/owner";
import { AccountError, type AccountErrorCode, type PasskeyOwner } from "@steed/accounts/protocol";
import { rpc, StrKey } from "@stellar/stellar-sdk";
import { passkeyRecovery } from "../access";
import { keepActing, keepKnown, keepRead, keepWallet } from "./acting";
import { fakeSigner } from "./fake";
import { invitation } from "./invitation";
import { makeSignIn, type SignInGround, seatNine } from "./sign-in";
import {
  type SignedIn,
  type SignInCode,
  SignInFault,
  type SignInNext,
  type SignInStep,
} from "./sign-in-types";
import {
  askedForBackup,
  backupFirst,
  change,
  knownPasskeys,
  knowPasskeys,
  passkeyFor,
  stored,
} from "./store";
import { ShipFault } from "./types";
import { walletSeat } from "./wallet";

// The sign-in service, its simulated Stellar and the software authenticator live with that service's tests. They are
// loaded when the test runs, because the hosted build checks this file's types without that folder.
type Device = SignInGround["passkeys"] & {
  chosen: string;
  cancel: boolean;
  cancelAfterRegistration: boolean;
  flags: number;
  keys: Map<string, { x: Uint8Array; y: Uint8Array; counter: number }>;
};
type Profile = { fetch: NonNullable<AccountOptions["fetch"]>; session(): Session | undefined };
type Simulated = {
  rules: Map<number, unknown>;
  txs: Map<string, unknown>;
  state: { delayed: boolean };
  sponsor: unknown;
  stop(): void;
};
const folder = `${import.meta.dir}/../../../../packages/auth-service/test`;
const { SyntheticAuthenticator } = (await import(`${folder}/authenticator`)) as {
  SyntheticAuthenticator: new () => Device;
};
const { authHarness } = (await import(`${folder}/harness`)) as {
  authHarness(options: object): { profile(): Profile };
};
const { simulatedRpc } = (await import(`${folder}/simulated-rpc`)) as { simulatedRpc(): Simulated };

const ORIGIN = "http://localhost:4310";
const kept = new Map<string, string>();
const tab = new Map<string, string>();
let full = false;
const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const shelf = (map: Map<string, string>) => ({
  getItem: (key: string) => map.get(key) ?? null,
  setItem(key: string, value: string) {
    if (full) throw Error("QuotaExceededError");
    map.set(key, value);
  },
  removeItem: (key: string) => void map.delete(key),
});
let stellar: Simulated;
beforeAll(() => {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: shelf(kept) });
});
beforeEach(() => {
  kept.clear();
  tab.clear();
  full = false;
  stellar?.stop();
  stellar = simulatedRpc();
});
afterAll(() => {
  stellar.stop();
  if (before) Object.defineProperty(globalThis, "localStorage", before);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

type Early = (path: string, body: string) => Response | Error | undefined | Promise<undefined>;
/** One browser on the real sign-in service, with Stellar in memory. early may answer in Steed's place. */
function person(
  over: Partial<SignInGround> = {},
  options: object = {},
  from?: ReturnType<typeof authHarness>,
) {
  const service = from ?? authHarness({ sponsor: stellar.sponsor, ...options });
  const profile = service.profile();
  const device = new SyntheticAuthenticator();
  const names = new Map<string, string>();
  const steps: SignInStep[] = [];
  const paths: string[] = [];
  const faucet: string[] = [];
  const money = new Map<string, bigint>();
  const wallet = fakeSigner("0a".repeat(32));
  const world = {
    early: (() => undefined) as Early,
    /** What the browser reads in place of Steed's own answer. */
    late: (_path: string, answer: unknown): unknown => answer,
  };
  const ask: Profile["fetch"] = async (url, init) => {
    const path = url.slice(`${ORIGIN}/api/v1/`.length);
    paths.push(path);
    expect(new Headers(init.headers).get("Steed-Seat")).toBe("9");
    const instead = await world.early(path, String(init.body ?? ""));
    if (instead instanceof Error) throw instead;
    if (instead) return instead;
    if (path === "session") return Response.json(profile.session() ?? null);
    const response = await profile.fetch(url, init);
    if (!response.ok) return response;
    return Response.json(world.late(path, await response.json()));
  };
  const seated = (init: RequestInit = {}) => ({
    ...init,
    headers: { "Steed-Seat": "9", "X-CSRF-Token": profile.session()?.csrfToken ?? "" },
  });
  const ground: SignInGround = {
    origin: () => ORIGIN,
    fetch: ask,
    passkeys: device,
    recovery: passkeyRecovery({ network: "testnet", epoch: "e", core: "c" }, () => shelf(tab)),
    api: ({ signer: { address } }) => ({
      async company() {
        expect(profile.session()?.principalId).toBe(address);
        return { address, name: names.get(address) ?? null };
      },
      async nameCompany(name) {
        names.set(address, name);
        return { address, name };
      },
    }),
    async signIn() {},
    async signOut(n) {
      expect(n).toBe(9);
      const response = await ask(`${ORIGIN}/api/v1/guest-sessions/logout`, seated({ method: "POST" }));
      if (!response.ok && response.status !== 401) throw new ShipFault(response.status, "NO", "");
    },
    connect: async () => wallet.address,
    walletSeat: (address, name) => ({ ...walletSeat(address, name), signer: wallet }),
    onTestnet: async () => true,
    balanceOf: async (address) => money.get(address) ?? null,
    async askFaucet(address) {
      faucet.push(address);
      money.set(address, 10_000n * 10_000_000n);
    },
    owned: { ownsNow, passkeysOf },
    wait: async () => {},
    callPasskey() {},
    ...over,
  };
  const signIn = makeSignIn(ground);
  const tell = (step: SignInStep) => void steps.push(step);
  return {
    signIn,
    device,
    world,
    ground,
    names,
    steps,
    paths,
    faucet,
    money,
    profile,
    service,
    tell,
    wallet,
  };
}
type Person = ReturnType<typeof person>;
/** As in a browser that was never told of any passkey. */
const forgetPasskeys = () =>
  change((store) => {
    store.passkeys = {};
  });
async function caught(run: Promise<unknown>): Promise<SignInFault> {
  const error = await run.then(
    () => null,
    (error: unknown) => error,
  );
  if (!(error instanceof SignInFault)) throw error ?? Error("It did not throw.");
  return error;
}
const refuse = (code: AccountErrorCode, status = 409) => Response.json({ code }, { status });
const prompts = ({ device }: Person) => [...device.keys.values()].reduce((sum, k) => sum + k.counter, 0);

test("an open invitation stays through a sign-in, and goes with a sign-out that worked", async () => {
  const link = `#${"ab".repeat(32)}`;
  invitation.keep(link, null);
  const p = person();
  await p.signIn.createPasskey();
  expect(invitation.link()).toBe(link);
  p.world.early = (path) => (path.endsWith("logout") ? new Response(null, { status: 503 }) : undefined);
  await caught(p.signIn.signOut());
  expect(invitation.link()).toBe(link);
  p.world.early = () => undefined;
  await p.signIn.signOut();
  expect(invitation.link()).toBeNull();
});

test("a new company is made, funded, named and kept, and the same passkey comes back to it", async () => {
  const p = person();
  expect(await p.signIn.ways()).toEqual({ passkey: true, create: true, why: null, unfinished: false });
  const made = await p.signIn.createPasskey(p.tell);
  const { address } = made.seat.signer;
  expect(StrKey.isValidContract(address)).toBe(true);
  expect(p.steps).toEqual(["ask", "make", "prove", "build", "enter", "money"]);
  expect([made.name, made.money, made.shared]).toEqual([null, "there", false]);
  expect([made.seat.n, made.seat.what]).toEqual([9, "Company with a passkey"]);
  expect(p.faucet).toEqual([address]);
  expect([stored().acting, stored().wallet?.address]).toEqual([9, address]);
  // What is kept is the passkey that makes this very address, and it signs without asking Steed anything.
  expect(deploymentFor(passkeyFor(address)!).address).toBe(address);
  await p.signIn.nameCompany("Alder Vale");
  expect(stored().wallet).toMatchObject({ address, name: "Alder Vale", passkey: passkeyFor(address)! });
  expect(await p.signIn.balance()).toBe(100_000_000_000n);

  await p.signIn.signOut();
  expect([stored().acting, stored().wallet, p.profile.session()]).toEqual([null, null, undefined]);
  expect(await p.signIn.balance()).toBeNull();
  p.steps.length = 0;
  const back = await p.signIn.continueWithPasskey(p.tell);
  expect(back).toMatchObject({ name: "Alder Vale", money: "there", shared: false });
  expect(back.seat.signer.address).toBe(address);
  expect(p.steps).toEqual(["ask", "enter"]);
  expect(p.faucet).toHaveLength(1);
  expect(stellar.txs.size).toBe(1);
});

test("a closed prompt says what is left on the device, and asks for the right thing next", async () => {
  const p = person();
  p.device.cancel = true;
  expect(await caught(p.signIn.createPasskey())).toMatchObject({
    code: "CANCELLED",
    head: "The passkey was not made.",
    next: "create",
  });
  p.device.cancel = false;
  p.device.cancelAfterRegistration = true;
  expect(await caught(p.signIn.createPasskey())).toMatchObject({
    code: "CANCELLED",
    head: "The new passkey was not checked.",
    next: "create",
  });
  expect(await caught(p.signIn.continueWithPasskey())).toMatchObject({
    code: "CANCELLED",
    line: "Nobody was signed in. If you have no passkey for Steed here, create one.",
    next: "again",
  });
  expect([stellar.txs.size, stored().wallet]).toEqual([0, null]);
});

test("when only the last approval is refused the company is there, and signing in makes no second one", async () => {
  const p = person();
  p.world.late = (path, answer) => {
    if (path === "auth/relay") p.device.cancel = true;
    return answer;
  };
  expect(await caught(p.signIn.createPasskey())).toMatchObject({
    code: "CREATED",
    head: "Your company is made.",
    next: "enter",
  });
  expect(stored().wallet).toBeNull();
  p.device.cancel = false;
  const { seat } = await p.signIn.continueWithPasskey();
  expect(StrKey.isValidContract(seat.signer.address)).toBe(true);
  expect(stellar.txs.size).toBe(1);
});

test("when Steed is busy nothing was sent, and the next press uses the same new passkey", async () => {
  let busy = true;
  const service = authHarness({
    sponsor: (request: object) => {
      if (busy) throw new AccountError("BUSY");
      return (stellar.sponsor as (request: object) => Promise<object>)(request);
    },
  });
  const p = person({}, {}, service);
  const fault = await caught(p.signIn.createPasskey());
  expect(fault).toMatchObject({ code: "BUSY", head: "Steed is busy.", next: "again" });
  expect(fault.line).toStartWith("Nothing was sent.");
  // There is nothing to check on, because nothing was sent.
  expect((await p.signIn.ways()).unfinished).toBe(false);
  busy = false;
  const asked = prompts(p);
  const { seat } = await p.signIn.createPasskey(p.tell);
  expect([p.device.keys.size, stellar.txs.size]).toEqual([1, 1]);
  // One prompt for the same passkey, and one to sign in.
  expect(prompts(p) - asked).toBe(2);
  expect(p.steps).toEqual(["ask", "prove", "build", "enter", "money"]);
  expect(passkeyFor(seat.signer.address)?.credentialId).toBe(p.device.chosen);
});

test("a lost answer is checked, and nothing is sent twice", async () => {
  const p = person();
  stellar.state.delayed = true;
  expect(await caught(p.signIn.createPasskey())).toMatchObject({ code: "PENDING", next: "check" });
  expect(await p.signIn.ways()).toMatchObject({ passkey: true, unfinished: true });
  // Another try to create sends nothing and asks the device for nothing.
  const [asked, keys] = [prompts(p), p.device.keys.size];
  expect(await caught(p.signIn.createPasskey())).toMatchObject({ code: "PENDING" });
  expect([prompts(p), p.device.keys.size]).toEqual([asked, keys]);
  expect(await caught(p.signIn.checkCreation())).toMatchObject({ code: "PENDING", next: "check" });
  stellar.state.delayed = false;
  p.device.cancel = true;
  expect(await caught(p.signIn.checkCreation(p.tell))).toMatchObject({ code: "CREATED" });
  p.device.cancel = false;
  expect((await p.signIn.ways()).unfinished).toBe(false);
  await p.signIn.continueWithPasskey();
  expect(stellar.txs.size).toBe(1);
});

test("a check that finds the company signs in to it with one approval", async () => {
  const p = person();
  stellar.state.delayed = true;
  await caught(p.signIn.createPasskey());
  stellar.state.delayed = false;
  p.steps.length = 0;
  const asked = prompts(p);
  const { seat } = await p.signIn.checkCreation(p.tell);
  expect(prompts(p) - asked).toBe(1);
  expect(p.steps).toEqual(["ask", "build", "enter", "money"]);
  expect(stored().wallet?.address).toBe(seat.signer.address);
  // With no note left there is nothing to check, and the passkey is what opens the company.
  await p.signIn.signOut();
  expect(await caught(p.signIn.checkCreation())).toMatchObject({ code: "EXPIRED", next: "enter" });
});

/** A Steed that answers every sign-in with this binding, whatever the device proved. It says nothing false of itself. */
function lies(p: Person, binding: () => Partial<PasskeyOwner>) {
  const { early } = p.world;
  let session: Session | null = null;
  p.world.early = (path, body) => {
    if (path === "auth/verify") {
      const { assertion } = JSON.parse(body) as { assertion: { id: string } };
      const own = { credentialId: assertion.id, ruleId: 0, creationLedger: 1, ...binding() };
      session = {
        workspaceId: "w",
        principalId: own.address as string,
        csrfToken: "c",
        expiresAt: Date.now() / 1000 + 3600,
      };
      const account = { mode: "passkey", address: own.address, ruleId: own.ruleId, owners: [] };
      return Response.json({ account, session, binding: own });
    }
    if (path === "guest-sessions/logout") session = null;
    if (path.startsWith("guest-sessions") && session) return Response.json(session);
    return early(path, body);
  };
  return { ended: () => session === null };
}
const keyOf = ({ device }: Person, id = device.chosen) => {
  const { x, y } = device.keys.get(id)!;
  return Buffer.concat([Buffer.of(4), x, y]).toString("base64url");
};

test("a Steed that names another key, another passkey or another address signs nobody in and moves no money", async () => {
  const [other, victim] = [person(), person()];
  const theirs = (await other.signIn.createPasskey()).seat.signer.address;
  const address = (await victim.signIn.createPasskey()).seat.signer.address;
  await victim.signIn.signOut();
  victim.money.clear();
  victim.faucet.length = 0;
  const { chosen: credentialId } = victim.device;
  // The address is made from the passkey's id alone, so an account with somebody else's key can stand at it. Stellar
  // then says yes to that key, and only the passkey's own answer tells that it is another one.
  expect(deploymentFor({ credentialId, publicKey: keyOf(other) }).address).toBe(address);
  const signIn = makeSignIn({ ...victim.ground, owned: { passkeysOf, ownsNow: async () => "yes" } });
  const wrong: Record<string, Partial<PasskeyOwner>> = {
    key: { address, publicKey: keyOf(other) },
    passkey: { address: theirs, credentialId: other.device.chosen, publicKey: keyOf(victim) },
    address: { address: theirs, publicKey: keyOf(victim) },
  };
  for (const [what, binding] of Object.entries(wrong)) {
    const steed = lies(victim, () => binding);
    expect([what, await caught(signIn.continueWithPasskey())]).toMatchObject([
      what,
      { code: "WRONG_COMPANY", next: null },
    ]);
    expect([steed.ended(), stored().wallet, stored().acting, victim.faucet]).toEqual([
      true,
      null,
      null,
      [],
    ]);
  }
});

test("an account at this passkey's own address that another key opens is refused, by the first rule and by a later one", async () => {
  const [other, victim] = [person(), person()];
  const { address } = (await victim.signIn.createPasskey()).seat.signer;
  await victim.signIn.signOut();
  victim.faucet.length = 0;
  await other.signIn.createPasskey();
  // Now Stellar says that the other person's key signs for the account. Steed names the right key all the same.
  for (const ruleId of [0, 1]) {
    stellar.rules.set(ruleId, stellar.rules.get(0));
    lies(victim, () => ({ address, ruleId, publicKey: keyOf(victim) }));
    expect((await caught(victim.signIn.continueWithPasskey())).code).toBe("WRONG_COMPANY");
    expect([stored().wallet, victim.faucet]).toEqual([null, []]);
  }
});

test("a new company's key is the one that this browser made, whatever Steed and the device say after it", async () => {
  // Stellar says yes: the account that Steed names was made for that other key.
  const p = person({ owned: { passkeysOf, ownsNow: async () => "yes" } });
  const swapped = person();
  await swapped.device.register({ challenge: "AAAA" } as Parameters<Device["register"]>[0]);
  // After the account is made, something else answers under the passkey's id, and Steed names its key.
  p.world.late = (path, answer) => {
    if (path === "auth/relay") {
      const { address } = answer as { address: string };
      p.device.keys.set(p.device.chosen, swapped.device.keys.get(swapped.device.chosen)!);
      lies(p, () => ({ address, publicKey: keyOf(swapped) }));
    }
    return answer;
  };
  expect((await caught(p.signIn.createPasskey())).code).toBe("WRONG_COMPANY");
  expect([stored().wallet, p.faucet]).toEqual([null, []]);
});

test("while Stellar does not say whose the account is nobody is signed in, and the next try can work", async () => {
  const p = person();
  const { address } = (await p.signIn.createPasskey()).seat.signer;
  await p.signIn.signOut();
  p.money.clear();
  p.faucet.length = 0;
  let down = false;
  const node = spyOn(rpc.Server.prototype, "simulateTransaction");
  const answers = node.getMockImplementation()!;
  node.mockImplementation(async (...asked) => {
    if (down) throw Error("down");
    return answers(...asked);
  });
  // Steed still reaches Stellar. This browser does not.
  const cut: Person["world"]["late"] = (path, answer) => {
    if (path === "auth/verify") down = true;
    return answer;
  };
  p.world.late = cut;
  expect(await caught(p.signIn.continueWithPasskey())).toMatchObject({
    code: "UNAVAILABLE",
    line: expect.stringContaining("Nobody was signed in."),
    next: "again",
  });
  expect([stored().wallet, p.profile.session(), p.faucet]).toEqual([null, undefined, []]);
  // A company that has just been made is there all the same. Trying again signs in to it, and makes no second one.
  down = false;
  const fresh = person();
  fresh.world.late = cut;
  expect(await caught(fresh.signIn.createPasskey())).toMatchObject({ code: "CREATED", next: "enter" });
  expect([stored().wallet, fresh.profile.session(), fresh.faucet]).toEqual([null, undefined, []]);
  down = false;
  fresh.world.late = (_path, answer) => answer;
  await fresh.signIn.continueWithPasskey();
  expect(stellar.txs.size).toBe(2);
  expect(stored().wallet?.address).not.toBe(address);
});

test("a node that has not seen the new account yet is asked again, and a returning company is not", async () => {
  const waits: number[] = [];
  let blind = 2;
  const p = person({
    owned: { passkeysOf, ownsNow: async (owner) => (blind-- > 0 ? "no" : ownsNow(owner)) },
    wait: async (ms) => void waits.push(ms),
  });
  await p.signIn.createPasskey();
  expect(waits).toEqual([2000, 2000]);
  blind = 1;
  expect((await caught(p.signIn.continueWithPasskey())).code).toBe("WRONG_COMPANY");
  expect(waits).toHaveLength(2);
  // Steed took that sign-in and it was ended, so the company from before is not shown as signed in.
  expect([stored().wallet, stored().acting]).toEqual([null, null]);
});

test("a company that another passkey opens too says so, and silence says that nobody looked", async () => {
  const p = person();
  await p.signIn.createPasskey();
  const accounts = createSteedAccounts({
    origin: ORIGIN,
    passkeys: p.device,
    fetch: (url, init) => {
      const headers = new Headers(init.headers);
      headers.set("Steed-Seat", "9");
      return p.ground.fetch(url, { ...init, headers });
    },
  });
  await accounts.signIn();
  await accounts.addBackup({ acceptFullOwnership: true });
  // The backup's address does not come from its own bytes, so Stellar says whose it is.
  const asked: string[] = [];
  /** many: how many passkeys Stellar lists, the one that signs in among them. null: it does not answer. */
  const owned = (answer: "yes" | "no" | "silent", many: number | null) =>
    makeSignIn({
      ...p.ground,
      owned: {
        ownsNow: async (owner) => {
          asked.push(owner.credentialId);
          return answer === "yes" ? ownsNow(owner) : answer;
        },
        passkeysOf: async (address) => {
          const all = many === null ? null : await passkeysOf(address);
          return many === 1 ? { count: 1, marks: [passkeyMark(passkeyFor(address)!)] } : all;
        },
      },
    });
  const seen = async (answer: "yes" | "no" | "silent", rules: number | null) => {
    const { shared } = await owned(answer, rules).continueWithPasskey();
    // It is kept beside the company, so a reload or another tab says it too.
    expect(stored().wallet?.unread).toEqual({ shared });
    return shared;
  };
  // It was made outside this dialog, so the passkey from before is the one that is news here.
  forgetPasskeys();
  expect(await seen("yes", null)).toBeNull();
  expect(await seen("yes", 2)).toBe(true);
  // A name, or what a page says of the company, marks nothing as read. Only Continue does.
  await p.signIn.nameCompany("Alder Vale");
  keepWallet({ address: stored().wallet!.address, name: "Alder Vale" });
  expect(stored().wallet?.unread).toEqual({ shared: true });
  keepRead();
  expect(stored().wallet).not.toHaveProperty("unread");
  // Stellar can be asked again at any time, and by then somebody may have added a passkey.
  const now = async (many: number | null) => (await owned("yes", many).others())?.shared;
  expect(await Promise.all([2, 1, null].map(now))).toEqual([true, false, null]);
  expect(stored().wallet).not.toHaveProperty("unread");
  expect(asked).toEqual([p.device.chosen, p.device.chosen]);
  expect(passkeyFor(stored().wallet!.address)?.ruleId).toBe(1);
  expect(await caught(owned("no", 2).continueWithPasskey())).toMatchObject({ code: "WRONG_COMPANY" });
  expect(await caught(owned("silent", 2).continueWithPasskey())).toMatchObject({
    code: "UNAVAILABLE",
  });
});

/** What a sign-in kept to be read, and what Stellar lists for the person to call theirs. */
const listedTo = async (signIn: ReturnType<typeof makeSignIn>) => {
  const { shared } = await signIn.continueWithPasskey();
  const now = await signIn.others();
  expect(now?.shared).toBe(shared);
  return [shared, now?.passkeys];
};
const marksOf = async (address: string) => (await passkeysOf(address))?.marks ?? [];
const listed = (marks: string[], ...more: string[]) => ({
  count: marks.length + more.length,
  marks: [...marks, ...more],
});
const FIVE: SignInStep[] = ["ask", "enter", "make", "prove", "approve", "build", "open"];
test("a backup is made in five prompts, opens the company, and this browser goes on with the passkey it had", async () => {
  const p = person();
  const { seat } = await p.signIn.createPasskey();
  await p.signIn.nameCompany("Alder Vale");
  const [address, had] = [seat.signer.address, passkeyFor(seat.signer.address)!];
  const asked = prompts(p);
  p.steps.length = 0;
  const backed = await p.signIn.addBackup(p.tell);
  expect(p.steps).toEqual(FIVE);
  // Making a key is a prompt that counts nothing, so four of the five leave a mark.
  expect([p.device.keys.size, prompts(p) - asked]).toEqual([2, 4]);
  expect(backed).toMatchObject({ name: "Alder Vale", shared: false });
  expect(p.device.chosen).not.toBe(had.credentialId);
  expect(stored().wallet).toEqual({ address, name: "Alder Vale", passkey: had });
  const [first, second] = (await marksOf(address)) as [string, string];
  expect(first).toBe(passkeyMark(had));
  expect(second).toStartWith("1:");
  expect(knownPasskeys(address)).toEqual([first, second]);
  // Steed goes on answering this browser, which now holds the session of the new passkey.
  expect(p.profile.session()?.principalId).toBe(address);
  // The first passkey still opens it, and nobody is warned of the one that was made here.
  await p.signIn.signOut();
  p.device.chosen = had.credentialId;
  expect(await p.signIn.continueWithPasskey()).toMatchObject({ name: "Alder Vale", shared: false });
  expect(passkeyFor(address)).toEqual(had);
});

test("the backup alone signs in on another device, which asks once whether the other passkey is theirs", async () => {
  const p = person();
  const { seat } = await p.signIn.createPasskey();
  const { address } = seat.signer;
  await p.signIn.addBackup();
  const added = p.device.chosen;
  // The other device: nothing of the first browser is there but the new passkey.
  kept.clear();
  const other = person({}, {}, p.service);
  other.device.chosen = added;
  other.device.keys.set(added, p.device.keys.get(added)!);
  const there = await other.signIn.continueWithPasskey();
  expect(there.shared).toBe(true);
  const now = await other.signIn.others();
  expect(now).toEqual({ address, shared: true, passkeys: await marksOf(address), news: 1 });
  expect(there.seat.signer.address).toBe(address);
  expect(passkeyFor(address)).toMatchObject({ credentialId: added, ruleId: 1 });
  // What the person is told of is what "Yes, I added it" is about, and nothing that comes later.
  keepKnown(address, now?.passkeys as string[]);
  expect(stored().wallet).not.toHaveProperty("unread");
  expect((await other.signIn.continueWithPasskey()).shared).toBe(false);
  const more = makeSignIn({
    ...other.ground,
    owned: { ownsNow, passkeysOf: async (at) => listed(await marksOf(at), "2:somebody") },
  });
  expect((await more.continueWithPasskey()).shared).toBe(true);
});

test("a stranger's passkey in the place of a removed one warns, though the number is the same", async () => {
  const p = person();
  const { seat } = await p.signIn.createPasskey();
  const { address } = seat.signer;
  await p.signIn.addBackup();
  const [first, backup] = [stellar.rules.get(0), stellar.rules.get(1)];
  expect((await p.signIn.continueWithPasskey()).shared).toBe(false);
  // Another person's company, to have another person's key.
  const stranger = person();
  stellar.rules.clear();
  await stranger.signIn.createPasskey();
  const theirs = stellar.rules.get(0) as {
    map: { key: { sym?: { toString(): string } }; val: unknown }[];
  };
  stellar.rules.clear();
  stellar.rules.set(1, backup);
  stellar.rules.set(2, theirs);
  expect((await p.signIn.continueWithPasskey()).shared).toBe(true);
  expect(await p.signIn.others()).toMatchObject({ shared: true, news: 1 });
  // And with nobody in the way it is quiet again.
  stellar.rules.clear();
  stellar.rules.set(0, first);
  stellar.rules.set(1, backup);
  expect((await p.signIn.continueWithPasskey()).shared).toBe(false);
  expect(knownPasskeys(address).length).toBe(2);
});

test("a stranger's passkey that is there while a backup is added is told of, and only the backup becomes known", async () => {
  const p = person();
  const { seat } = await p.signIn.createPasskey();
  const { address } = seat.signer;
  const signIn = makeSignIn({
    ...p.ground,
    owned: { ownsNow, passkeysOf: async (at) => listed(await marksOf(at), "7:somebody") },
  });
  const backed = await signIn.addBackup();
  expect(backed.shared).toBe(true);
  // It stays to be read, also after a reload.
  expect(stored().wallet?.unread).toEqual({ shared: true });
  expect(knownPasskeys(address)).toEqual(await marksOf(address));
  // Stellar does not say: not known, and never quiet.
  const silent = person({ owned: { ownsNow, passkeysOf: async () => null } });
  await silent.signIn.createPasskey();
  expect(await silent.signIn.addBackup()).toMatchObject({ shared: null });
});

test("a list without the passkey that has just signed in is not believed", async () => {
  const p = person();
  await p.signIn.createPasskey();
  const after = async (list: ReturnType<typeof listed>) => {
    const signIn = makeSignIn({ ...p.ground, owned: { ownsNow, passkeysOf: async () => list } });
    return listedTo(signIn);
  };
  expect(await after(listed([]))).toEqual([null, undefined]);
  // Somebody is in it all the same, so that is a warning, and nothing to call one's own.
  expect(await after(listed([], "7:somebody"))).toEqual([true, undefined]);
});

test("a passkey that is counted and cannot be shown gives the whole warning, and nothing to call one's own", async () => {
  const p = person();
  const { seat } = await p.signIn.createPasskey();
  const { address } = seat.signer;
  const after = async (count: number, marks: string[]) => {
    const signIn = makeSignIn({
      ...p.ground,
      owned: { ownsNow, passkeysOf: async () => ({ count, marks }) },
    });
    return listedTo(signIn);
  };
  const [own] = (await marksOf(address)) as [string];
  expect(await after(1, [own])).toEqual([false, [own]]);
  // Its number is past the ones that are looked through, or its rule was not read.
  expect(await after(2, [own])).toEqual([true, undefined]);
  expect(await after(2, [])).toEqual([true, undefined]);
  // The passkey that has just signed in is there, whether or not its rule was read a second time.
  expect(await after(1, [])).toEqual([false, undefined]);
  // One that the person knows and one that nobody can show.
  knowPasskeys(address, ["1:mine"]);
  expect(await after(3, [own, "1:mine"])).toEqual([true, undefined]);
  expect(await after(2, [own, "1:mine"])).toEqual([false, [own, "1:mine"]]);
});

test("each prompt of a backup that is closed says what is left, and only the last one adds it", async () => {
  const nothing = "Nothing was added.";
  const rows: [SignInStep, SignInCode, string, SignInNext][] = [
    ["enter", "CANCELLED", "The passkey prompt was closed.", "again"],
    ["make", "CANCELLED", "The new passkey was not made.", "again"],
    ["prove", "CANCELLED", "The new passkey was not checked.", "again"],
    ["approve", "CANCELLED", "The new passkey was not approved.", "again"],
    ["open", "ADDED", "Your backup passkey is added.", "enter"],
  ];
  for (const [at, code, head, next] of rows) {
    stellar.stop();
    stellar = simulatedRpc();
    const p = person();
    const { seat } = await p.signIn.createPasskey();
    const { address } = seat.signer;
    const had = passkeyFor(address);
    const fault = await caught(
      p.signIn.addBackup((step) => {
        if (step === at) p.device.cancel = true;
      }),
    );
    expect([at, fault.code, fault.head, fault.next]).toEqual([at, code, head, next]);
    const added = at === "open";
    expect(fault.line.startsWith(nothing)).toBe(!added);
    const there = await marksOf(address);
    expect([there.length, knownPasskeys(address)]).toEqual([added ? 2 : 1, there]);
    p.device.cancel = false;
    if (added) {
      // Steed ends every sign-in of a company that has a new passkey, so this browser says that it is out.
      expect([stored().wallet, stored().acting]).toEqual([null, null]);
      expect(await p.signIn.continueWithPasskey()).toMatchObject({ shared: false });
    } else {
      expect(passkeyFor(address)).toEqual(had!);
      expect(p.profile.session()?.principalId).toBe(address);
      p.device.chosen = had!.credentialId;
      await p.signIn.addBackup();
    }
    expect(stellar.rules.size).toBe(2);
  }
});

test("a backup on the device that holds the passkey already, a lost answer and a refusal add nothing twice", async () => {
  const p = person();
  const { seat } = await p.signIn.createPasskey();
  const { address } = seat.signer;
  const register = p.device.register;
  p.device.register = async () => {
    throw new DOMException("It is here", "InvalidStateError");
  };
  expect(await caught(p.signIn.addBackup())).toMatchObject({
    code: "DUPLICATE",
    head: "This device already has a passkey for this company.",
    line: "Use another phone, another computer or a security key.",
    next: "again",
  });
  p.device.register = register;
  const { credentialId } = passkeyFor(address)!;
  for (const [code, status, next] of [
    ["BUSY", 503, "again"],
    ["DISABLED", 503, null],
    ["INVALID", 400, "again"],
  ] as const) {
    p.device.chosen = credentialId;
    p.world.early = (path) => (path === "auth/relay" ? refuse(code, status) : undefined);
    const fault = await caught(p.signIn.addBackup());
    expect([code, fault.code, fault.next]).toEqual([code, code, next]);
    expect(fault.line).toContain("Nothing was added.");
    expect(stellar.rules.size).toBe(1);
  }
  // The answer is lost after Stellar took it. Nothing says that it failed, and the next sign-in asks about it.
  p.device.chosen = credentialId;
  p.world.early = () => undefined;
  p.world.late = (path, answer) => {
    if (path === "auth/relay") throw new TypeError("network");
    return answer;
  };
  expect(await caught(p.signIn.addBackup())).toMatchObject({ code: "PENDING", next: "enter" });
  expect([stellar.rules.size, knownPasskeys(address).length]).toEqual([2, 1]);
  p.world.late = (_path, answer) => answer;
  p.device.chosen = credentialId;
  expect((await p.signIn.continueWithPasskey()).shared).toBe(true);
});

test("what a person was asked about passkeys stays through a sign-out, and only a whole record counts", async () => {
  const p = person();
  const { seat } = await p.signIn.createPasskey();
  const { address } = seat.signer;
  const own = await marksOf(address);
  expect([knownPasskeys(address), askedForBackup(address)]).toEqual([own, false]);
  // So its first lock asks for a backup before anything else. A second passkey, or one no, and none does.
  expect(backupFirst(address)).toBe(true);
  knowPasskeys(address, ["another"]);
  expect(backupFirst(address)).toBe(false);
  change((store) => {
    store.passkeys = { [address]: { known: own } };
  });
  expect(backupFirst(address)).toBe(true);
  // A wallet's key is kept by the wallet.
  expect(backupFirst("GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7")).toBe(false);
  askedForBackup(address, true);
  await p.signIn.signOut();
  expect([knownPasskeys(address), askedForBackup(address)]).toEqual([own, true]);
  expect(backupFirst(address)).toBe(false);
  // An older note was a number. It does not say which passkeys, so it is worth nothing.
  for (const known of ["9", 2, { 0: "a" }, [2, null]]) {
    change((store) => {
      store.passkeys = { [address]: { known: known as never } };
    });
    expect([knownPasskeys(address), askedForBackup(address)]).toEqual([[], false]);
  }
});

test("a page that goes away before Stellar has said whose the company is loses no warning", async () => {
  const p = person();
  const seen: unknown[] = [];
  const signIn = makeSignIn({
    ...p.ground,
    owned: {
      ownsNow,
      async passkeysOf(address) {
        seen.push(stored().wallet?.unread);
        return passkeysOf(address);
      },
    },
  });
  await signIn.createPasskey();
  expect(seen).toEqual([{ shared: null }]);
  expect(stored().wallet).not.toHaveProperty("unread");
});

test("a passkey that Steed never saw, one that was removed, and one from the wrong place", async () => {
  const p = person();
  await p.device.register({ challenge: "AAAA" } as Parameters<Device["register"]>[0]);
  expect(await caught(p.signIn.continueWithPasskey())).toMatchObject({
    code: "UNKNOWN",
    next: "create",
  });
  // Every other code, as Steed or the device gives it, while signing in.
  const table: [AccountErrorCode, SignInCode][] = [
    ["REVOKED", "REVOKED"],
    ["EXPIRED", "EXPIRED"],
    ["UNAVAILABLE", "UNAVAILABLE"],
    ["ORIGIN", "ORIGIN"],
    ["BUSY", "SERVER"],
    ["SCOPE", "SERVER"],
  ];
  for (const [given, code] of table) {
    p.world.early = (path) => (path === "auth/verify" ? refuse(given) : undefined);
    expect((await caught(p.signIn.continueWithPasskey())).code, given).toBe(code);
  }
  // A sign-in that another tab replaced in between is not an unknown passkey.
  p.world.early = (path) => (path === "auth/challenges" ? refuse("SIGN_IN", 403) : undefined);
  expect((await caught(p.signIn.continueWithPasskey())).code).toBe("EXPIRED");
  p.world.early = () => Error("offline");
  expect((await caught(p.signIn.continueWithPasskey())).code).toBe("UNAVAILABLE");
  // Steed takes no session from this web address.
  const strange = person();
  strange.world.early = (path) =>
    path === "guest-sessions"
      ? Response.json({ error: { code: "NOT_AUTHORIZED" } }, { status: 403 })
      : undefined;
  expect((await caught(strange.signIn.continueWithPasskey())).code).toBe("ORIGIN");
  expect(await strange.signIn.ways()).toMatchObject({ passkey: false, create: false });
  expect(stored().wallet).toBeNull();
});

test("every refusal of a new company says what to do next, and none of them makes one", async () => {
  const table: [string, AccountErrorCode, SignInCode, SignInNext][] = [
    ["auth/challenges", "DISABLED", "DISABLED", "ways"],
    ["auth/relay", "BUSY", "BUSY", "again"],
    ["auth/relay", "DUPLICATE", "DUPLICATE", "enter"],
    ["auth/relay", "INVALID", "INVALID", "create"],
    ["auth/relay", "SCOPE", "INVALID", "create"],
    ["auth/relay", "EXPIRED", "EXPIRED", "again"],
    ["auth/relay", "SIGN_IN", "EXPIRED", "again"],
    ["auth/challenges", "UNAVAILABLE", "UNAVAILABLE", "again"],
  ];
  for (const [path, given, code, next] of table) {
    const p = person();
    p.world.early = (at) => (at === path ? refuse(given) : undefined);
    const fault = await caught(p.signIn.createPasskey());
    expect(fault, given).toMatchObject({ code, next });
    expect(fault.head && fault.line).toBeTruthy();
    if (path === "auth/challenges") expect(p.device.keys.size).toBe(0);
  }
  // The request ran out before Steed sent it.
  const p = person();
  p.world.early = (path) => (path === "auth/relay" ? Error("cut") : undefined);
  expect((await caught(p.signIn.createPasskey())).code).toBe("PENDING");
  p.world.early = (path) => (path === "auth/reconcile" ? refuse("UNSUBMITTED") : undefined);
  expect(await caught(p.signIn.checkCreation())).toMatchObject({ code: "UNSUBMITTED", next: "create" });
  p.world.early = () => undefined;
  expect((await p.signIn.ways()).unfinished).toBe(false);
  expect(stellar.txs.size).toBe(0);
  await p.signIn.createPasskey();
  expect(stellar.txs.size).toBe(1);
});

test("the ways in say before the first press what this browser and Steed can do", async () => {
  const none = { passkey: false, create: false, unfinished: false };
  const old = person({ passkeys: { ...new SyntheticAuthenticator(), supported: () => false } });
  expect(await old.signIn.ways()).toEqual({
    ...none,
    why: ["This browser cannot use passkeys.", "Connect Varial, or start the demo."],
  });
  expect((await caught(old.signIn.createPasskey())).code).toBe("UNSUPPORTED");
  expect((await caught(old.signIn.continueWithPasskey())).code).toBe("UNSUPPORTED");
  const shared = person({ origin: () => "https://vercel.app" });
  expect(await shared.signIn.ways()).toMatchObject({
    ...none,
    why: ["Passkeys do not work at this web address.", "Open Steed at its own address, then sign in."],
  });
  const p = person();
  full = true;
  expect(await p.signIn.ways()).toMatchObject({
    ...none,
    why: ["This browser cannot keep your sign-in.", "Use a normal window, or free some space."],
  });
  expect((await caught(p.signIn.createPasskey())).code).toBe("STORAGE");
  expect((await caught(p.signIn.continueWithPasskey())).code).toBe("STORAGE");
  expect(p.paths).toEqual([]);
  full = false;
  p.world.early = () => Error("offline");
  expect(await p.signIn.ways()).toMatchObject({
    passkey: true,
    create: false,
    why: ["Steed or Stellar did not answer.", expect.any(String)],
  });
  const paused = person({}, { paused: () => true });
  expect(await paused.signIn.ways()).toMatchObject({
    passkey: true,
    create: false,
    why: ["Steed cannot make a new company right now.", expect.any(String)],
  });
});

test("a store that fills up during the sign-in leaves nobody signed in", async () => {
  const p = person();
  p.world.late = (path, answer) => {
    if (path === "auth/verify") full = true;
    return answer;
  };
  expect(await caught(p.signIn.createPasskey())).toMatchObject({ code: "STORAGE", next: null });
  expect(p.profile.session()).toBeUndefined();
});

test("a wallet that is signed in leaves before a new company is made", async () => {
  const p = person();
  await p.signIn.createPasskey();
  const first = stored().wallet?.address;
  // Steed is silent when it is asked to end the session. Nothing is made.
  p.world.early = (path) => (path === "guest-sessions/logout" ? Error("offline") : undefined);
  expect(await caught(p.signIn.createPasskey())).toMatchObject({ code: "STILL_IN" });
  expect(await caught(p.signIn.signOut())).toMatchObject({ code: "STILL_IN", next: "again" });
  expect([stored().wallet?.address, stellar.txs.size]).toEqual([first, 1]);
  p.world.early = () => undefined;
  const { seat } = await p.signIn.createPasskey();
  expect(seat.signer.address).not.toBe(first);
  expect(stellar.txs.size).toBe(2);
  // The first company has left, and the new one is not made. No page may go on as the company that left.
  p.device.cancel = true;
  expect(await caught(p.signIn.createPasskey())).toMatchObject({ code: "CANCELLED" });
  expect([stored().acting, stored().wallet]).toEqual([null, null]);
});

test("money: a silent faucet is said, and a company with money is not sent to it", async () => {
  const p = person({ askFaucet: () => Promise.reject(Error("503")) });
  const made = await p.signIn.createPasskey();
  expect(made.money).toBe("late");
  expect(await caught(p.signIn.testMoney())).toMatchObject({ code: "FAUCET", next: "fund" });
  expect(await p.signIn.balance()).toBe(0n);
  expect(stored().wallet?.unread).toEqual({ shared: false, late: true });
  // Once the money is there, nothing is left to read.
  await makeSignIn({ ...p.ground, askFaucet: async () => {} }).testMoney();
  expect(stored().wallet).not.toHaveProperty("unread");
  // Stellar is silent about the balance. That is not an empty company.
  const quiet = person({ balanceOf: () => Promise.reject(Error("down")) });
  expect((await quiet.signIn.createPasskey()).money).toBe("there");
  expect([quiet.faucet, await quiet.signIn.balance()]).toEqual([[], null]);
  await quiet.signIn.testMoney();
  expect(quiet.faucet).toEqual([stored().wallet!.address]);
});

test("money: a faucet that pays and answers too late leaves no word of missing money", async () => {
  const slow = { address: "", has: 0n };
  const paysLate: Partial<SignInGround> = {
    balanceOf: async (address) => (address === slow.address ? slow.has : null),
    askFaucet: async (address) => {
      Object.assign(slow, { address, has: 10_000n * 10_000_000n });
      throw Error("The page waited 20 seconds.");
    },
  };
  const p = person(paysLate);
  expect((await p.signIn.createPasskey()).money).toBe("there");
  expect(stored().wallet).not.toHaveProperty("unread");

  // It pays only when it is asked again. What was left to read is over, and the press has worked.
  const again = person({ askFaucet: () => Promise.reject(Error("503")) });
  expect((await again.signIn.createPasskey()).money).toBe("late");
  await makeSignIn({ ...again.ground, ...paysLate }).testMoney();
  expect(stored().wallet).not.toHaveProperty("unread");

  // A company that has some and asks for more is not told that it has none.
  slow.has = 5n * 10_000_000n;
  const down = makeSignIn({
    ...again.ground,
    balanceOf: async () => slow.has,
    askFaucet: () => Promise.reject(Error("503")),
  });
  const some = await caught(down.testMoney());
  expect(some).toMatchObject({
    ...{ code: "FAUCET", next: "fund" },
    line: "Your company keeps the test XLM it has.",
  });
});

test("Varial signs in as before, and says what stopped it", async () => {
  const p = person();
  p.names.set(p.wallet.address, "Kestrel");
  const api: SignInGround["api"] = () => ({
    company: async () => ({ address: p.wallet.address, name: p.names.get(p.wallet.address) ?? null }),
    nameCompany: async (name) => ({ address: p.wallet.address, name }),
  });
  const by = (over: Partial<SignInGround> = {}) => makeSignIn({ ...p.ground, api, ...over });
  const { seat, ...rest } = await by().connectVarial(p.tell);
  expect(rest).toEqual({ name: "Kestrel", money: "there", shared: false } satisfies Omit<
    SignedIn,
    "seat"
  >);
  expect(seat.signer.address).toBe(p.wallet.address);
  expect(p.steps).toEqual(["wallet"]);
  expect(stored()).toMatchObject({ acting: 9, wallet: { address: p.wallet.address, name: "Kestrel" } });
  await by().nameCompany("Kestrel Freight");
  expect(stored().wallet).toEqual({ address: p.wallet.address, name: "Kestrel Freight" });

  const no = (code: AccountErrorCode) => () => Promise.reject(new AccountError(code));
  expect(await caught(by({ connect: no("CANCELLED") }).connectVarial())).toMatchObject({
    code: "VARIAL",
    head: "The signing prompt was closed.",
    next: "again",
  });
  expect(await caught(by({ connect: no("ACCOUNT_CHANGED") }).connectVarial())).toMatchObject({
    code: "VARIAL",
    head: "This Varial account cannot sign in here.",
    next: "ways",
  });
  expect(await caught(by({ connect: no("WALLET_UNAVAILABLE") }).connectVarial())).toMatchObject({
    code: "NO_WALLET",
    next: null,
  });
  // A closed prompt and a silent server refuse nothing, so the wallet that acted stays.
  expect((await caught(by({ signIn: no("CANCELLED") }).connectVarial())).code).toBe("VARIAL");
  const answers = (status: number, code: string) => ({
    signIn: () => Promise.reject(new ShipFault(status, code, "")),
  });
  expect(await caught(by(answers(0, "NO_ANSWER")).connectVarial())).toMatchObject({
    code: "SERVER",
    head: "Steed is not answering.",
  });
  expect(stored().wallet?.address).toBe(p.wallet.address);
  expect(await caught(by(answers(403, "SIGN_IN")).connectVarial())).toMatchObject({
    code: "SERVER",
    head: "Steed did not accept the signature.",
  });
  expect([stored().wallet, stored().acting]).toEqual([null, null]);
});

test("a wallet that is new on Testnet gets test XLM and signs in with the same press", async () => {
  const p = person({ onTestnet: async () => false });
  const { seat } = await p.signIn.connectVarial(p.tell);
  expect(seat.signer.address).toBe(p.wallet.address);
  expect(p.faucet).toEqual([p.wallet.address]);
  expect(p.steps).toEqual(["wallet", "money", "wallet"]);
  expect(stored().wallet?.address).toBe(p.wallet.address);
  // The faucet is silent: the address is there to send some to, and nobody is signed in.
  kept.clear();
  let signed = 0;
  const dry = person({
    onTestnet: async () => false,
    askFaucet: () => Promise.reject(Error("down")),
    signIn: async () => void signed++,
  });
  expect(await caught(dry.signIn.connectVarial())).toMatchObject({
    code: "NOT_ON_TESTNET",
    next: "again",
    address: dry.wallet.address,
  });
  expect([signed, stored().wallet]).toEqual([0, null]);
  // Stellar is silent about the wallet. That does not make it a new one.
  const quiet = person({ onTestnet: () => Promise.reject(Error("down")) });
  await quiet.signIn.connectVarial();
  expect(quiet.faucet).toEqual([]);
});

test("the device is told the company's name when it is given and at every sign-in after", async () => {
  const called: string[][] = [];
  const p = person({ callPasskey: (id, name) => void called.push([id, name]) });
  await p.signIn.createPasskey();
  expect(called).toEqual([]);
  await p.signIn.nameCompany("Alder Vale");
  await p.signIn.continueWithPasskey();
  expect(called).toEqual(Array(2).fill([p.device.chosen, "Alder Vale"]));
});

test("a name that Steed does not take keeps the old one, and an ended sign-in asks to sign in again", async () => {
  const ended = new ShipFault(401, "NO_SESSION", "");
  const p = person();
  expect(await caught(p.signIn.nameCompany("Nobody"))).toMatchObject({ code: "SERVER", next: "ways" });
  expect(await caught(p.signIn.testMoney())).toMatchObject({ code: "SERVER", next: "ways" });
  await p.signIn.createPasskey();
  const late = makeSignIn({
    ...p.ground,
    api: () => ({ company: () => Promise.reject(ended), nameCompany: () => Promise.reject(ended) }),
  });
  expect(await caught(late.nameCompany("Alder Vale"))).toMatchObject({
    code: "SERVER",
    head: "Your sign-in ran out after an hour.",
    next: "ways",
  });
  expect(stored().wallet?.name).toBeNull();
  // Steed does not say the name at sign-in: the one this browser knew stays.
  change((store) => {
    if (store.wallet) store.wallet.name = "Alder Vale";
  });
  expect((await late.continueWithPasskey()).name).toBe("Alder Vale");
});

test("the page's own sign-in loads and asks nothing of anybody by itself", async () => {
  expect(Object.keys(seatNine).sort()).toEqual([
    "addBackup",
    "balance",
    "checkCreation",
    "connectVarial",
    "continueWithPasskey",
    "createPasskey",
    "nameCompany",
    "others",
    "signOut",
    "testMoney",
    "ways",
  ]);
  expect(await seatNine.balance()).toBeNull();
});
