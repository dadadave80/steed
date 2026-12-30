import { afterEach, expect, spyOn, test } from "bun:test";
import { rpc, xdr } from "@stellar/stellar-sdk";
import { SyntheticAuthenticator } from "../../auth-service/test/authenticator";
import { authHarness, ORIGIN } from "../../auth-service/test/harness";
import { simulatedRpc } from "../../auth-service/test/simulated-rpc";
import { createSteedAccounts } from "../src";
import { ownsNow, passkeysOf } from "../src/owned";
import { passkeyMark } from "../src/owner";

let stop = () => {};
afterEach(() => stop());

/** A company made and signed in through the real sign-in service, with Stellar in memory. */
async function made() {
  const sim = simulatedRpc();
  stop = sim.stop;
  const accounts = createSteedAccounts({
    origin: ORIGIN,
    passkeys: new SyntheticAuthenticator(),
    fetch: authHarness({ sponsor: sim.sponsor }).profile().fetch,
  });
  await accounts.createPasskey();
  return { sim, accounts };
}

test("the passkey that signed in owns the company, and nothing else does", async () => {
  const { accounts } = await made();
  const { owner } = accounts;
  expect(owner.address).toBe(accounts.account?.address as string);
  expect(await ownsNow(owner)).toBe("yes");
  const { owner: other } = (await made()).accounts;
  for (const wrong of [
    { ...owner, publicKey: other.publicKey },
    { ...owner, credentialId: other.credentialId },
    { ...owner, ruleId: 7 },
    { ...owner, publicKey: "AAAA" },
    { ...owner, credentialId: "" },
  ])
    expect(await ownsNow(wrong)).toBe("no");
});

test("another program at the company's address, or in place of the verifier, proves nothing", async () => {
  const { sim, accounts } = await made();
  const { owner } = accounts;
  // Such a program can name the right owner and still do as it likes. Only the one change makes it a no.
  for (const code of ["accountCode", "verifierCode"] as const) {
    const right = sim.state[code];
    expect([code, await ownsNow(owner)]).toEqual([code, "yes"]);
    sim.state[code] = "ab".repeat(32);
    expect([code, await ownsNow(owner)]).toEqual([code, "no"]);
    sim.state[code] = right;
  }
  expect(await ownsNow(owner)).toBe("yes");
});

test("a rule with an end, a second signer or a policy is not a whole owner, and silence is not a no", async () => {
  const { accounts, sim } = await made();
  const { owner } = accounts;
  const rule = sim.rules.get(0);
  if (rule?.type !== "scvMap") throw Error("no rule");
  const named = (entry: xdr.ScMapEntry) =>
    entry.key.type === "scvSymbol" ? entry.key.sym.toString() : "";
  const { signers } = Object.fromEntries((rule.map ?? []).map((e) => [named(e), e.val]));
  if (signers?.type !== "scvVec" || !signers.vec?.[0]) throw Error("no signer");
  const changes: Record<string, xdr.ScVal> = {
    valid_until: xdr.ScVal.scvU32(9_000_000),
    policies: xdr.ScVal.scvVec([signers.vec[0]]),
    signers: xdr.ScVal.scvVec([signers.vec[0], signers.vec[0]]),
    context_type: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("CallContract")]),
  };
  for (const [name, val] of Object.entries(changes)) {
    const map = (rule.map ?? []).map((e) =>
      named(e) === name ? new xdr.ScMapEntry({ key: e.key, val }) : e,
    );
    sim.rules.set(0, xdr.ScVal.scvMap(map));
    expect([name, await ownsNow(owner)]).toEqual([name, "no"]);
  }
  sim.rules.set(0, rule);
  expect(await ownsNow(owner)).toBe("yes");
  const answer = spyOn(rpc.Server.prototype, "simulateTransaction");
  answer.mockImplementation(async () => {
    throw Error("down");
  });
  expect(await ownsNow(owner)).toBe("silent");
  expect(await passkeysOf(owner.address)).toBeNull();
  answer.mockImplementation(async () => ({ error: "budget exceeded" }) as never);
  expect(await ownsNow(owner)).toBe("silent");
  answer.mockRestore();
});

