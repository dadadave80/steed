import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// Run only an ephemeral cluster owned by this process. No TCP listener or application DB URL.
const postgres = Bun.which("postgres");
const roots = [process.argv[2], postgres && dirname(postgres), "/opt/homebrew/opt/postgresql@18/bin"];
const bin = roots.find(
  (root) => root && ["postgres", "initdb", "pg_isready"].every((name) => existsSync(join(root, name))),
);
if (!bin)
  throw new Error(
    "Pass the path to a PostgreSQL bin directory, e.g. bun infrastructure/services/test-postgres.ts /path/to/bin",
  );
const base = resolve(".steed");
mkdirSync(base, { mode: 0o700, recursive: true });
const dir = mkdtempSync(join(base, "steed-pg-"));
const data = join(dir, "data");
const socketArgs = ["-p", "55819"];
const user = "steed_test";
const env = { PATH: process.env.PATH, LANG: "C" };
async function run(bin: string) {
  const initialized = Bun.spawnSync(
    [
      join(bin, "initdb"),
      "-D",
      data,
      "--locale=C",
      "--encoding=UTF8",
      "--auth-local=trust",
      "--auth-host=reject",
      "--no-sync",
      "--username",
      user,
    ],
    { env },
  );
  if (!initialized.success) throw new Error(initialized.stderr.toString());
  const server = Bun.spawn(
    [
      join(bin, "postgres"),
      "-D",
      data,
      "-k",
      dir,
      "-h",
      "",
      ...socketArgs,
      "-c",
      "unix_socket_permissions=0700",
    ],
    { env, stderr: "inherit", stdout: "ignore" },
  );
  try {
    for (let i = 0; i < 100 && server.exitCode === null; i++) {
      const ready = Bun.spawnSync(
        [join(bin, "pg_isready"), "-h", dir, ...socketArgs, "-U", user, "-d", "postgres"],
        { env },
      );
      if (ready.success) {
        const tests = Bun.spawn(
          [
            process.execPath,
            "test",
            "packages/db",
            "packages/auth-service/test/startup.test.ts",
            "packages/auth-service/test/unsubmitted.test.ts",
            "apps/api/test/api.test.ts",
            "apps/worker/test/expired-claim.test.ts",
            "apps/worker/test/expired-close.test.ts",
            "apps/worker/test/lease.test.ts",
            "packages/paid-service/test/quarantine.test.ts",
          ],
          {
            env: { ...env, STEED_DISPOSABLE_PG_SOCKET: dir },
            stdout: "inherit",
            stderr: "inherit",
          },
        );
        return await tests.exited;
      }
      await Bun.sleep(100);
    }
    throw new Error("The private PostgreSQL test cluster did not start");
  } finally {
    if (server.exitCode === null) server.kill("SIGINT");
    await server.exited;
  }
}
try {
  process.exitCode = await run(bin);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
