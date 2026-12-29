/** What one thing may be at most. Characters, unless the name says bytes. */
export const SIZES = {
  bodyBytes: 16_384,
  orderBytes: 4_000,
  noteBytes: 500,
  trips: 6,
  attempts: 12,
  goods: 20,
  name: 60,
  place: 80,
  label: 60,
  reports: 24,
  reportsByOneStop: 4,
  log: 100,
} as const;
export const bytes = (text: string) => Buffer.byteLength(text, "utf8");
