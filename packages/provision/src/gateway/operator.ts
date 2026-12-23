// SPDX-License-Identifier: GPL-3.0-only
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import { check } from "../errors";
import { readPrivateFile, writePrivateFile } from "../files";
import { hashValue, type TestnetRelease } from "../release";
import { gatewaySpec, type Hashes } from "./artifacts";

const roleKey = z.string().refine((s) => StrKey.isValidEd25519PublicKey(s));
const contractKey = z.string().refine((s) => StrKey.isValidContract(s));
export const manifest = z.strictObject({
  format: z.literal("steed-admission-v1"),
  network: z.literal("testnet"),
  releasePin: hashValue,
  address: contractKey,
  coreHash: hashValue,
  owners: z.strictObject({ core: contractKey, sponsor: roleKey, proposer: roleKey, approver: roleKey }),
  hashes: z.strictObject({ gateway: hashValue, v1: hashValue, v2: hashValue }),
});
export type Manifest = z.infer<typeof manifest>;

const seq = z.number().int().positive().safe();
const intent = z
  .string()
  .regex(/^(roles|deploy|upload-(gateway|v1|v2)|(propose|execute|cancel)-v[12]-[1-9][0-9]{0,9})$/);
const tx = { hash: hashValue, intent };
const history = z.strictObject({
  address: contractKey,
  checkpoint: seq,
  submitted: z.strictObject({ ...tx, deadline: seq }).optional(),
  confirmed: z.array(z.strictObject({ ...tx, ledger: seq, at: seq })).max(48),
});
export type History = z.infer<typeof history>;
export const publicFile = "funding-gateway.json";
const journalFile = "gateway-activity.json";
const keyFile = (name: "proposer" | "approver") => "gateway-" + name + ".secret";

export function checkManifest(raw: unknown, known: Hashes) {
  const m = manifest.parse(raw);
  const spec = gatewaySpec(m.owners, known);
  check(
    m.address === spec.address &&
      m.hashes.gateway === known.gateway &&
      m.hashes.v1 === known.v1 &&
      m.hashes.v2 === known.v2,
    "PIN",
  );
  return { m, spec };
}

// Only this Testnet operator helper can open the two disposable role keys. The
// app, sponsor release packet, public manifest and server.env never include them.
export function operator(dir: string, release: TestnetRelease, hashes: Hashes, create: boolean) {
  const { core, sponsor, coreHash } = release.deployment;
  const path = join(dir, publicFile),
    journal = join(dir, journalFile);
  const exists = existsSync(path);
  check(exists || (create && !existsSync(journal)), "CONFIG");
  function admin(name: "proposer" | "approver") {
    const file = keyFile(name);
    if (!existsSync(join(dir, file))) {
      check(create && !exists && !existsSync(journal), "MISSING");
      const fresh = Keypair.random();
      writePrivateFile(dir, file, fresh.secret());
    }
    return Keypair.fromSecret(readPrivateFile(join(dir, file)));
  }
  if (!exists) {
    const owners = {
      core,
      sponsor,
      proposer: admin("proposer").publicKey(),
      approver: admin("approver").publicKey(),
    };
    const { address } = gatewaySpec(owners, hashes);
    const m = manifest.parse({
      format: "steed-admission-v1",
      network: "testnet",
      releasePin: release.pin,
      address,
      coreHash,
      owners,
      hashes,
    });
    writePrivateFile(dir, publicFile, JSON.stringify(m, null, 2));
  }
  const { m, spec } = checkManifest(JSON.parse(readPrivateFile(path)), hashes);
  check(
    m.owners.core === core &&
      m.owners.sponsor === sponsor &&
      m.releasePin === release.pin &&
      m.coreHash === coreHash,
    "PIN",
  );
  check(create || existsSync(journal), "MISSING");
  const log = history.parse(
    existsSync(journal)
      ? JSON.parse(readPrivateFile(journal))
      : {
          address: m.address,
          checkpoint: release.checkpoint,
          confirmed: [],
        },
  );
  check(log.address === m.address, "PIN");
  const persist = (next: History) => {
    const text = JSON.stringify(history.parse(next));
    check(text.length < 16380, "QUOTA");
    writePrivateFile(dir, journalFile, text);
  };
  if (!existsSync(journal)) persist(log);
  return {
    m,
    spec,
    log,
    persist,
    payer(role: "sponsor" | "proposer" | "approver") {
      const signer = role === "sponsor" ? release.accounts.sponsor : admin(role);
      check(signer.publicKey() === m.owners[role], "PIN");
      return signer;
    },
  };
}
export type Operator = ReturnType<typeof operator>;
