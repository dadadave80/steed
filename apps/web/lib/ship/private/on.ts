// Which parts of private orders this build has. A part that is off changes what is offered and what is said, and
// nothing else: every order that was made keeps working.
export const ON = {
  /** A stop can sign with an address made for the order. off: no new one is made. */
  stops: false,
  /** The link that shows only the result. */
  result: false,
} as const;
