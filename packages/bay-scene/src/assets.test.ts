import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("both self-hosted map files match the attributed geographic extracts", async () => {
  const hashes = {
    "ortho.jpg": "96d5ea5c6fd246735af65631fd26ac420ffc790ae5df9e912dbc15fd44b66b6e",
    "relief.png": "3bcdf500ecc33e047d3db82fa751f84d874507c0cb2ea28e45750803929fbe94",
  };
  for (const [name, hash] of Object.entries(hashes)) {
    const file = Bun.file(resolve(import.meta.dir, "../assets", name));
    expect(Bun.SHA256.hash(await file.bytes(), "hex")).toEqual(hash);
  }
});
