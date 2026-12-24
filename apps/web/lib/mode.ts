// Chosen at build time. An archive build has no API service or user session.
export const archiveOnly = process.env.NEXT_PUBLIC_STEED_ARCHIVE === "1";

/** Only the protected service image emits this marker. No workspace state is involved. */
export function protectedPreview() {
  return (
    !archiveOnly &&
    typeof document !== "undefined" &&
    document.documentElement.dataset.steedPreview === "1"
  );
}
