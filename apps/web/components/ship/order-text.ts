// The order file, as the browser writes it and as every screen reads it.
import type { Shipment } from "@steed/sdk/shipment-wire";
import { day } from "../../lib/ship/board";
import { clock } from "../../lib/ship/words";

export type Order = {
  number: string;
  goods: { name: string; quantity: number; unit: string }[];
  deliverTo: string;
  needBy: string;
  note: string;
};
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
export function readOrder(file: string | undefined): Order | null {
  try {
    const { v, number, goods, deliverTo, needBy, note } = JSON.parse(file ?? "") as Order & {
      v: number;
    };
    const listed =
      Array.isArray(goods) &&
      goods.every(
        (g) =>
          typeof g?.name === "string" && typeof g.quantity === "number" && typeof g.unit === "string",
      );
    return v === 1 && listed ? { number, goods, deliverTo, needBy, note } : null;
  } catch {
    return null;
  }
}
/**
 * The goods a page shows. Where the order's text is given they are read from it, because that text is what the
 * shipment's fingerprint covers. Null when that text is no order. A carrier or a stop is given no text, and sees the
 * goods the server lists.
 */
export const goodsOf = (shipment: Pick<Shipment, "goods" | "orderFile">): Order["goods"] | null =>
  shipment.orderFile === undefined ? shipment.goods : (readOrder(shipment.orderFile)?.goods ?? null);
const lower = (words: string) => words.charAt(0).toLowerCase() + words.slice(1);
export const goodsWords = (goods: Order["goods"]) =>
  goods.map((g) => `${g.quantity.toLocaleString("en-GB")} ${g.unit} of ${lower(g.name)}`).join(", ");
/** The order in two lines: what, and where to by when. A carrier or a stop sees the goods alone. */
export function orderLines(shipment: Pick<Shipment, "goods" | "orderFile">): string[] {
  const order = readOrder(shipment.orderFile);
  const listed = goodsOf(shipment);
  if (!listed) return ["This order cannot be read."];
  const goods = `${goodsWords(listed)}.`;
  if (!order) return [goods];
  const by = Date.parse(order.needBy) / 1000;
  return [
    [goods, order.note].filter(Boolean).join(" "),
    `To ${order.deliverTo}${Number.isFinite(by) ? `, by ${day(by)} ${clock(by)}` : ""}.`,
  ];
}
