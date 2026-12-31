import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createApi } from "@steed/api";
import {
  createAuthRouter,
  createTestnetSponsor,
  prepareAccountSchema,
  type Sponsor,
} from "@steed/auth-service";
import { openStore } from "@steed/db";
import { Keypair } from "@stellar/stellar-sdk";
import { SQL } from "bun";
import deployment from "../../../apps/web/lib/samples/deployment.json";
import { askFaucet } from "../../../apps/web/lib/ship/testnet";
import { TESTNET } from "../../../packages/accounts/src/protocol";
import { openShipments } from "../../../packages/shipments/src/index";
import { apiPort, web } from "../browser/host";

/** What the Steed server behind the pages has kept. rows: how many each table holds. text: all of it, to search in. */
export type KeptThere = { rows: { [table: string]: number }; text: string };
export type Site = {
  origin: string;
  /** The Steed server alone. The pages go on without it. Not there when the run has no server. */
  server?: { kept(): Promise<KeptThere>; off(): Promise<void> };
};

/** The build under apps/web, and which kind it is. */
export async function readBuild() {
  const next = resolve(web, ".next");
  const settings = Bun.file(join(next, "required-server-files.json"));
  assert(await settings.exists(), "Build the web app first");
  const { env } = (await settings.json()).config;
  const { rewrites } = await Bun.file(join(next, "routes-manifest.json")).json();
  assert.equal(rewrites?.afterFiles?.length, 1, "Use the local build, with exactly one API rewrite");
  return {
    fake: env.NEXT_PUBLIC_STEED_SHIP_FAKE === "1",
    port: apiPort(rewrites.afterFiles[0].destination),
  };
}

/** The files a browser can load whose text holds these words. */
export async function filesWith(words: string): Promise<string[]> {
  const found: string[] = [];
  const at = resolve(web, ".next/static");
  for await (const file of new Bun.Glob("**/*").scan({ cwd: at, onlyFiles: true }))
    if ((await Bun.file(join(at, file)).text()).includes(words)) found.push(file);
  return found;
}

/** Pays for the accounts of new companies with a passkey, from a key that is gone when the run ends. */
export async function throwawaySponsor(): Promise<Sponsor> {
  const feePayer = Keypair.random();
  await askFaucet(feePayer.publicKey());
  return createTestnetSponsor({ feePayer, maxFeeStroops: 1_000_000 });
}

/**
 * The Steed server on loopback: v1's API, the sign-in router and shipments, on a database that goes with the run.
 * port 0 takes a free one. Without a sponsor nobody can make a company with a passkey. With one the earlier demos can sign
 * in too. They start no job here, because this server has no worker.
 */
