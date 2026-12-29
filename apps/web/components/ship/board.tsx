"use client";

import { moneyOf } from "@steed/sdk/shipment";
import type { Ledger, Shipment } from "@steed/sdk/shipment-wire";
import Link from "next/link";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  boardMoney,
  boxAt,
  capital,
  left,
  lockedNow,
  type Need,
  needsYou,
  number,
  plural,
  rowWords,
  totalOf,
} from "../../lib/ship/board";
import {
  type Books,
  pause,
  readBooks,
  returnedWords,
  sorryWords,
  staleWords,
  takeBack,
  useOffice,
  useOnline,
  usePolled,
} from "../../lib/ship/office";
import type { Seat } from "../../lib/ship/types";
import { clock, xlm } from "../../lib/ship/words";
import { Loading, SignedOut, SorryPage, Stale, useHeader } from "./office-parts";
import { StripMap } from "./strip-map";

export const needKey = (need: Pick<Need, "shipment" | "kind" | "position" | "waybill" | "href">) =>
  [need.shipment, need.kind, need.position, need.waybill ?? need.href].join("/");

/** Where the box is, as an address. Before the first pickup it waits at the first stop. */
function boxOf(shipment: Shipment) {
  const box = boxAt(shipment);
  const by = box ? (box.stop ? box.stop.company : box.trip.carrier) : shipment.stops[0]?.company;
  return by ? { with: by.address, since: box?.since ?? shipment.createdAt } : null;
}

function Money({ shipments, now }: { shipments: Shipment[]; now: number }) {
  const { money, back } = boardMoney(shipments, now);
  const parts: [string, string, bigint][] = [
    ["Locked", "Locked", money.locked],
    ["Carriers have", "Carriers", money.carriers],
    ["Back to you", "Returned", money.back],
  ];
  if (money.toLock > 0n) parts.unshift(["To lock", "To lock", money.toLock]);
  return (
    <dl className="sums">
      {parts.map(([label, phone, stroops], n) => (
        <div key={label}>
          <dt>
            {n > 0 && <span aria-hidden="true">+</span>}
            <span className="wide">{label}</span>
            <span className="slim">{phone}</span>
          </dt>
          <dd>{xlm(stroops)}</dd>
        </div>
      ))}
      <div className="sum">
        <dt>
          <span aria-hidden="true">=</span>
          <span className="heard">total</span>
        </dt>
        <dd>{xlm(totalOf(money))} XLM</dd>
      </div>
      {back > 0n && (
        <div className="can">
          <dt className="heard">Can come back now</dt>
          <dd>{xlm(back)} XLM can come back now.</dd>
        </div>
      )}
    </dl>
  );
}

export type BoardProps = {
  books: Books;
  me: Pick<Seat, "name">;
  /** The rows whose money is on its way back, by key. */
  busy: readonly string[];
  /** Why the last press on a row moved nothing, by key. */
  said: Record<string, string>;
  /** What the last press that landed did. Its row is gone. */
  done?: string;
  /** Said over the page when the last answer was missing or old. */
  stale?: string;
  onReturn(need: Need): void;
  onOlder?(): void;
  online?: boolean;
};

function By({ need, now, stale }: { need: Need; now: number; stale: boolean }) {
  if (need.kind === "refund")
    return (
      <p className="by">
        <b className="hot">Now</b>
        <span>The deadline has passed</span>
      </p>
    );
  if (need.by === null) return <p className="by none">No deadline</p>;
  const time = left(need.by, now);
  return (
    <p className="by">
      <b>By {clock(need.by)}</b>
      {/* With an old ledger time the time left would be a guess. */}
      {!stale && <span className={time.soon ? "hot" : undefined}>{time.words}</span>}
    </p>
  );
}

