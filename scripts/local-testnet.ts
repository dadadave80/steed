import { createHash } from "node:crypto";

type Command = { cmd: string[]; cwd: string; env: NodeJS.ProcessEnv };
type Options = {
  api: Command;
  web: Command;
  profile: { apiPort: number; webPort: number; origin: string; writing: boolean };
  signal: AbortSignal;
  ready: () => void;
  timeoutMs?: number;
  graceMs?: number;
  request?: (url: string, init: RequestInit & { proxy: false }) => Promise<Response>;
};

/** Manage only the local Testnet pair. Standalone loopback and web commands remain independent. */
export async function serveLocalTestnet({
  api,
  web,
  profile,
  signal,
  ready,
  timeoutMs = 120_000,
  graceMs = 10_000,
  request = fetch,
}: Options) {
  if (signal.aborted) return;
  const pin = api.env.STEED_TESTNET_PIN;
  if (!pin || pin !== web.env.STEED_TESTNET_PIN) throw Error("Missing matching Testnet release pins");
  const children = new Set<Bun.Subprocess>();
  const stopped = Promise.withResolvers<void>();
  const shutdown = new AbortController();
  const cancel = () => stopped.resolve();
  const fail = (message: string) => stopped.reject(Error(message));
  signal.addEventListener("abort", cancel, { once: true });
  let stage = "loopback health and bind";
  const deadline = setTimeout(() => fail(`Timed out waiting for Testnet ${stage}`), timeoutMs);
  function watch(child: Bun.Subprocess, name: string) {
    children.add(child);
    void child.exited.then((code) => {
      children.delete(child);
      fail(`${name} exited ${code}. Check the Testnet configuration and local ports.`);
    });
  }

  try {
    const bound = Promise.withResolvers<void>();
    watch(
      Bun.spawn({
        ...api,
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
        ipc(message, child) {
          if (
            message?.type !== "steed-loopback-ready" ||
            message.pid !== child.pid ||
            message.port !== profile.apiPort ||
            message.origin !== profile.origin ||
            message.writing !== profile.writing ||
            message.pin !== pin
          )
            fail("Unexpected Testnet loopback acknowledgement");
          else bound.resolve();
        },
      }),
      "Steed loopback",
    );
    await Promise.race([bound.promise, stopped.promise]);
    if (signal.aborted) return;

    stage = "Next.js bind";
    const next = Bun.spawn({ ...web, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    watch(next, "Next.js");
    const listening = Promise.withResolvers<void>();
    let output = "";
    let announced = false;
    // The pinned Next CLI logs its URL and "Ready in" from its own listen callback,
    // before loading routes. Hold that output until the proxy has actually served our release.
    async function forward() {
      const decoder = new TextDecoder();
      for await (const chunk of next.stdout) {
        if (announced) process.stdout.write(chunk);
        else {
          output += decoder.decode(chunk, { stream: true });
          if (output.includes("Ready in ")) listening.resolve();
          if (output.length > 65_536) throw Error("Unexpected Next.js startup output");
        }
      }
    }
    void forward().catch(stopped.reject);
    await Promise.race([listening.promise, stopped.promise]);
    if (signal.aborted) return;

    stage = "web proxy";
    const verify = async () => {
      const response = await request(
        `http://127.0.0.1:${profile.webPort}/api/v1/public/deployments/current`,
        {
          redirect: "error",
          proxy: false,
          credentials: "omit",
          cache: "no-store",
          signal: shutdown.signal,
        },
      );
      if (
        response.status !== 200 ||
        createHash("sha256")
          .update(await response.text())
          .digest("hex") !== pin
      )
        throw Error("Local web proxy did not return the pinned Testnet deployment");
    };
    await Promise.race([verify(), stopped.promise]);
    if (signal.aborted) return;
    clearTimeout(deadline);
    announced = true;
    process.stdout.write(output);
    ready();
    await stopped.promise;
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", cancel);
    shutdown.abort();
    for (const child of children) child.kill("SIGTERM");
    const force = setTimeout(() => {
      for (const child of children) child.kill("SIGKILL");
    }, graceMs);
    await Promise.allSettled(Array.from(children, (p) => p.exited));
    clearTimeout(force);
  }
}
