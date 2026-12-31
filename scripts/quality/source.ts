// SPDX-License-Identifier: GPL-3.0-only
// Run with bun --no-env-file scripts/quality/source.ts. Inspect committed objects only.
import { resolve } from "node:path";

const notices = [
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
  "LICENSES/Apache-2.0.txt",
  "LICENSES/GPL-3.0-only.txt",
  "LICENSES/Dependencies.txt",
  "LICENSES/DM-Sans.txt",
  "LICENSES/IBM-Plex-Mono.txt",
  "LICENSES/Mona-Sans.txt",
  "LICENSES/Newsreader.txt",
];
const limit = 100_000_000;
const machine =
  /(?:^|\/)(?:\.env(?!\.example$)(?:\..*|rc)?|\.steed|\.stellar|\.config\/(?:steed|stellar)|\.ssh|\.aws|\.gnupg|\.vercel|\.railway|\.kube|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.DS_Store|node_modules|\.next|\.cache|artifacts\/local|test-results|playwright-report|target|id_(?:rsa|ed25519|ecdsa)|(?:credentials|secrets?|journal|packet|service-account)\.json)(?:\/|$)/i;
const state =
  /\.(?:db|sqlite3?)(?:[-.].*)?$|\.(?:key|pem|pfx|p12|ppk|jks|keystore|secret|local|wtns|ptau|log|tsbuildinfo)$/i;