export function BoardView(props: BoardProps) {
  const { books, me, busy, said, done, stale, onReturn, onOlder, online = true } = props;
  const { shipments, ledger, carries } = books;
  const now = ledger.at ?? 0;
  const needs = needsYou(shipments, now);
  const old = !!stale;
  if (!shipments.length)
    return (
      <div className="office">
        {stale && <Stale>{stale}</Stale>}
        <div className="pagehead">
          <h1>No shipments yet.</h1>
        </div>
        <p className="you">
          Write an order, plan its trips, and lock each trip's money with your own key.
        </p>
        <p className="ways">
          <Link className="btn main" href="/orders/new">
            New order
          </Link>
          <Link href="/">or play Order 204 with eight companies in this browser</Link>
        </p>
        {carries > 0 && (
          <p className="you">
            You carry {plural(carries, "trip")}. <Link href="/work">Go to your work.</Link>
          </p>
        )}
      </div>
    );
  const things = `${capital(number(needs.length))} ${needs.length === 1 ? "thing needs" : "things need"} you.`;
  return (
    <div className="office">
      {stale && <Stale>{stale}</Stale>}
      <div className="pagehead">
        <div>
          <h1>{needs.length ? things : "Nothing needs you."}</h1>
          <p className="you">
            You are {me.name}, the shipper. {plural(shipments.length, "shipment")}.
            {ledger.at !== null && ` It is ${clock(ledger.at)} on the ledger.`}
          </p>
        </div>
        <Link className="btn" href="/orders/new">
          New order
        </Link>
      </div>
      <p className="did" role="status">
        {done}
      </p>
      <Money shipments={shipments} now={now} />
      {needs.length > 0 && (
        <>
          <h2 id="needs" className="part">
            Needs you
          </h2>
          <ol className="needs" aria-labelledby="needs">
            {needs.map((need, n) => {
              const key = needKey(need);
              const returning = busy.includes(key);
              const words = need.money ? `Returning ${xlm(need.money)} XLM` : "Returning";
              return (
                <li key={key}>
                  <div>
                    <p className="what">
                      Order {need.order}. {need.what}.
                    </p>
                    <p className="why">{need.why}</p>
                    <p className="said" role="status">
                      {said[key]}
                    </p>
                  </div>
                  <By need={need} now={now} stale={old} />
                  <div className="act">
                    {need.waybill ? (
                      <button
                        type="button"
                        className={n === 0 ? "btn main" : "btn"}
                        aria-disabled={returning || !online}
                        onClick={returning || !online ? undefined : () => onReturn(need)}
                      >
                        {returning ? words : need.action}
                      </button>
                    ) : (
                      <Link className={n === 0 ? "btn main" : "btn"} href={need.href}>
                        {need.action}
                      </Link>
                    )}
                    {need.andThen && (
                      <small>
                        Then{" "}
                        <Link href={`/shipments/${need.shipment}/plan#trip-${need.position}`}>
                          {need.andThen.charAt(0).toLowerCase() + need.andThen.slice(1)}
                        </Link>
                      </small>
                    )}
                    {!online && need.waybill && <small>Needs a connection</small>}
                  </div>
                </li>
              );
            })}
          </ol>
        </>
      )}
      <h2 id="all" className="part">
        Every shipment
      </h2>
      <ol className="rows" aria-labelledby="all">
        {shipments.map((shipment) => {
          const money = moneyOf(shipment.trips);
          const line = rowWords(shipment, now);
          const goods = shipment.goods[0];
          const cells: [string, bigint, boolean?][] = [
            ["Locked", money.locked],
            ["Carriers", money.carriers],
          ];
          if (!money.toLock || money.back) cells.unshift(["Back to you", money.back, money.back > 0n]);
          if (money.toLock) cells.unshift(["To lock", money.toLock]);
          return (
            <li key={shipment.id}>
              <p className="ord">
                <Link href={`/shipments/${shipment.id}`}>Order {shipment.number}</Link>
                {goods && (
                  <span>
                    {`${goods.quantity.toLocaleString("en-GB")} ${goods.unit}, ${goods.name}`}
                    {shipment.goods.length > 1 &&
                      `, and ${plural(shipment.goods.length - 1, "more line")}`}
                  </span>
                )}
                <span>to {shipment.stops.at(-1)?.name}</span>
              </p>
              <div>
                <StripMap mini stops={shipment.stops} trips={shipment.trips} box={boxOf(shipment)} />
                <p className="stand" data-tone={line.tone}>
                  {line.words}
                </p>
              </div>
              <dl className="cash">
                {cells.map(([label, stroops, hot]) => (
                  <div key={label} data-hot={hot || undefined}>
                    <dt>{label}</dt>
                    <dd>{xlm(stroops)}</dd>
                  </div>
                ))}
              </dl>
            </li>
          );
        })}
      </ol>
      {books.next && (
        <button type="button" className="link" onClick={onOlder}>
          Older shipments
        </button>
      )}
      {ledger.at !== null && (
        <p className="quiet">
          Amounts are XLM held by or paid from each shipment's waybills, read from Stellar at{" "}
          {clock(ledger.at)}.
        </p>
      )}
    </div>
  );
}

const oldWords = (ledger: Ledger, fault: unknown, who: string, online: boolean) => {
  if (!online)
    return `You are offline. Nothing is sent while you are.${ledger.at === null ? "" : ` This is what the page had at ${clock(ledger.at)}.`}`;
  if (fault) {
    const { head, line } = sorryWords(fault, who);
    return `${head} ${line}`.trim();
  }
  return ledger.stale ? staleWords(ledger) : undefined;
};

/** The shipper's board: what needs them, why, by when, and one press each. */
export function Board() {
  const office = useOffice();
  const online = useOnline();
  const [pages, setPages] = useState(1);
  const known = useRef(new Map());
  const read = useMemo(
    () => (office ? () => readBooks(office.api, office.me.signer.address, known.current, pages) : null),
    [office, pages],
  );
  const every = useCallback(
    (books?: Books) => pause(books?.shipments.flatMap((s) => s.trips) ?? []),
    [],
  );
  const { data, fault, reload } = usePolled(read, every);
  const [busy, setBusy] = useState<string[]>([]);
  const going = useRef(new Set<string>());
  const [said, setSaid] = useState<Record<string, string>>({});
  const [done, setDone] = useState<string>();
  useHeader(office, null, data?.ledger.stale);
  if (office === null) return <SignedOut />;
  if (!office || (!data && fault === undefined)) return <Loading />;
  if (!data) return <SorryPage fault={fault} who={office.me.name} online={online} onRetry={reload} />;

  async function giveBack(need: Need) {
    const key = needKey(need);
    const trip = data?.shipments
      .find((s) => s.id === need.shipment)
      ?.trips.find((t) => t.waybillId === need.waybill);
    // One press sends once, even when two come before the page is drawn again.
    if (!office || !need.waybill || !trip || going.current.has(key)) return;
    going.current.add(key);
    setBusy([...going.current]);
    const back = await takeBack(office.chain, office.me.signer, need.waybill).catch(() => ({
      answer: { kind: "failed", why: "other" } as const,
    }));
    const words = returnedWords(back, trip, office.me.name, lockedNow(trip));
    const over = back.answer.kind === "ok" || back.answer.kind === "over";
    setDone(over ? words : undefined);
    setSaid((last) => ({ ...last, [key]: over ? "" : words }));
    await reload();
    going.current.delete(key);
    setBusy([...going.current]);
  }
  return (
    <BoardView
      books={data}
      me={office.me}
      busy={busy}
      said={said}
      done={done}
      stale={oldWords(data.ledger, fault, office.me.name, online)}
      online={online}
      onReturn={giveBack}
      onOlder={() => setPages((n) => n + 1)}
    />
  );
}
