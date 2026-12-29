import type { DeskProps, SlipProps } from "../../lib/ship/types";
import { xlm } from "../../lib/ship/words";
import { Ticket } from "./ticket";

/** Who you are, the one thing you can do now, and what the last press did. */
export function Slip({ who, action, small, done, busy, onPress }: SlipProps) {
  return (
    <section aria-label="What you can do">
      <p>{who}</p>
      <button type="button" aria-disabled={busy} onClick={busy ? undefined : onPress}>
        {action}
      </button>
      <p>{small}</p>
      <p role="status">{done}</p>
    </section>
  );
}

/** The money line, the trips and the slip. The amounts are movements in and out of the waybills, not balances. */
export function Desk({ money, trips, slip }: DeskProps) {
  const parts: [string, bigint][] = [
    ["Locked", money.locked],
    ["Carriers have", money.carriers],
  ];
  if (money.toLock === 0n || money.back > 0n) parts.unshift(["Back to shipper", money.back]);
  if (money.toLock > 0n) parts.unshift(["To lock", money.toLock]);
  const total = money.toLock + money.back + money.locked + money.carriers;
  const done = ["cold", "warm", "refunded"];
  const open = trips.find((trip) => trip.live && !done.includes(trip.status));
  return (
    <section aria-label="This shipment">
      <p>
        {parts.map(([label, stroops]) => `${label} ${xlm(stroops)}`).join(" + ")} ={" "}
        <strong>{xlm(total)} XLM</strong>
      </p>
      <ol>
        {trips.map((trip) => (
          <li key={`${trip.position}.${trip.attempt}`}>
            <Ticket trip={trip} folded={trip !== open} />
          </li>
        ))}
      </ol>
      <Slip {...slip} />
    </section>
  );
}