const tokens = [
  /\bS[A-D][A-Z2-7]{54}\b/,
  // @steed/provision exports a base64url packet beginning with {"credentials":{"version":1
  /\beyJjcmVkZW50aWFscyI6eyJ2ZXJzaW9uIjox[A-Za-z0-9_-]{200,}/,
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/,
  /\b(?:seed|STEED_DATABASE_KEY|STEED_WORKER_SECRET)["']?\s*[:=]\s*["']?[a-f0-9]{64}\b/i,
  /\b(?:STEED_TESTNET_CONFIG|STEED_GATEWAY_KEY|VERCEL_TOKEN|RAILWAY_TOKEN|AWS_SECRET_ACCESS_KEY|OPENAI_API_KEY)["']?\s*[:=]\s*["']?[A-Za-z0-9_+/-]{20,}/,
  /\b(?:gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{82}|npm_[A-Za-z0-9]{36}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35})\b/,
  /\b(?:sk-|(?:sk|rk)_(?:live|test)_|vcp_|vck_|sb_secret_|xox[baprs]-)[A-Za-z0-9_-]{24,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{20,}/,
  /\b(?:postgres(?:ql)?|rediss?|mongodb(?:\+srv)?):\/\/[^\s/:@]+:[A-Za-z0-9+._%=-]{16,}@/,
];
const home =
  /(?:^|[^A-Za-z0-9./_-]|file:\/\/)(?:\/(?:Users|home)\/[^/\s"']+|[a-z]:[\\/]+Users[\\/]+[^\\/\s"']+)/i;

type Git = (args: string[], input?: string) => Buffer;
const readObjects: Git = (args, input) => {
  const result = Bun.spawnSync(["git", "--git-dir=.git", "--no-replace-objects", ...args], {
    cwd: resolve(import.meta.dir, "../.."),
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: "",
    },
    stdin: input ? Buffer.from(input) : "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  if (result.exitCode !== 0) throw Error("Cannot read committed source");
  return result.stdout;
};

// Resolve links one component at a time. Normalizing '..' before expanding an
// intermediate symlink could hide a traversal outside the release.
function contained(path: string, target: string, links: Map<string, string>, tracked: Set<string>) {
  const parent = path.split("/").slice(0, -1);
  let hops = 0;
  function follow(value: string): boolean {
    if (++hops > 40 || !value || /^(?:[\\/]|[A-Za-z]:|~[\\/]|file:)/i.test(value)) return false;
    for (const part of value.split(/[\\/]/)) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (parent.pop() === undefined) return false;
        continue;
      }
      const link = links.get([...parent, part].join("/"));
      if (link === undefined) parent.push(part);
      else if (!follow(link)) return false;
    }
    return true;
  }
  return follow(target) && tracked.has(parent.join("/"));
}

export function checkSource(git: Git = readObjects) {
  const issues: string[] = [];
  const required = new Set(notices);
  const tracked = new Set([""]);
  const links = new Map<string, string>();
  const includes: { path: string; target: string; line: number }[] = [];
  function report(path: string, reason: string, line?: number) {
    const name = tokens.some((r) => r.test(path)) || /[^\w. /@+-]/.test(path) ? "[redacted path]" : path;
    issues.push(`${name}${line ? `:${line}` : ""} — ${reason}`);
  }
  function scan(path: string, text: string) {
    if (!links.has(path) && required.has(path) && text.trim()) required.delete(path);
    function line(at: number) {
      let n = 1;
      for (let i = 0; i < at; i++) if (text[i] === "\n") n++;
      return n;
    }
    for (const pattern of [...tokens, home]) {
      const found = pattern.exec(text);
      if (found)
        report(path, pattern === home ? "local home path" : "possible credential", line(found.index));
    }
    for (const match of text.matchAll(
      /\binclude(?:_(?:bytes|str))?\s*!?\s*\(?\s*(?:r#*)?["']([^"'\r\n]+)["']/g,
    )) {
      const target = match[1]!;
      // Circom resolves bare package imports from its compiler search path.
      if (/^(?:[.~/\\]|[a-z]:|file:)|[\\/]\.\.[\\/]/i.test(target) || match[0].includes("!"))
        includes.push({ path, target, line: line(match.index) });
    }
  }

  type Blob = { id: string; path: string; size: number; link: boolean };
  const batch: Blob[] = [];
  let bytes = 0;
  function flush() {
    if (!batch.length) return;
    const data = git(["cat-file", "--batch"], batch.map(({ id }) => `${id}\n`).join(""));
    let cursor = 0;
    for (const { id, path, size, link } of batch) {
      const start = cursor;
      const end = data.indexOf(10, start);
      cursor = end + 1 + size;
      if (end < 0 || data.toString("ascii", start, end) !== `${id} blob ${size}` || data[cursor] !== 10)
        throw Error("Incomplete object batch");
      // Include binary models and proof assets. ASCII signatures can occur after a NUL.
      const content = data.toString(link ? "utf8" : "latin1", end + 1, cursor);
      if (link) links.set(path, content);
      scan(path, content);
      cursor++;
    }
    batch.length = 0;
    bytes = 0;
  }

  const records = git(["ls-tree", "-rlz", "HEAD"]).toString().split("\0");
  if (records.pop() !== "") throw Error("Incomplete tree");
  for (const record of records) {
    const fields = /^(\d+) (\w+) ([a-f0-9]+) +(\d+|-)\t(.+)$/s.exec(record);
    const [, mode, type, id, length, path] = fields ?? [];
    if (!mode || !type || !id || !path) throw Error("Invalid tree record");
    if (tokens.some((r) => r.test(path))) report(path, "possible credential in path");
    const size = Number(length);
    if (machine.test(path) || state.test(path)) report(path, "sensitive or machine state");
    if (
      type !== "blob" ||
      !["100644", "100755", "120000"].includes(mode) ||
      !Number.isSafeInteger(size)
    ) {
      report(path, "unsupported tree entry");
      continue;
    }
    if (size > limit) {
      report(path, "over 100 MB");
      continue;
    }
    for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1))
      tracked.add(path.slice(0, i));
    tracked.add(path);
    if (batch.length >= 96 || bytes + size > 16_000_000) flush();
    batch.push({ id, path, size, link: mode === "120000" });
    bytes += size;
  }
  flush();
  for (const [path, target] of links)
    if (!contained(path, target, links, tracked)) report(path, "unsafe or missing symlink target");
  for (const { path, target, line } of includes)
    if (!contained(path, target, links, tracked)) report(path, "external or missing include", line);
  for (const path of required) report(path, "missing or empty notice");
  return { files: records.length, issues };
}

if (import.meta.main) {
  try {
    const { files, issues } = checkSource();
    console.log(`HEAD · ${files} tracked entries · ${issues.length} release issues`);
    for (const issue of issues) console.error(issue);
    if (issues.length) process.exitCode = 1;
  } catch {
    console.error("Source preflight could not read the complete HEAD tree.");
    process.exitCode = 1;
  }
}
