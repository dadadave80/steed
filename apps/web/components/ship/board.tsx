"use client";

import type { Ledger, Shipment } from "@steed/sdk/shipment-wire";
import Link from "next/link";
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { isDemo, screenOf } from "../../lib/ship/acting";
import {
  boardMoney,
  capital,
  isGivenUp,
  left,
  liveTrips,
  type Need,
  needsYou,
  number,
  numberOf,
  plural,
  rowWords,
} from "../../lib/ship/board";
import { type Step, stepOf } from "../../lib/ship/next";
import {
  type Books,
  giveBack,
  pause,
  readBooks,
  sorryWords,
  staleWords,
  useOffice,
  useOnline,
  usePolled,
} from "../../lib/ship/office";
import { CLOSED } from "../../lib/ship/private/words";
import { SHIPMENT, START } from "../../lib/ship/sample";
import { setAside, stored, watchStore } from "../../lib/ship/store";
import { eachTurn } from "../../lib/ship/turn";
import type { Seat } from "../../lib/ship/types";
import { clock, day, hours, xlm } from "../../lib/ship/words";
import { useSetUp } from "./companies";
import { sharedPath, useStep } from "./company";
import { HEADLINE, holdFocus } from "./focus";
import { useFits } from "./live-map";
import { wayOf } from "./map-facts";
import { Loading, SignedOut, SorryPage, Stale, useHeader } from "./office-parts";
import { goodsWords } from "./order-text";
import { BESIDE, piece, ShipmentArt } from "./route-art";
import { useBalance } from "./sign-in";
import { Unbroken } from "./whole";

export const needKey = (need: Pick<Need, "shipment" | "kind" | "position" | "waybill" | "href">) =>
  [need.shipment, need.kind, need.position, need.waybill ?? need.href].join("/");

const nothing: readonly string[] = [];
const playsDemo = () => stored().companies.some((c) => c.seat !== 9);
/** An order whose words this browser cannot open. Nothing is written or drawn from it but what its trips say. */
const shut = (shipment: Shipment) => shipment.privacy === "closed";

/**
 * What is on the ledger, as one bar. A plan's money is not there yet, so it is named apart. balance: what a company that
 * has sent nothing yet holds.
 */
