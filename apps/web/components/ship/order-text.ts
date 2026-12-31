// The order file, as the browser writes it and as every screen reads it.
import type { Shipment } from "@steed/sdk/shipment-wire";
import { type Order, readOrder } from "../../lib/ship/agreed";
import { day, hours, num } from "../../lib/ship/words";

/** One exact text for one order. Its bytes are what the shipment's fingerprint covers. */
export const writeOrder = ({ number, goods, deliverTo, needBy, note }: Order) =>
  JSON.stringify({
    v: 1,
    number,
    goods: goods.map(({ name, quantity, unit }) => ({ name, quantity, unit })),
    deliverTo,
    needBy,
    note,
  });
/**
 * The goods a page shows. Where the order's text is given they are read from it, because that text is what the
 * shipment's fingerprint covers. Null when that text is no order. A carrier or a stop is given no text, and sees the
 * goods the server lists.
 */
export const goodsOf = (shipment: Pick<Shipment, "goods" | "orderFile">): Order["goods"] | null =>
  shipment.orderFile === undefined ? shipment.goods : (readOrder(shipment.orderFile)?.goods ?? null);
/** A name in the middle of a sentence. One that starts with two capitals, as HPV does, stays as it is. */
export const lower = (words: string) =>
  /^\p{Lu}(?!\p{Lu})/u.test(words) ? words.charAt(0).toLowerCase() + words.slice(1) : words;
export const goodsWords = (goods: Order["goods"]) =>
  goods.map((g) => `${num(g.quantity)} ${g.unit} of ${lower(g.name)}`).join(", ");
/** The shipper's note as a sentence, so that it does not run into the next one. */
export function noteLine(note: string) {
  // A number and its unit stay on one line.
  const kept = note.replace(/(?<=\d) (?=°)/g, "\u00a0");
  return kept && (/[.!?…]["')\]”’]*$/.test(kept) ? kept : `${kept}.`);
}
/** The order in two lines: what, and where to by when. A carrier or a stop sees the goods alone. */
export function orderLines(shipment: Pick<Shipment, "goods" | "orderFile">): string[] {
  const order = readOrder(shipment.orderFile);
  const listed = goodsOf(shipment);
  if (!listed) return ["This order cannot be read."];
  const goods = `${goodsWords(listed)}.`;
  if (!order) return [goods];
  const by = Date.parse(order.needBy) / 1000;
  return [
    [goods, noteLine(order.note)].filter(Boolean).join(" "),
    `To ${order.deliverTo}${Number.isFinite(by) ? `, by ${day(by)} ${hours(by)}` : ""}.`,
  ];
}
