import { createHash } from "node:crypto";
import { type Deployment, deployment } from "@steed/schema";
import { connection } from "next/server";
import manifest from "../../../circuits/release/manifest.json";

// Only the independently supplied, public schema may cross the server component boundary.
// In particular the receipt API and the uploaded JSON never choose a verification key.
export async function release(): Promise<Deployment | null> {
  await connection();
  const raw = process.env.STEED_PUBLIC_DEPLOYMENT;
  if (!raw) return null;
  try {
    const pin = deployment.parse(JSON.parse(raw));
    if (process.env.STEED_HOSTED === "1" && pin.network !== "testnet") return null;
    if (
      pin.network === "testnet" &&
      createHash("sha256").update(JSON.stringify(pin)).digest("hex") !== process.env.STEED_TESTNET_PIN
    )
      return null;
    for (const kind of ["mission", "payments"] as const) {
      const policy = manifest.policies[kind];
      const expected = pin[kind];
      if (
        expected.keyHash !== policy.vk.sha256 ||
        expected.provingKeyHash !== policy.zkey.sha256 ||
        expected.programHash !== policy.wasm.sha256 ||
        expected.circuitHash !== policy.r1csSha256
      )
        return null;
    }
    return pin;
  } catch {
    return null;
  }
}
