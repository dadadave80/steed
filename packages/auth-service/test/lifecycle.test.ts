import { expect, test } from "bun:test";
import {
  assertApproval,
  assertRevocation,
  createSteedAccounts,
  PROBLEMS,
  TESTNET,
} from "@steed/accounts";
import { StrKey } from "@stellar/stellar-sdk";
import { SyntheticAuthenticator } from "./authenticator";
import { authHarness, ORIGIN } from "./harness";
import { simulatedRpc } from "./simulated-rpc";

const core = StrKey.encodeContract(crypto.getRandomValues(new Uint8Array(32)));
const consent = { acceptFullOwnership: true as const };

test.serial(
  "Smart Account Kit deploy, independent clean-profile recovery, replace, revoke and recheck Testnet scopes",
  async () => {
    const rpc = simulatedRpc();
    try {
      const { profile } = authHarness({ sponsor: rpc.sponsor });
      const browser = (passkeys: SyntheticAuthenticator) => {
        const session = profile();
        const controller = createSteedAccounts({ origin: ORIGIN, core, passkeys, fetch: session.fetch });
        return { session, controller };
      };
      const keys = new SyntheticAuthenticator();
      const { controller, session } = browser(keys);
      const initial = await controller.createPasskey();
      const original = keys.chosen;
      const address = initial.address;
      expect(initial.owners).toEqual([{ role: "primary", ruleId: 0, verified: true }]);
      const intent = {
        owner: address,
        core,
        expires: Math.floor(Date.now() / 1000) + 300,
        mandateHash: "37".repeat(32),
      };
      expect(
        assertApproval(intent, await controller.signIntent(intent), rpc.state.ledger),
      ).toBeDefined();
      await expect(controller.revokePasskey(0)).rejects.toThrow(PROBLEMS.LAST_OWNER);
      const firstWorkspace = session.session()?.workspaceId;
      const added = await controller.addBackup(consent);
      const backup = keys.chosen;
      expect(backup).not.toBe(original);
      expect(added).toMatchObject({ address, ruleId: 1 });
      expect(added.owners).toEqual([
        { role: "primary", ruleId: 0, verified: true },
        { role: "backup", ruleId: 1, verified: true },
      ]);
      const old = browser(keys.isolated(original));
      await old.controller.signIn();
      expect(
        assertApproval(intent, await old.controller.signIntent(intent), rpc.state.ledger),
      ).toBeDefined();
      const recovery = browser(keys.isolated(backup));
      const recovered = await recovery.controller.signIn({ address });
      expect(recovered).toMatchObject({ address, ruleId: 1 });
      expect(recovery.session.session()?.workspaceId).toBe(firstWorkspace);
      expect(
        assertApproval(intent, await recovery.controller.signIntent(intent), rpc.state.ledger),
      ).toBeDefined();
      const replaced = await recovery.controller.replacePasskey(0, consent);
      expect(replaced).toMatchObject({ address, ruleId: 2 });
      expect(replaced.owners).toEqual([
        { role: "backup", ruleId: 1, verified: true },
        { role: "replacement", ruleId: 2, verified: true },
      ]);
      expect(old.session.session()).toBeUndefined();
      await expect(old.controller.signIntent(intent)).rejects.toThrow(PROBLEMS.SIGN_IN);
      const stale = browser(keys.isolated(original));
      await expect(stale.controller.signIn({ address })).rejects.toThrow(PROBLEMS.SIGN_IN);
      const secondBackup = browser(keys.isolated(backup));
      expect((await secondBackup.controller.signIn()).address).toBe(address);
      const revoke = { owner: address, core, id: "09".repeat(32) };
      expect(
        assertRevocation(revoke, await recovery.controller.signRevocation(revoke), rpc.state.ledger),
      ).toBeDefined();
      expect(
        assertRevocation(revoke, await secondBackup.controller.signRevocation(revoke), rpc.state.ledger),
      ).toBeDefined();
      expect([...rpc.rules.keys()]).toEqual([1, 2]);
      expect(rpc.txs.size).toBe(4);
      rpc.state.accountCode = "00".repeat(32);
      await expect(browser(keys.isolated(backup)).controller.signIn()).rejects.toThrow(PROBLEMS.SCOPE);
      rpc.state.accountCode = TESTNET.accountWasmHash;
      rpc.rules.delete(1);
      await expect(browser(keys.isolated(backup)).controller.signIn()).rejects.toThrow(PROBLEMS.REVOKED);
    } finally {
      rpc.stop();
    }
  },
);
