import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuthRouter } from "@steed/auth-service";
import { assemble } from "@steed/runtime";
import { StrKey } from "@stellar/stellar-sdk";
import { deploymentPin } from "../../packages/provision/src";
import { type Fixture, scenario } from "../../packages/testnet/test/fixture";
import { API, ORIGIN } from "../account-check/state";
import { run } from "./index";

const prepare = ["--prepare-synthetic-wallet"];
const consent = ["--confirm-testnet-writes"];

async function sandbox(body: (ctx: ReturnType<typeof context>) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), "steed-wallet-fixture-"));
  try {
    await scenario((f) => body(context(directory, f)));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function context(directory: string, f: Fixture) {
  const {
    ledger,
    store,
    options: { deployment, server },
  } = f;
  const pin = deploymentPin(deployment);
  writeFileSync(join(directory, "deployment.json"), JSON.stringify(deployment), { mode: 0o600 });
  writeFileSync(join(directory, "deployment.sha256"), pin, { mode: 0o600 });
  const { app } = assemble({
    ledger,
    store,
    origins: [ORIGIN],
    auth: createAuthRouter({ origin: ORIGIN, now: store.now, epoch: deployment.epoch }),
  });
  const logs: string[] = [];
  const requests: string[] = [];
  const cookies = new Set<string>();
  const send = async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    expect(url.startsWith(`${API}/`)).toBe(true);
    expect(init.redirect).toBe("error");
    requests.push(`${init.method} ${url.slice(API.length)}`);
    if (url.includes("/public/")) expect(headers.has("cookie")).toBe(false);
    const cookie = headers.get("cookie");
    if (cookie) {
      expect(cookie.startsWith("steed_testnet=")).toBe(true);
      cookies.add(cookie.split("=")[1]!);
    }
    return app.request(url, init);
  };
  const wait = async (ms: number) => {
    f.advance(f.controls.now + Math.ceil(ms / 1000));
  };
  return {
    f,
    logs,
    cookies,
    requests,
    location: join(directory, `wallet-check-${pin.slice(0, 16)}`),
    options: { directory, server, send, wait, log: (line: string) => logs.push(line) },
  };
}

test("separate preparation is local, stable, isolated and protected", async () => {
  await sandbox(async ({ options, location, requests, f }) => {
    await expect(run([], options)).rejects.toThrow("CONFIRM");
    await expect(run([...prepare, ...consent], options)).rejects.toThrow("CONFIRM");
    await expect(run(consent, options)).rejects.toThrow("PREPARE_FIRST");
    const owner = await run(prepare, options);
    expect(StrKey.isValidEd25519PublicKey(String(owner))).toBeTrue();
    expect(owner).not.toBe(f.options.sponsor.publicKey());
    expect(await run(prepare, options)).toBe(owner);
    expect(requests.length).toBe(0);
    expect(statSync(location).mode & 0o777).toBe(0o700);
    const file = join(location, "wallet.sqlite");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    chmodSync(file, 0o644);
    await expect(run(consent, options)).rejects.toThrow("PRIVATE_FILE");
  });
});

test("wrong network and unfunded owner stop before browser authentication", async () => {
  await sandbox(async ({ options, requests, f }) => {
    await run(prepare, options);
    const testnet = f.controls.network;
    f.controls.network = "unrecognized";
    await expect(run(consent, options)).rejects.toMatchObject({ code: "WRONG_NETWORK" });
    f.controls.network = testnet;
    const server = {
      ...options.server,
      getAccount: async () => {
        throw Error("No account");
      },
    };
    await expect(run(consent, { ...options, server })).rejects.toThrow("OWNER_ACCOUNT_UNAVAILABLE");
    expect(requests.every((r) => r.startsWith("GET "))).toBe(true);
    expect(f.signed.length).toBe(0);
  });
});

for (const lost of ["none", "start", "revoke", "close"]) {
  test(`synthetic wallet recovers from lost ${lost} response, signs one job and verifies the full refund`, async () => {
    await sandbox(async ({ options, requests, logs, cookies, f }) => {
      const owner = await run(prepare, options);
      if (lost !== "none") {
        const send = async (url: string, init: RequestInit) => {
          const response = await options.send(url, init);
          if (init.method === "POST" && url.endsWith(lost === "start" ? "/runs" : `/${lost}`))
            throw Error("Lost response");
          return response;
        };
        await expect(run(consent, { ...options, send })).rejects.toThrow();
      }
      const result = await run(consent, options);
      if (typeof result === "string") throw Error("Expected receipt");
      expect(result.owner).toBe(String(owner));
      expect(result.grantConsumed && result.revoked).toBe(true);
      expect(result.refundedStroops).toBe("1000000000");
      expect(result.checks).toMatchObject({
        source: "pinned",
        ledger: "confirmed",
        economics: "valid",
        freshness: "latest",
      });
      expect(Object.values(result.transactions)).toEqual([...f.transactions.keys()]);
      expect(await run(consent, options)).toEqual(result);
      expect(f.signed.length).toBe(4);
      expect(f.jobs.size).toBe(1);
      const [job] = f.jobs.values();
      expect(job?.plan.owner).toBe(String(owner));
      expect(job?.revoked && job.closed).toBe(true);
      expect(job?.returned).toBe(1000000000n);
      expect(job?.paid).toBe(0n);
      expect(requests.filter((r) => r === "POST /draft").length).toBe(1);
      expect(requests.filter((r) => r.endsWith("guest-sessions/logout")).length).toBeGreaterThanOrEqual(
        4,
      );
      const output = JSON.stringify({ result, logs });
      expect([...cookies].every((c) => !output.includes(c))).toBe(true);
      expect(output).not.toContain(f.options.sponsor.secret());
    });
  });
}

test("approval must actually be absent from temporary contract storage", async () => {
  await sandbox(async ({ options }) => {
    await run(prepare, options);
    const server = {
      ...options.server,
      getLedgerEntries: async (...keys: Parameters<typeof options.server.getLedgerEntries>) => {
        const result = await options.server.getLedgerEntries(...keys);
        if (keys.length === 1 && keys[0]?.type === "contractData") {
          const key = keys[0].contractData;
          expect(key.durability.name).toBe("temporary");
          result.entries.push({ key: keys[0] } as (typeof result.entries)[number]);
        }
        return result;
      },
    };
    await expect(run(consent, { ...options, server })).rejects.toThrow("APPROVAL_REMAINS");
  });
});
