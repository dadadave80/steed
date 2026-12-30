import { afterEach, expect, spyOn, test } from "bun:test";
import { rpc, xdr } from "@stellar/stellar-sdk";
import { SyntheticAuthenticator } from "../../auth-service/test/authenticator";
import { authHarness, ORIGIN } from "../../auth-service/test/harness";
import { simulatedRpc } from "../../auth-service/test/simulated-rpc";
import { createSteedAccounts } from "../src";
import { ownsNow, rulesOf } from "../src/owned";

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
  expect(await rulesOf(owner.address)).toBeNull();
  answer.mockImplementation(async () => ({ error: "budget exceeded" }) as never);
  expect(await ownsNow(owner)).toBe("silent");
  answer.mockRestore();
});

test("a second owner is counted", async () => {
  const { accounts } = await made();
  const { address } = accounts.owner;
  expect(await rulesOf(address)).toBe(1);
  await accounts.addBackup({ acceptFullOwnership: true });
  expect(await rulesOf(address)).toBe(2);
  expect(accounts.owner.ruleId).toBe(1);
  expect(await ownsNow(accounts.owner)).toBe("yes");
});
