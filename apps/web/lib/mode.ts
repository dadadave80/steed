// Chosen at build time. An archive build has no API service or user session.
export const archiveOnly = process.env.NEXT_PUBLIC_STEED_ARCHIVE === "1";