export async function steed(origin: string, port: number, sponsor?: Sponsor) {
  const folder = mkdtempSync(join(tmpdir(), "steed-ship-run-"));
  const sqlitePath = join(folder, "steed.sqlite");
  const encryptionKey = crypto.getRandomValues(new Uint8Array(32));
  const epoch = `ship-run-${crypto.randomUUID()}`;
  const place = { sqlitePath, encryptionKey, epoch };
  const store = await openStore({ ...place, network: "testnet" });
  const ships = await openShipments({ ...place, rpc: TESTNET.rpcUrl });
  const accounts = new SQL("sqlite://:memory:");
  await prepareAccountSchema(accounts);
  const app = createApi({
    store,
    origins: [origin],
    auth: createAuthRouter({ origin, db: accounts, epoch, sponsor }),
    ...(sponsor && {
      networkStatus: () => ({
        network: "testnet",
        fundingRoute: null,
        admission: { mission: false, payments: false },
        ...{ epoch: deployment.epoch, core: deployment.core, rails: [] },
        ...{ paused: false, passkeys: true, wallet: true, now: store.now() },
      }),
    }),
    mount: ships.mount,
    shared: ships.shared,
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 60,
    fetch: (request) => app.fetch(request),
  });
  /** Every value of every table, and the bytes of the files themselves: they hold what was deleted, too. */
  const kept = async (): Promise<KeptThere> => {
    const rows: KeptThere["rows"] = {};
    const text: string[] = [];
    const plain = (value: unknown) =>
      value instanceof Uint8Array
        ? [Buffer.from(value).toString("utf8"), Buffer.from(value).toString("hex")]
        : [String(value)];
    const tables = "SELECT name FROM sqlite_master WHERE type = 'table'";
    const read = (table: string, all: object[]) => {
      rows[table] = all.length;
      for (const row of all) text.push(...Object.values(row).flatMap(plain));
    };
    const file = new Database(sqlitePath, { readonly: true });
    try {
      for (const { name } of file.query<{ name: string }, []>(tables).all())
        read(name, file.query<object, []>(`SELECT * FROM "${name}"`).all());
    } finally {
      file.close();
    }
    for (const { name } of await accounts.unsafe(tables))
      read(`accounts: ${name}`, await accounts.unsafe(`SELECT * FROM "${name}"`));
    for (const name of readdirSync(folder)) {
      const bytes = readFileSync(join(folder, name));
      text.push(bytes.toString("latin1"), bytes.toString("hex"));
    }
    return { rows, text: text.join("\n") };
  };
  const off = () => server.stop(true);
  const close = async () => {
    await off();
    await accounts.close();
    await ships.close();
    await store.close();
    rmSync(folder, { recursive: true, force: true });
  };
  return { api: `http://127.0.0.1:${server.port}`, close, kept, off };
}

/** Serves the built pages on a free port, with the Steed server behind them when api is set. */
export async function withSite<T>(
  api: boolean,
  run: (site: Site) => Promise<T>,
  sponsor?: Sponsor,
): Promise<T> {
  const { port } = await readBuild();
  const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const webPort = reserve.port;
  await reserve.stop(true);
  const origin = `http://localhost:${webPort}`;
  const server = api ? await steed(origin, port, sponsor) : undefined;
  const next = Bun.spawn(
    [
      ...[process.execPath, "--no-env-file", "--no-install", "--bun", "next", "start"],
      ...["-H", "127.0.0.1", "-p", String(webPort)],
    ],
    {
      cwd: web,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "production",
        NEXT_TELEMETRY_DISABLED: "1",
        STEED_API_ORIGIN: `http://127.0.0.1:${port}`,
      },
      stdout: "ignore",
      stderr: "pipe",
      stdin: "ignore",
    },
  );
  const complaints = new Response(next.stderr).text();
  let up = false;
  try {
    for (const until = Date.now() + 40_000; ; await Bun.sleep(100)) {
      assert(next.exitCode === null && Date.now() < until, "The built pages did not start");
      const response = await fetch(origin, { signal: AbortSignal.timeout(2000) }).catch(() => null);
      await response?.body?.cancel();
      if (response?.ok) break;
    }
    up = true;
    return await run({ origin, server });
  } finally {
    const died = next.exitCode !== null || next.signalCode !== null;
    next.kill("SIGTERM");
    const late = setTimeout(() => next.kill("SIGKILL"), 5000);
    await next.exited;
    clearTimeout(late);
    // Stopping the pages makes Bun complain too, so its words count only when the pages never came up or fell over.
    if (!up || died) console.error(await Promise.race([complaints, Bun.sleep(1000)]));
    await server?.close();
  }
}

// Started by itself it serves the last build for a person, with passkeys, until Ctrl-C.
if (import.meta.main) {
  const sponsor = await throwawaySponsor();
  await withSite(
    true,
    async ({ origin }) => {
      console.info(`Steed is at ${origin}. A passkey does not work at 127.0.0.1.`);
      console.info(
        "Ctrl-C stops it. Companies and orders made here are gone then. The money is on Testnet.",
      );
      await new Promise((stop) => {
        for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, stop);
      });
    },
    sponsor,
  );
}
