// Repack the frozen, uncompressed 3DEP GeoTIFF as a GPU-readable height grid.
// This parser intentionally accepts only the checked acquisition, not arbitrary TIFFs.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";

const dir = resolve(import.meta.dir, "..");
const source = await Bun.file(resolve(dir, "artifacts/local/relief.tif")).bytes();
assert.equal(
  Bun.SHA256.hash(source, "hex"),
  "8f7d6064ec32e344087a8c659a49f6a6458f0b0b3abb19c11d977b1737cb3946",
);
const data = new DataView(source.buffer, source.byteOffset, source.byteLength);
const width = 1200;
const height = 1080;
const tileSize = 128;
const offsets = 590;
assert.equal(data.getFloat64(1096 + 24, true), -122.51);
assert.equal(data.getFloat64(1096 + 32, true), 37.895);

function elevation(x: number, y: number) {
  const tile = Math.floor(y / tileSize) * 10 + Math.floor(x / tileSize);
  const start = data.getUint32(offsets + 4 * tile, true);
  if (!start) return 0; // The TIFF omits constant zero-valued tiles over water.
  const value = data.getFloat32(start + 4 * ((y % tileSize) * tileSize + (x % tileSize)), true);
  assert(value >= -20 && value <= 400);
  return Math.max(0, value);
}

// 8 bits of square-root elevation, 8 bits for the land mask. Each scanline
// uses PNG Sub filtering so the plateau of the bay compresses efficiently.
const scanlines = Buffer.alloc((width * 2 + 1) * height);
for (let y = 0; y < height; y++) {
  const row = y * (width * 2 + 1);
  scanlines[row] = 1;
  let lastValue = 0,
    lastAlpha = 0;
  for (let x = 0; x < width; x++) {
    const metres = elevation(x, y);
    const value = Math.round(Math.sqrt(metres) * 12);
    const alpha = metres >= 0.65 ? 255 : 0;
    scanlines[row + 2 * x + 1] = value - lastValue;
    scanlines[row + 2 * x + 2] = alpha - lastAlpha;
    lastValue = value;
    lastAlpha = alpha;
  }
}
function chunk(id: string, body: Buffer) {
  const part = Buffer.alloc(body.length + 12);
  part.writeUInt32BE(body.length, 0);
  part.write(id, 4, "ascii");
  body.copy(part, 8);
  part.writeUInt32BE(Bun.hash.crc32(part.subarray(4, -4)), part.length - 4);
  return part;
}
const header = Buffer.alloc(13);
header.writeUInt32BE(width);
header.writeUInt32BE(height, 4);
header[8] = 8;
header[9] = 4;
const encoded = Buffer.concat([
  Buffer.from("89504e470d0a1a0a", "hex"),
  chunk("IHDR", header),
  chunk("IDAT", deflateSync(scanlines, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);
await Bun.write(resolve(dir, "assets/relief.png"), encoded);
console.log("3DEP height texture", encoded.length, Bun.SHA256.hash(encoded, "hex"));
