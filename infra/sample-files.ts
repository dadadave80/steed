import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Reviewed public files shared by the archive and full web builds. Adding a file to
// the samples directory must never put it in an image without a deliberate review.
export const sampleHashes = {
  transfers: "6e060fd88fb441a2c725fb9ba0e17ae9eca3ecd4accdf97c75d51a3a3a92b943",
  clean: "627053549b1769a4b32048ca86bca040409c55c52b7f33c206ee5bc29c1f3273",
  delivery: "e82331637f46b3bbebf08aecdde5a54c43100a709a50b5f39f63ad7f196ceb47",
  deployment: "b50d5540df3b7a81ccde953ebfa17fc2e6b7623d7dcb07ead332ba0361061ffa",
  payments: "def1eca3d69e3559823e61ca9c250517bd21c14ea83a3ce3606a1413f1430933",
  "missing-handoff": "e37b9a66c955df8c9a973c43d5cfcd96def1294d7f962934c2d1c220b403b7dc",
  "partial-refund": "6931fb329fea81b7a262845f571a79aae53b8e894d84076440fefcdfa79a9f02",
  "unfiled-correction": "dee037e8fbefbda759ed1222813b6171c1b1116ca591dd7dc6af23712100c8f5",
};

export const sampleNames = Object.keys(sampleHashes).filter(
  (name) => name !== "deployment" && name !== "transfers",
);

export function verifySampleFiles(root: string) {
  for (const [name, expected] of Object.entries(sampleHashes)) {
    const file = readFileSync(join(root, `apps/web/lib/samples/${name}.json`));
    assert.equal(
      createHash("sha256").update(file).digest("hex"),
      expected,
      `Unreviewed public fixture: ${name}`,
    );
  }
}
