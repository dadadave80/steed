// The ways in which a word or a key can be written down. A search for a secret looks for every one of them.
export const utf8 = (text: string) => new TextEncoder().encode(text);
const url = (base64: string) => base64.replaceAll("+", "-").replaceAll("/", "_");
/** What bytes look like inside a longer base64 text: one shape for each place in a group of three they can start at. */
function inBase64(bytes: Uint8Array): string[] {
  return [0, 1, 2].flatMap((at) => {
    const text = Buffer.concat([Buffer.alloc(at), bytes])
      .toString("base64")
      .replace(/=+$/, "");
    // The first and the last character also hold bits of what stands beside it.
    const own = text.slice(at ? at + 1 : 0, bytes.length + at === 0 ? undefined : -1);
    return [own, url(own)];
  });
}
/** Every way in which a word or a key could be written down. */
export function shapes(secret: string): string[] {
  const isKey = /^[0-9a-f]{64}$/.test(secret);
  const all = [secret, ...inBase64(utf8(secret)), Buffer.from(secret).toString("hex")];
  if (isKey) all.push(...inBase64(Buffer.from(secret, "hex")), secret.toUpperCase());
  else all.push(JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret));
  return [...new Set(all)];
}
export const found = (secrets: ReadonlyMap<string, string>, where: string) =>
  [...secrets].filter(([, secret]) => shapes(secret).some((shape) => where.includes(shape)));
