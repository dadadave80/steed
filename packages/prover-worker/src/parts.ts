import { ProofError } from "@steed/prover/signals";

export function assetParts(file: string, size: number, hosted: boolean) {
  if (!Number.isSafeInteger(size) || size < 1 || size > 16_777_216)
    throw new ProofError("ARTIFACT_MISMATCH");
  const count = hosted ? Math.ceil(size / 4_194_304) : 1;
  const stride = Math.ceil(size / count);
  return Array.from({ length: count }, (_, index) => ({
    file: count === 1 ? file : file + ".part" + (index + 1),
    start: index * stride,
    length: Math.min(stride, size - index * stride),
  }));
}

/** Parts never carry their own trust material. The caller still authenticates the full release file. */
export async function fetchParts(
  file: string,
  size: number,
  hosted: boolean,
  read: (file: string, max: number) => Promise<Uint8Array<ArrayBuffer>>,
) {
  const parts = assetParts(file, size, hosted);
  if (parts.length === 1) return read(file, size);
  const output = new Uint8Array(size);
  await Promise.all(
    parts.map(async (part) => {
      const bytes = await read(part.file, part.length);
      if (bytes.length !== part.length) throw new ProofError("ARTIFACT_MISMATCH");
      output.set(bytes, part.start);
    }),
  );
  return output;
}
