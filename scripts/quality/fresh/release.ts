// SPDX-License-Identifier: GPL-3.0-only
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { digest, releaseDir, root } from "@steed/engine";
import { deploymentPin, type ReadRpc } from "@steed/provision";
import { type Deployment, deployment } from "@steed/schema";
import { PROOF_MANIFEST_SHA256, testnetPin } from "@steed/sdk/rpc";
import published from "../../../apps/web/lib/samples/deployment.json";
import { check, safeError } from "../../../packages/provision/src/errors";
import { checkedCode, codeKey, requireNetwork } from "../../../packages/provision/src/health";

// Only the two Wasm hashes are reused. No sample contract, account or receipt is a run input.
export function pinnedRelease() {
  try {
    const pin = testnetPin(deployment.parse(published));
    check(
      deploymentPin(pin) === "ba985cffdca020c11162a51371a76f15a2885d479ba7744dcca8e2b200baca7a",
      "PIN",
    );
    check(realpathSync(".") === realpathSync(root), "CONFIG");
    const file = (name: string) => digest(readFileSync(join(releaseDir, name)));
    check(
      file("manifest.json") === PROOF_MANIFEST_SHA256 &&
        file("mission.wasm") === pin.mission.programHash &&
        file("mission.zkey") === pin.mission.provingKeyHash,
      "ARTIFACTS",
    );
    return pin;
  } catch (error) {
    throw safeError(error, "ARTIFACTS");
  }
}

export async function readCode(server: ReadRpc, pin: Pick<Deployment, "coreHash" | "verifierHash">) {
  try {
    await requireNetwork(server);
    const { latestLedger, entries } = await server.getLedgerEntries(
      codeKey(pin.coreHash),
      codeKey(pin.verifierHash),
    );
    check(Number.isSafeInteger(latestLedger) && latestLedger > 0, "ROLLBACK");
    check(entries.length >= 2, "MISSING");
    check(entries.length === 2 && pin.coreHash !== pin.verifierHash, "MISMATCH");
    function read(hash: string) {
      const key = codeKey(hash).toXdr("hex");
      const row = entries.find((entry) => entry.key.toXdr("hex") === key);
      check(row && (row.lastModifiedLedgerSeq ?? 0) <= latestLedger, "MISMATCH");
      check(row.liveUntilLedgerSeq && row.liveUntilLedgerSeq >= latestLedger, "MISSING");
      return checkedCode(row.val, hash);
    }
    return { core: read(pin.coreHash), verifier: read(pin.verifierHash) };
  } catch (error) {
    throw safeError(error);
  }
}