export function MoneyBar({
  shipments,
  now,
  balance,
}: {
  shipments: readonly Shipment[];
  now: number;
  balance?: bigint | null;
}) {
  const { money, back } = boardMoney(shipments, now);
  const all = money.carriers + money.back + money.locked;
  const parts: [string, string, bigint][] = [
    ["Paid to carriers", "paid", money.carriers],
    ["Back to you", "back", money.back],
    ["Locked", "locked", money.locked],
  ];
  return (
    <section className="money" aria-label="Money">
      <p>
        <span>Money</span>
        <span>
          {all ? `${xlm(all)} XLM in all` : balance ? `${xlm(balance)} test XLM` : "Nothing locked yet"}
        </span>
      </p>
      {/* What is not locked yet is left empty, so the line fills up trip by trip. */}
      <div className="track" aria-hidden="true">
        {parts.map(
          ([label, look, stroops]) =>
            stroops > 0n && (
              <i
                key={label}
                className={look}
                style={{ "--part": Number(stroops) / Number(all + money.toLock) } as CSSProperties}
              />
            ),
        )}
      </div>
      <dl>
        {parts.map(([label, , stroops]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{xlm(stroops)}</dd>
          </div>
        ))}
      </dl>
      {back > 0n && <p className="fine">{xlm(back)} XLM of it can come back now.</p>}
      {money.toLock > 0n && <p className="fine">{xlm(money.toLock)} XLM is planned and not locked.</p>}
    </section>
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
  /** What a press found when the money had gone to the carrier. Its row is gone too. */
  sorry?: string;
  /** Said over the page when the last answer was missing or old. */
  stale?: string;
  onReturn(need: Need): void;
  /** What the shipper has read or given up here. */
  aside?: readonly string[];
  onAside?(need: Need): void;
  onOlder?(): void;
  online?: boolean;
  /** Who is next when nothing needs the shipper, and the one button if there is one. */
  step?: Step | null;
  /** The own list of a demo carrier or stop. The board is the demo shipper's, so it has nothing of theirs. */
  list?: "/work" | "/arrivals";
  /** A second way in, for a company of the visitor's own that has nothing yet. */
  demo?: ReactNode;
  /** What that company holds, read from Stellar. null: Stellar did not answer, and undefined: not read. */
  balance?: bigint | null;
};

/** By when, and how long that is. With an old ledger time the time left would be a guess. */
function By({ need, now, stale }: { need: Need; now: number; stale: boolean }) {
  if (need.kind === "refund") return <b className="hot">The deadline has passed.</b>;
  if (need.by === null) return null;
  const time = left(need.by, now);
  return (
    <>
      By {clock(need.by, now)}
      {stale || !now ? "." : ", "}
      {!stale && now > 0 && <span className={time.soon ? "hot" : undefined}>{time.words}.</span>}
    </>
  );
}

/** Opens the demo beside a company of the person's own, or carries on with the one this browser began. */
function TryDemo({ online }: { online: boolean }) {
  const { state, stopped, begin } = useSetUp(false);
  const plays = useSyncExternalStore(watchStore, playsDemo, () => false);
  const working = state !== "idle";
  if (plays && !working)
    return (
      <Link className="link" href="/board?seat=1">
        Open the demo
      </Link>
    );
  return (
    <>
      <button
        type="button"
        className={working ? "press" : "link"}
        aria-disabled={!online || undefined}
        aria-busy={working || undefined}
        onClick={() => online && !working && void begin()}
      >
        {working && <i className="wait" aria-hidden="true" />}
        {working ? "Getting Testnet XLM" : "Try the demo"}
      </button>
      <p className="fine" role="status">
        {stopped ? (
          <>
            <b>{stopped[0]}</b> {stopped[1]}
          </>
        ) : working ? (
          "Eight new companies are being set up. This takes about 20 seconds. The plan opens by itself."
        ) : (
          "The demo plays Order 204 with eight companies that this browser makes. Yours stays as it is."
        )}
      </p>
    </>
  );
}

/** The trips of a shipment as pieces of line, in order. The words under them say the same. */
const Pieces = ({ shipment, now }: { shipment: Shipment; now: number }) => (
  <span className="pieces" aria-hidden="true">
    {liveTrips(shipment.trips).map((trip) => (
      <i key={trip.position} className={piece[wayOf(trip, now)]} />
    ))}
  </span>
);

export function BoardView(props: BoardProps) {
  const {
    books,
    me,
    busy,
    said,
    done,
    sorry,
    stale,
    onReturn,
    aside = nothing,
    onAside,
    onOlder,
    online = true,
    step,
    list,
    demo,
    balance,
  } = props;
  const beside = useFits(BESIDE);
  const { shipments, ledger, carries } = books;
  const now = ledger.at ?? 0;
  if (!shipments.length && list)
    return (
      <div className="calm">
        <div className="words alone">
          {stale && <Stale>{stale}</Stale>}
          <h1>{step?.line ?? "This is the shipper's board."}</h1>
          <p className="lead">
            You are {me.name}. {step && "This is the shipper's board. "}
            {list === "/work"
              ? "Your own trips are on your work list."
              : "The boxes that come to you are on your arrivals list."}
          </p>
          <div className="act">
            {step?.press && (
              <Link className="press main" href={step.press.href}>
                {step.press.label}
              </Link>
            )}
            <Link className={step?.press ? "press" : "press main"} href={list}>
              Go to your {list.slice(1)}
            </Link>
          </div>
        </div>
      </div>
    );
  if (!shipments.length) {
    const art = <ShipmentArt shipment={SHIPMENT} now={START} example />;
    return (
      <div className="calm">
        <div className="words">
          {stale && <Stale>{stale}</Stale>}
          <p className="role">{demo ? "Your company is ready." : `You are ${me.name}.`}</p>
          <h1>{step?.line ?? "Send your first order."}</h1>
          <p className="lead">
            {balance ? `You have ${xlm(balance)} test XLM. ` : ""}Write what you send, and who carries
            it.
          </p>
          <p className="fine under">
            {balance === 0n && "This company has no test XLM yet, and a lock needs some. "}
            Each carrier and each stop accepts by its own link. Then you lock each trip's money with your
            own key.
          </p>
          <div className="act">
            {step?.press && (
              <Link className="press main" href={step.press.href}>
                {step.press.label}
              </Link>
            )}
            {/* One main button a screen: with a next step before it, an order of one's own is the second way. */}
            <Link className={step?.press ? "press" : "press main"} href="/orders/new">
              Write an order
            </Link>
            {!step && demo}
          </div>
          {carries > 0 && (
            <p className="note">
              You carry {plural(carries, "trip")}. <Link href="/work">Go to Carrying.</Link>
            </p>
          )}
          <MoneyBar shipments={[]} now={now} balance={balance} />
          {beside === false && <div className="art">{art}</div>}
          <div className="part">
            <h2>Shipments</h2>
          </div>
          <p className="fine none-yet">
            Nothing here yet. Orders you send and trips you carry will be listed here.
          </p>
        </div>
        {beside !== false && <div className="art">{art}</div>}
      </div>
    );
  }
  // Of a closed order only its money can be asked for. Everything else needs words that cannot be read here.
  const closedIds = new Set(shipments.filter(shut).map((s) => s.id));
  const [first, ...others] = needsYou(shipments, now)
    .filter((need) => need.kind === "refund" || !closedIds.has(need.shipment))
    .filter((need) => !need.aside || !aside.includes(need.aside))
    .map((need) => (closedIds.has(need.shipment) ? { ...need, order: "", andThen: null } : need));
  const drawn = shipments.filter((s) => !shut(s));
  const shown = drawn.find((s) => s.id === first?.shipment) ?? drawn[0];
  const art = shown && <ShipmentArt key={shown.id} shipment={shown} now={now} />;
  const press = (need: Need, main: boolean) => {
    const look = main ? "press main" : "press short";
    const returning = busy.includes(needKey(need));
    if (!need.waybill)
      return (
        <Link
          className={look}
          href={need.href}
          onClick={need.kind === "report" && onAside ? () => onAside(need) : undefined}
        >
          {need.action}
        </Link>
      );
    return (
      <button
        type="button"
        className={look}
        aria-disabled={returning || !online || undefined}
        aria-busy={returning || undefined}
        onClick={returning || !online ? undefined : () => onReturn(need)}
      >
        {returning && <i className="wait" aria-hidden="true" />}
        {returning ? `Returning${need.money ? ` ${xlm(need.money)} XLM` : ""}` : need.action}
      </button>
    );
  };
  const after = (need: Need) =>
    need.andThen ? (
      <Link className="link" href={`/shipments/${need.shipment}/plan#trip-${need.position}`}>
        {need.andThen}
      </Link>
    ) : (
      // Reading a report takes it off by itself.
      need.aside &&
      need.kind !== "report" &&
      onAside && (
        <button
          type="button"
          className="link"
          aria-label={`${need.kind === "again" ? "Give it up" : "Set it aside"}. Order ${need.order}, ${need.what}`}
          onClick={() => onAside(need)}
        >
          {need.kind === "again" ? "Give it up" : "Set it aside"}
        </button>
      )
    );
  const write = !first && !step;
  return (
    <div className="calm">
      <div className={art ? "words" : "words alone"}>
        {stale && <Stale>{stale}</Stale>}
        <p className="role">
          You are <b>{me.name}</b>, the shipper.
          {ledger.at !== null && ` It is ${hours(ledger.at)} on the ledger.`}
        </p>
        <h1>
          <Unbroken>{first ? `${first.what}.` : (step?.line ?? "Nothing needs you now.")}</Unbroken>
        </h1>
        {first && (
          <p className="lead">
            {first.order && `Order ${first.order}. `}
            {first.why} <By need={first} now={now} stale={!!stale} />
          </p>
        )}
        <div className="act">
          <p className="said done" role="status">
            {done}
          </p>
          <p className="said" role="status">
            {sorry}
          </p>
          {first && press(first, true)}
          {first && after(first)}
          {first && (
            <p className="said" role="status">
              {said[needKey(first)]}
            </p>
          )}
          {!first && step?.press && (
            <Link className="press main" href={step.press.href}>
              {step.press.label}
            </Link>
          )}
          {write && (
            <Link className="press main" href="/orders/new">
              Write an order
            </Link>
          )}
          {!first && step?.more && (
            <Link className="link" href={step.more.href}>
              {step.more.label}
            </Link>
          )}
          {first?.waybill && !online && <p className="fine">Needs a connection</p>}
        </div>
        <MoneyBar shipments={shipments} now={now} />
        {beside === false && art && <div className="art">{art}</div>}
        {others.length > 0 && (
          <>
            <div className="part">
              <h2 id="needs">
                {capital(number(others.length))} more{" "}
                {others.length === 1 ? "thing needs" : "things need"} you
              </h2>
            </div>
            <ol className="list needs" aria-labelledby="needs">
              {others.map((need) => (
                <li key={needKey(need)}>
                  <div>
                    <p className="what">
                      {need.order && `Order ${need.order}. `}
                      {need.what}.
                    </p>
                    <p className="fine">
                      {need.why} <By need={need} now={now} stale={!!stale} />
                    </p>
                    {after(need)}
                  </div>
                  {press(need, false)}
                  <p className="said" role="status">
                    {said[needKey(need)]}
                  </p>
                </li>
              ))}
            </ol>
          </>
        )}
        <div className="part">
          <h2 id="all">{plural(shipments.length, "shipment")}</h2>
          {!write && step?.press?.href !== "/orders/new" && (
            <Link className="link" href="/orders/new">
              Write an order
            </Link>
          )}
        </div>
        <ol className="list rows" aria-labelledby="all">
          {shipments.map((shipment) => {
            const goods = shipment.goods[0];
            if (shut(shipment))
              return (
                <li key={shipment.id}>
                  <Link href={`/shipments/${shipment.id}`}>{CLOSED.head}</Link>
                  <Pieces shipment={shipment} now={now} />
                  <p className="fine">{day(shipment.createdAt)}</p>
                  <p className="fine">{rowWords(shipment, now).words}</p>
                </li>
              );
            return (
              <li key={shipment.id}>
                <Link href={`/shipments/${shipment.id}`}>Order {numberOf(shipment)}</Link>
                <Pieces shipment={shipment} now={now} />
                <p className="fine">
                  {goods && goodsWords([goods])}
                  {shipment.goods.length > 1 &&
                    `, and ${plural(shipment.goods.length - 1, "more line")}`}{" "}
                  to {shipment.stops.at(-1)?.name}
                </p>
                <p className="fine">{rowWords(shipment, now).words}</p>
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
          <p className="fine test-money">Money is read from Stellar at {hours(ledger.at)}.</p>
        )}
      </div>
      {beside !== false && art && <div className="art">{art}</div>}
    </div>
  );
}

const oldWords = (ledger: Ledger, fault: unknown, who: string, online: boolean) => {
  if (!online)
    return `You are offline. Nothing is sent while you are.${ledger.at === null ? "" : ` This is what the page had at ${hours(ledger.at)}.`}`;
  if (fault) {
    const { head, line } = sorryWords(fault, who);
    return `${head} ${line}`.trim();
  }
  return ledger.stale ? staleWords(ledger) : undefined;
};

/** The shipper's board: what needs them, why, by when, and one press each. */
export const Board = eachTurn(function Board() {
  const office = useOffice();
  const online = useOnline();
  const [pages, setPages] = useState(1);
  const known = useRef(new Map());
  const read = useMemo(
    () => (office ? () => readBooks(office.api, office.me.signer.address, known.current, pages) : null),
    [office, pages],
  );
  const every = useCallback(
    (books?: Books) =>
      pause(books?.shipments.flatMap((s) => s.trips) ?? [], books?.ledger.at ?? undefined),
    [],
  );
  const { data, fault, reload } = usePolled(read, every);
  const [busy, setBusy] = useState<string[]>([]);
  const [said, setSaid] = useState<Record<string, string>>({});
  const [done, setDone] = useState<string>();
  const [sorry, setSorry] = useState<string>();
  useHeader(office, null, data?.ledger.stale);
  // The link a stranger reads is made only for a shipment that has ended.
  const me = office?.me.signer.address ?? "";
  const seats = office?.seats;
  const aside = useSyncExternalStore(
    watchStore,
    () => stored().aside,
    () => nothing,
  );
  // What the shipper gave up waits for nobody.
  const open = data?.shipments.filter((s) => !shut(s) && !isGivenUp(s, aside));
  const plain = open && seats ? stepOf(open, data?.ledger.at ?? 0, me, seats) : null;
  const ended = plain && !plain.next.who ? plain.shipment : null;
  const endedAt = ended && `${ended.id}/${ended.updatedAt}`;
  const [shared, setShared] = useState<{ at: string; path: string | null }>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: the shipment is read again only when it changed
  useEffect(() => {
    let gone = false;
    if (ended && endedAt)
      sharedPath(ended).then(
        (path) => gone || setShared({ at: endedAt, path }),
        () => {},
      );
    return () => {
      gone = true;
    };
  }, [endedAt]);
  const own =
    open && seats
      ? stepOf(open, data?.ledger.at ?? 0, me, seats, () =>
          shared?.at === endedAt ? shared.path : null,
        )
      : null;
  // A carrier or a stop of the demo ships nothing itself. Its board still says what is next in the demo.
  const others = useStep(data && !data.shipments.length ? seats : undefined, office?.me);
  // The end of a person's own order leads to the next one. The demo's leads to the page that a stranger reads.
  const ends = own && !own.next.who && office && !isDemo(office.me);
  const step = ends
    ? { ...own, press: { label: "Write the next order", href: "/orders/new" }, more: own.press }
    : (own ?? others);
  const read9 = useBalance();
  const first = office?.me.n === 9 && !!data && !data.shipments.length;
  const [balance, setBalance] = useState<bigint | null>();
  useEffect(() => {
    let gone = false;
    if (first)
      read9().then(
        (found) => gone || setBalance(found),
        () => {},
      );
    return () => {
      gone = true;
    };
  }, [first, read9]);
  if (office === null) return <SignedOut />;
  if (!office || (!data && fault === undefined)) return <Loading />;
  if (!data) return <SorryPage fault={fault} who={office.me.name} online={online} onRetry={reload} />;

  async function back(need: Need) {
    const key = needKey(need);
    const shipment = data?.shipments.find((s) => s.id === need.shipment);
    const trip = shipment?.trips.find((t) => t.waybillId === need.waybill);
    const press = office && shipment && trip ? giveBack(office, need.shipment, shipment, trip) : null;
    if (!press) return;
    setBusy((last) => [...last, key]);
    const now = await press;
    setDone(now.back ? now.words : undefined);
    setSorry(now.over && !now.back ? now.words : undefined);
    setSaid((last) => ({ ...last, [key]: now.over ? "" : now.words }));
    await reload();
    setBusy((last) => last.filter((k) => k !== key));
  }
  function setNeedAside(need: Need) {
    if (!need.aside) return;
    const kept = setAside(need.aside);
    // The report's own page opens now.
    if (need.kind === "report") return;
    setDone(
      kept
        ? `${need.kind === "again" ? "Given up" : "Set aside"}. Order ${need.order} stays in the list below.`
        : "This browser could not keep that, so it stays here.",
    );
    // The button goes with what it said, and it had the focus.
    holdFocus(HEADLINE);
  }
  const list = isDemo(office.me) ? screenOf(office.me) : "/board";
  return (
    <BoardView
      books={data}
      me={office.me}
      busy={busy}
      said={said}
      done={done}
      sorry={sorry}
      stale={oldWords(data.ledger, fault, office.me.name, online)}
      online={online}
      onReturn={back}
      aside={aside}
      onAside={setNeedAside}
      onOlder={() => setPages((n) => n + 1)}
      step={step}
      list={list === "/board" ? undefined : list}
      demo={office.me.n === 9 && <TryDemo online={online} />}
      balance={balance}
    />
  );
});
