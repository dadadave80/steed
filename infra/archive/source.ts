import assert from "node:assert/strict";
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const indexPath = "infra/archive/source-index.json";
const controls = [".dockerignore", ".vercelignore", "Dockerfile", "vercel.json"];
type Index = { files: string[]; controls: Record<string, string> };

// Vercel and Docker can withhold their own control files from COPY. Keep their
// exact public text in the same index so even those builds produce the full kit.
export function writeSourceIndex(root: string, files: string[]) {
  const index: Index = {
    files: [...files, indexPath].sort(),
    controls: Object.fromEntries(controls.map((name) => [name, readFileSync(join(root, name), "utf8")])),
  };
  writeFileSync(join(root, indexPath), `${JSON.stringify(index, null, 2)}\n`);
  return index.files;
}

// Fixed-size POSIX ustar headers for short ASCII file names. No uid, timestamp,
// machine name, archive paths or permissions are inherited from the filesystem.
function record(name: string, bytes: Buffer) {
  const header = Buffer.alloc(512);
  const octal = (n: number, width: number) => n.toString(8).padStart(width, "0");
  header.write(name, 0);
  header.write("0000644\0" + "0000000\0" + "0000000\0", 100);
  header.write(octal(bytes.length, 11), 124);
  header.write(octal(0, 11), 136);
  header.fill(32, 148, 156);
  header.write("0", 156);
  header.write("ustar\0", 257);
  header.write("00", 263);
  const sum = header.reduce((s, b) => s + b, 0);
  header.write(`${octal(sum, 6)}\0 `, 148);
  return [header, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)];
}

export function archiveSource(directory: string) {
  const root = realpathSync(directory);
  const index = join(root, indexPath);
  assert(realpathSync(index) === index && lstatSync(index).isFile());
  const { files, controls: embedded } = JSON.parse(readFileSync(index, "utf8")) as Index;
  assert.deepEqual(files, [...new Set(files)].sort());
  assert(files.includes(indexPath) && files.includes("bun.lock"));
  const chunks: Buffer[] = [];
  for (const name of files) {
    assert(name.length < 100 && /^[A-Za-z0-9./_[\]-]+$/.test(name), name);
    const hidden = [".dockerignore", ".vercelignore", ".bun-version"].includes(name);
    assert(
      hidden ||
        name.split("/").every((piece) => piece && !piece.startsWith(".") && piece !== "node_modules"),
      name,
    );
    assert(!/\.(?:tar|gz|sqlite|secret|pem|key|env|wtns|zkey|wasm)$/.test(name), name);
    const file = join(root, name);
    if (!existsSync(file) && controls.includes(name)) {
      chunks.push(...record(name, Buffer.from(embedded[name]!)));
      continue;
    }
    assert(lstatSync(file).isFile() && realpathSync(file) === file, name);
    chunks.push(...record(name, readFileSync(file)));
  }
  chunks.push(Buffer.alloc(1024));
  const compressed = gzipSync(Buffer.concat(chunks), { level: 9 });
  compressed.writeUInt32LE(0, 4);
  compressed[9] = 255; // No platform identifier in the gzip header.
  return compressed;
}
