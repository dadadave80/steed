// What the earlier demos' pages need to know about private orders. The archive has these pages and no shipments, so
// this stands outside lib/ship.

// Which parts of private orders this build has. A part that is off changes what is offered and what is said, and
// nothing else: every order that was made keeps working.
export const ON = {
  /** A stop can sign with an address made for the order. off: no new one is made. */
  stops: false,
  /** The link that shows only the result. */
  result: false,
} as const;

export const PASSKEY_REMOVED = `${ON.stops ? "Orders that this passkey accepted as a stop can be signed only with it. Finish them first. " : ""}A device that you remove can still read the orders it opened.`;