test("each passkey is listed as itself, also past a removed one, and one that cannot be listed is counted", async () => {
  const { accounts, sim } = await made();
  const { address } = accounts.owner;
  const first = passkeyMark(accounts.owner);
  expect(await passkeysOf(address)).toEqual({ count: 1, marks: [first] });
  await accounts.addBackup({ acceptFullOwnership: true });
  const second = passkeyMark(accounts.owner);
  expect(accounts.owner.ruleId).toBe(1);
  expect(await ownsNow(accounts.owner)).toBe("yes");
  expect(await passkeysOf(address)).toEqual({ count: 2, marks: [first, second] });
  // One goes and another comes: the number is the same, and the list is not.
  const one = sim.rules.get(1) as xdr.ScVal;
  sim.rules.delete(0);
  sim.rules.set(5, one);
  const swapped = (await passkeysOf(address))?.marks as string[];
  expect(swapped[0]).toBe(second);
  expect(swapped[1]).not.toBe(second);
  // A rule that is more or less than one whole passkey is never taken for one.
  if (one.type !== "scvMap") throw Error("no rule");
  const ends = (one.map ?? []).map((e) =>
    e.key.type === "scvSymbol" && e.key.sym.toString() === "valid_until"
      ? new xdr.ScMapEntry({ key: e.key, val: xdr.ScVal.scvU32(9_000_000) })
      : e,
  );
  sim.rules.set(1, xdr.ScVal.scvMap(ends));
  expect((await passkeysOf(address))?.marks).not.toContain(second);
  // Numbers only grow, so somebody who can open the company can push a rule past what is looked through.
  for (const far of [65, 5_000]) {
    sim.rules.clear();
    sim.rules.set(1, one);
    sim.rules.set(far, one);
    expect(await passkeysOf(address, undefined, 0)).toEqual({ count: 2, marks: [second] });
  }
});

test("a rule that is counted and not read stays counted, and no count makes the page ask without end", async () => {
  const { accounts } = await made();
  const { address } = accounts.owner;
  const first = passkeyMark(accounts.owner);
  await accounts.addBackup({ acceptFullOwnership: true });
  const second = passkeyMark(accounts.owner);
  const node = new rpc.Server("https://node.invalid");
  let asked = 0;
  const server = (nth: (call: number, answer: { result: { retval: xdr.ScVal } }) => unknown) => {
    asked = 0;
    return Object.assign(Object.create(node), {
      simulateTransaction: async (tx: Parameters<typeof node.simulateTransaction>[0]) =>
        nth(++asked, (await node.simulateTransaction(tx)) as never),
    }) as rpc.Server;
  };
  // The count, the first rule, the second rule. Then all of it once more, because it came up short.
  const cut = (...calls: number[]) =>
    server((call, answer) => {
      if (calls.includes(call)) throw Error("down");
      return answer;
    });
  const both = { count: 2, marks: [first, second] };
  expect(await passkeysOf(address, cut(), 0)).toEqual(both);
  expect(asked).toBe(3);
  // One read that failed is no alarm, and one that fails again is.
  expect(await passkeysOf(address, cut(3), 0)).toEqual(both);
  expect(await passkeysOf(address, cut(3, 6), 0)).toEqual({ count: 2, marks: [first] });
  // The count that was read is not forgotten when the second try says nothing.
  expect(await passkeysOf(address, cut(3, 4), 0)).toEqual({ count: 2, marks: [first] });
  const many = server((call, answer) =>
    call === 1 || call === 66
      ? { ...answer, result: { retval: xdr.ScVal.scvU32(4_000_000_000) } }
      : answer,
  );
  expect((await passkeysOf(address, many, 0))?.count).toBe(4_000_000_000);
  expect(asked).toBe(130);
  expect(await passkeysOf(address, cut(1), 0)).toBeNull();
});
