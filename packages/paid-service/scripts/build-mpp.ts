// Bun blocks prepare on Git dependencies. Build only the audited Charge exports with
// the workspace compiler. The pin covers filenames and bytes from 59a6c8d9d0e46db58bc2e3cdbbd2332fbf3756b1.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const root = realpathSync(join(import.meta.dir, "../node_modules/@stellar/mpp"));
const files = [
  "package.json",
  "tsconfig.json",
  ...readdirSync(join(root, "sdk/src"), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => "sdk/src/" + file)
    .sort(),
];
const hash = createHash("sha256");
for (const name of files) {
  hash
    .update(name)
    .update("\0")
    .update(readFileSync(join(root, name)))
    .update("\0");
}
const digest = hash.digest("hex");
if (digest !== "5975af8656ff259ff6ac0bb3b598ba868529e78b012a1c67c3eab9862977041c") {
  throw new Error("Unexpected Stellar MPP source, refusing to compile");
}

const src = join(root, "sdk/src");
const program = ts.createProgram(
  files
    .filter(
      (file) =>
        file.endsWith(".ts") &&
        !file.endsWith(".test.ts") &&
        !file.endsWith(".test-helpers.ts") &&
        (!file.includes("/channel/") || file === "sdk/src/channel/Methods.ts"),
    )
    .map((file) => join(root, file)),
  {
    rootDir: src,
    outDir: join(root, "dist"),
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: ["bun"],
    declaration: true,
    strict: true,
    skipLibCheck: true,
    isolatedModules: true,
    esModuleInterop: true,
    noImplicitReturns: true,
    forceConsistentCasingInFileNames: true,
    resolveJsonModule: true,
    noEmitOnError: true,
  },
);
const result = program.emit();
if (result.emitSkipped || result.diagnostics.length) {
  throw new Error(
    ts.formatDiagnostics(result.diagnostics, {
      getCurrentDirectory: ts.sys.getCurrentDirectory,
      getCanonicalFileName: (name) => name,
      getNewLine: () => "\n",
    }),
  );
}
