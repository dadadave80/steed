// SPDX-License-Identifier: GPL-3.0-only
import { expect, test } from "bun:test";
import { checkSource } from "./source";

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

const directive = "include";

type Entry = { path: string; text?: string; mode?: string; size?: number };

// Simulate Git's binary protocols in memory. Never create private-looking files
// on disk or access a developer's working tree, index, ignored files or history.
function check(entries: Entry[], licenses = true) {
  const blobs = new Map<string, string>();
  const list = licenses ? entries.concat(notices.map((path) => ({ path, text: "License" }))) : entries;
  const tree = list
    .map(({ path, text = "", mode = "100644", size }, index) => {
      const id = index.toString(16).padStart(40, "0");
      const type = mode === "160000" ? "commit" : "blob";
      const length = type === "commit" ? "-" : (size ?? Buffer.byteLength(text));
      if (type === "blob" && size === undefined) blobs.set(id, `${id} blob ${length}\n${text}\n`);
      return `${mode} ${type} ${id}  ${length}\t${path}\0`;
    })
    .join("");
  return checkSource((args, input) => {
    if (!input) {
      expect(args).toEqual(["ls-tree", "-rlz", "HEAD"]);
      return Buffer.from(tree);
    }
    expect(args).toEqual(["cat-file", "--batch"]);
    return Buffer.from(
      input
        .trimEnd()
        .split("\n")
        .map((id) => {
          if (!blobs.has(id)) throw Error("Unexpected object requested");
          return blobs.get(id);
        })
        .join(""),
    );
  });
}

test("source · tracked notices, public keys, relative fixtures, examples and release assets are safe", () => {
  const entries = [
    { path: ".env.example", text: "STEED_DATABASE_KEY=changeme" },
    { path: "contracts/src/test.rs", text: `${directive}_bytes!("../fixtures/example.bin")` },
    { path: "contracts/fixtures/example.bin", text: "\0an example" },
    { path: "circuits/release/payments.zkey", text: "\0\n\u0001" },
    { path: "circuits/lib.circom", text: `${directive} "circomlib/circuits/helpers.circom";` },
    { path: "data.ts", text: `https://www.arcgis.com/home/item.html\nG${"A".repeat(55)}` },
    { path: "docs/license", mode: "120000", text: "../LICENSE" },
    ...Array.from({ length: 99 }, (_, i) => ({ path: `assets/example ${i}.txt` })),
  ];
  expect(check(entries)).toEqual({ files: entries.length + notices.length, issues: [] });
});

test("source · matching values, filenames and binary content never appear in diagnostics", () => {
  const seed = `S${"A".repeat(55)}`;
  const examples = [
    seed,
    `ghp_${"b".repeat(36)}`,
    `AKIA${"C".repeat(16)}`,
    `sk-proj-${"d".repeat(33)}`,
    ["-----BEGIN", "OPENSSH PRIVATE KEY-----"].join(" "),
    JSON.stringify({ seed: "f".repeat(64) }),
    Buffer.from(
      JSON.stringify({ credentials: { version: 1, networkId: "a".repeat(64), seed: "f".repeat(64) } }),
    ).toString("base64url"),
    `STEED_TESTNET_CONFIG=${"a".repeat(130)}`,
    `STEED_WORKER_SECRET=${"7".repeat(64)}`,
    `postgresql://db:${"z".repeat(30)}@server.example/db`,
  ];
  const { issues } = check([
    ...examples.map((token, i) => ({ path: `fixture-${i}.bin`, text: `\0\nx\n${token}\0` })),
    { path: `notes/${seed}.md` },
  ]);
  expect(issues).toHaveLength(examples.length + 1);
  for (const [i, value] of examples.entries()) {
    expect(issues).toContain(`fixture-${i}.bin:3 — possible credential`);
    expect(issues.join("\n")).not.toContain(value);
  }
  expect(issues).toContain("[redacted path] — possible credential in path");
});

test("source · reject local state even when empty, and inspect example files for credentials", () => {
  const names = [
    ".env",
    "nested/.env.local",
    ".steed/snapshot",
    ".stellar/identity/a.toml",
    ".config/steed/testnet/a",
    "journal.json",
    "ssh/id_ed25519",
    "local.sqlite-wal",
    "db.sqlite3-shm",
    "secrets.json",
    "app.pem",
    "private.key",
    "x.wtns",
    "artifacts/local/test",
    "apps/web/.vercel/project.json",
  ];
  const { issues } = check([
    ...names.map((path) => ({ path })),
    { path: ".env.example", text: `STEED_DATABASE_KEY=${"4".repeat(64)}` },
  ]);
  expect(issues).toHaveLength(names.length + 1);
  expect(issues).toContain(".env.example:1 — possible credential");
});

test("source · reject escaping, dangling, cyclic and chained symlinks without following them", () => {
  const paths = {
    "dir/top": "..",
    "dir/LICENSE": "../LICENSE",
    escape: "../source",
    absolute: "/outside",
    broken: "not-in-tree",
    indirect: "dir/top/../LICENSE",
    cycle: "cycle",
  };
  const { issues } = check(
    Object.entries(paths).map(([path, text]) => ({ path, text, mode: "120000" })),
  );
  expect(issues.map((s) => s.split(" ")[0])).toEqual([
    "escape",
    "absolute",
    "broken",
    "indirect",
    "cycle",
  ]);
});

test("source · private home paths and nonportable includes are reported by location", () => {
  const home = ["/", "Users", "/artist", "/work"].join("");
  const { issues } = check([
    {
      path: "code.rs",
      text: `${directive}_bytes!("/tmp/private.bin");\n${directive}_str!( r#"../private.txt"# );`,
    },
    { path: "guide.md", text: `Ok\nfile://${home}` },
    { path: "metadata", text: ["", "home", "artist", "work"].join("/") },
    { path: "windows", text: ["C:", "Users", "artist", "work"].join("\\\\") },
    { path: "circuit.circom", text: `${directive} "./missing.circom";` },
  ]);
  expect(issues).toHaveLength(6);
  expect(issues).toContain("code.rs:2 — external or missing include");
  expect(issues).toContain("guide.md:2 — local home path");
  expect(issues.join("\n")).not.toContain("artist");
});

test("source · require all regular nonempty licenses and never request oversized or external objects", () => {
  const { issues } = check(
    [
      { path: "LICENSE", text: "\n " },
      { path: "THIRD_PARTY_NOTICES.md", mode: "120000", text: "LICENSE" },
      { path: "huge", size: 100_000_001 },
      { path: "submodule", mode: "160000" },
    ],
    false,
  );
  expect(issues.filter((x) => x.endsWith("missing or empty notice"))).toHaveLength(9);
  expect(issues).toContain("huge — over 100 MB");
  expect(issues).toContain("submodule — unsupported tree entry");
});

test("source · a partial Git response fails the preflight without echoing it", () => {
  expect(() => checkSource(() => Buffer.from("bad record"))).toThrow("Incomplete tree");
  expect(() =>
    checkSource((_, input) => Buffer.from(input ? "unavailable\n" : "100644 blob abc 1\tREADME\0")),
  ).toThrow("Incomplete object batch");
});
