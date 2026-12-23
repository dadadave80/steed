import assert from "node:assert/strict";
import { copyFileSync, cpSync } from "node:fs";

assert.equal(process.env.STEED_ARCHIVE_ONLY, "1");
assert.equal(process.env.STEED_HOSTED, "1");
const app = ".next/standalone/apps/web";
cpSync("public", `${app}/public`, { recursive: true });
cpSync(".next/static", `${app}/.next/static`, { recursive: true });
copyFileSync("steed-source.tar.gz", `${app}/steed-source.tar.gz`);
copyFileSync("../../web.sh", ".next/standalone/web.sh");
