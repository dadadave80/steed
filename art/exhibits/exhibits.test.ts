import { expect, test } from "bun:test";

const assemblies = {
  dispatch: [
    "Dispatch aircraft",
    "Parcel",
    "Rotor 0",
    "Rotor 1",
    "Rotor 2",
    "Rotor 3",
    "Port of departure",
    "Flight path",
  ],
  disbursement: [
    "Disbursement",
    "Printer",
    "Thermal feed",
    "Output 01",
    "Output 02",
    "Output 03",
    "Output 04",
  ],
};

async function file(name: string) {
  const path = new URL("../../apps/web/public/exhibits/" + name, import.meta.url);
  return Buffer.from(await Bun.file(path).arrayBuffer());
}

for (const [slug, parts] of Object.entries(assemblies)) {
  test(slug + " has full-resolution, transparent WebP artwork", async () => {
    const bytes = await file(slug + ".webp");
    expect(bytes.toString("ascii", 0, 4)).toBe("RIFF");
    expect(bytes.readUInt32LE(4)).toBe(bytes.length - 8);
    expect(bytes.toString("ascii", 8, 16)).toBe("WEBPVP8X");
    expect(bytes[20]! & 0x10).toBe(0x10);
    expect(bytes.readUIntLE(24, 3) + 1).toBe(1920);
    expect(bytes.readUIntLE(27, 3) + 1).toBe(1440);
  });

  test(slug + " is a self-contained glTF assembly with usable inspection pivots", async () => {
    const bytes = await file(slug + ".glb");
    expect(bytes.toString("ascii", 0, 4)).toBe("glTF");
    expect(bytes.readUInt32LE(4)).toBe(2);
    expect(bytes.readUInt32LE(8)).toBe(bytes.length);
    expect(bytes.toString("ascii", 16, 20)).toBe("JSON");
    const stop = 20 + bytes.readUInt32LE(12);
    const model = JSON.parse(bytes.toString("utf8", 20, stop));
    expect(bytes.toString("ascii", stop + 4, stop + 8)).toBe("BIN\0");
    expect(bytes.readUInt32LE(stop)).toBe(bytes.length - stop - 8);
    expect(model.buffers).toHaveLength(1);
    expect(model.buffers[0].uri).toBeUndefined();
    expect(model.images ?? []).toHaveLength(0);
    expect(model.animations ?? []).toHaveLength(0);
    for (const name of parts) {
      const node = model.nodes.find((n: { name: string }) => n.name === name);
      expect(model.meshes[node.mesh].primitives.length).toBeGreaterThan(0);
    }
  });
}
