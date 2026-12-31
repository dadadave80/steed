import { expect, test } from "bun:test";
import { overclaims } from "./says";

test("a page may not claim more about an order than is true", () => {
  for (const words of [
    "This order is anonymous.",
    "Untraceable deliveries.",
    "Your note is end-to-end encrypted.",
    "A zero-knowledge proof hides your order.",
    "Nobody can see what you send.",
    "Only you can read it.",
    "As safe as your passkey.",
    "Hidden from everyone.",
    "No prices and no carriers.",
  ])
    expect(overclaims(words)).toHaveLength(1);
  // What is true of the proof, and the one sentence that may leave prices out because it says where they are.
  expect(overclaims("The zero-knowledge proof makes the paid answer follow from that record.")).toEqual(
    [],
  );
  expect(overclaims("No prices and no carriers. Both are public on Stellar.")).toEqual([]);
});
