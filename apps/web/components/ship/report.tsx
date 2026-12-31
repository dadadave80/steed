"use client";

import "./calm.css";
import "./stops.css";
import { moneyOf, parseReport } from "@steed/sdk/shipment";
import type { Report, Shipment, Trip } from "@steed/sdk/shipment-wire";
import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useState } from "react";
import { goTo, isDemo } from "../../lib/ship/acting";
import { refusalOf } from "../../lib/ship/board";
import { REPORT_READERS } from "../../lib/ship/private/words";
import {
  type Asked,
  answered,
  clockFault,
  draftReport,
  fileReport,
  onLedger,
  unsavedWords,
} from "../../lib/ship/report";
import { eachTurn } from "../../lib/ship/turn";
import { usePlay } from "../../lib/ship/types";
import { answerWords, clock, num, xlm } from "../../lib/ship/words";
import {
  called,
  counted,
  Fault,
  Loading,
  NoCompany,
  reportQuery,
  Standing,
  shortName,
  single,
  tripsNow,
  useOnline,
  useSeatHeader,
  useSeen,
  useTrip,
  whoYouAre,
} from "./company";
import { MoneyLine, useWait } from "./desk";
import { Act, Chart, Role } from "./journey";
import { ClosedHere } from "./office-parts";
import { SignForm } from "./sign";

const NO_MONEY = "This report moves no money.";
const copy = ({ text, signature, note }: Report) =>
  `data:application/json,${encodeURIComponent(JSON.stringify({ text, signature, note }))}`;

/** Two reports differ when they count or judge the box differently. */
function differ(mine: Report[]) {
  const said = mine.map((r) => {
    const fields = parseReport(r.text);
    return `${fields?.counted} ${fields?.condition} ${fields?.note}`;
  });
  return new Set(said).size > 1;
}

/**
 * What the form holds before a word is typed. A stop that refuses the box has not taken it, so it counts none. Any
 * other report is about a problem, and only the person can say which.
 */
export const firstEntry = (refused: boolean): Asked => ({
  how: refused ? "refused" : null,
  counted: refused ? 0 : Number.NaN,
  note: "",
});

/** The last report, if it tells of a problem. A clean count is no reason to say that a problem was reported. */
function problemIn(mine: Report[], expected: number) {
  const last = mine.at(-1);
  const fields = last && parseReport(last.text);
  return fields && (fields.condition !== "intact" || fields.counted < expected) ? last : undefined;
}

/** After the report: what was said, who has the box now, what can still happen to the money, and a copy to keep. */
export function ReportDone({
  trip,
  now,
  report,
  refused,
  shipper,
  mine,
  privacy,
  children,
  onMore,
}: {
  trip: Trip;
  now: number;
  /** The report that was saved last. */
  report: Report;
  /** It refuses the box, and nobody has signed for the box since. */
  refused: boolean;
  shipper: string;
  mine: Report[];
  /** A private order's report is read by fewer. */
  privacy?: Shipment["privacy"];
  children?: ReactNode;
  onMore(): void;
}) {
  const [pickup, delivery, bonus] = [trip.terms.pickupFee, trip.terms.deliveryFee, trip.terms.bonus].map(
    BigInt,
  ) as [bigint, bigint, bigint];
  const carrier = called(trip.carrier, "The carrier");
  const { deliverBy } = trip.terms;
  const late = now >= deliverBy;
  const back = trip.status === "refunded";
  return (
    <>
      <section className="say" aria-label="The report">
        {children}
        <h1>{refused ? "You refused the box." : "Your report is saved."}</h1>
        <p className="lead">
          {refused ? `Your report is signed, and ${shipper} can read it.` : `${shipper} can read it.`}
        </p>
        {report.note && <p className="aside">Your note: {report.note}</p>}
      </section>
      {refused && (
        <section className="after">
          <h2>What happens now</h2>
          <dl className="lines">
            <div>
              <dt>The box</dt>
              <dd>
                {carrier} still has it. Steed does not order it back, so agree that with them. {carrier}{" "}
                keeps its {xlm(pickup)} for the pickup.
              </dd>
            </div>
            {!late && !back && (
              <div>
                <dt>Until {clock(deliverBy, now)}</dt>
                <dd>
                  You can still sign for it. That pays {carrier} {xlm(delivery)} XLM.
                </dd>
              </div>
            )}
            <div>
              <dt>{back ? "The money" : late ? "Now" : "After it"}</dt>
              <dd>
                {back
                  ? `${xlm(delivery + bonus)} XLM went back to ${shipper}.`
                  : `${xlm(delivery + bonus)} XLM can go back to ${shipper}, and to nobody else.`}
              </dd>
            </div>
          </dl>
        </section>
      )}
      <section className="does">
        <p>{NO_MONEY}</p>
        <p>
          {privacy
            ? REPORT_READERS
            : "The companies on this trip can see it too. So can anyone with the shipment link. You cannot take it back."}
        </p>
        {mine.length > 1 && (
          <p>
            You have filed {num(mine.length)} reports on this trip.
            {differ(mine) ? " They say different things." : ""}
          </p>
        )}
        <p className="ways">
          <a className="link" href={copy(report)} download={`steed-report-trip-${trip.position}.json`}>
            Save a copy
          </a>
          <button type="button" className="link" onClick={onMore}>
            Add another report
          </button>
        </p>
        <p>A saved copy checks without Steed.</p>
      </section>
    </>
  );
}

export function ReportView({
  trip,
  now,
  carrier,
  shipper,
  expected,
  unit,
  entry,
  text,
  message,
  privacy,
  onChange,
  children,
}: {
  trip: Trip;
  /** The last closed ledger's time. */
  now: number;
  carrier: string;
  shipper: string;
  expected: number;
  unit: string;
  entry: Asked;
  /** The ten lines as they will be signed, or what is missing before there are any. */
  text: string;
  message: string;
  privacy?: Shipment["privacy"];
  onChange(entry: Asked): void;
  /** Who reports, over the headline. */
  children?: ReactNode;
}) {
  const line = useSeen(message);
  const pickup = BigInt(trip.terms.pickupFee);
  return (
    <>
      <section className="say" aria-label="The report">
        {children}
        <h1>
          {entry.how === "refused" ? "Refuse the box?" : `Report a problem with trip ${trip.position}.`}
        </h1>
        <div role="status">
          {message && (
            <p className="saved" ref={line}>
              {message}
            </p>
          )}
        </div>
      </section>
      <SignForm
        expected={expected}
        unit={unit}
        entry={entry}
        refusal
        privacy={privacy}
        onChange={onChange}
      />
      <section className="does">
        {entry.how === "refused" && trip.status === "moving" && (
          <p className="refuse">
            You sign a report, not a delivery. {carrier} keeps its {xlm(pickup)} for the pickup. The
            other {xlm(BigInt(trip.terms.deliveryFee) + BigInt(trip.terms.bonus))} stays locked until{" "}
            {clock(trip.terms.deliverBy, now)}, then can go back to {shipper}.
          </p>
        )}
        <h2>Exactly what you will sign</h2>
        {trip.waybillId ? (
          <pre>{text}</pre>
        ) : (
          <p className="refuse">There is nothing to report on yet. This trip has no waybill.</p>
        )}
        <ul>
          <li>{NO_MONEY}</li>
          <li>Nobody else can change a word of it. You cannot take it back, but you can add another.</li>
          <li>The time on it is your own clock. No ledger confirms it.</li>
        </ul>
      </section>
    </>
  );
}

export const ReportScreen = eachTurn(function ReportScreen({
  id,
  position,
}: {
  id: string;
  position: number;
}) {
  const [query, setQuery] = useState<ReturnType<typeof reportQuery>>();
  const { session, data, fault, reload } = useTrip(id, position, query?.roles);
  const play = usePlay(id);
  const online = useOnline();
  const router = useRouter();
  const [entry, setEntry] = useState<Asked | null>(null);
  /** The report that was saved from this page last. The next read may not have it yet. */
  const [filed, setFiled] = useState<Report>();
  /** Another report is asked for, so the form is back. */
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [once] = useState(single);
  const [message, setMessage] = useState("");
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const wait = useWait(busy, data?.seat ?? null, data?.shipment.trips ?? [], NO_MONEY);
  useEffect(() => {
    setQuery(reportQuery(location.search));
    const timer = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);

  useSeatHeader(session, data?.seat ?? session?.me, data?.shipment);

  if (session === null) return <NoCompany session={session} />;
  if (!session || !data)
    return fault ? (
      <Fault fault={fault} name={session?.me?.name ?? "you"} onRetry={reload} />
    ) : (
      <Loading />
    );
  const { seat, shipment, trip } = data;
  if (shipment.privacy === "closed") return <ClosedHere shipment={shipment} seat={seat.n} />;
  const { total, unit } = counted(shipment);
  const form = entry ?? firstEntry(!!query?.refused && !more);
  const address = seat.signer.address;
  const answer = answered(form);
  const text = answer
    ? draftReport({ trip, stop: address, expected: total, entry: answer, time: now })
    : form.how
      ? "Enter the count."
      : "Say how the box is, and enter the count.";
  const reports =
    filed && !shipment.reports.some((r) => r.id === filed.id)
      ? [...shipment.reports, filed]
      : shipment.reports;
  const mine = reports.filter((r) => r.waybillId === trip.waybillId && r.signer.address === address);
  const trips = tripsNow(play.shipment, shipment);
  const ready = !!answer && !!trip.waybillId && online;
  const at = shipment.ledger.at ?? 0;
  const shipper = called(shipment.shipper, "The shipper");
  const report = more ? undefined : filed ? mine.at(-1) : problemIn(mine, total);
  if (report) {
    const refused = refusalOf(reports, trip)?.id === report.id;
    const sign = `/shipments/${id}/trips/${position}/sign?seat=${seat.n}`;
    // In the demo this browser holds the shipper too, and the shipper is the one who can do something next.
    const demo =
      isDemo(seat) && session.seats.find((s) => s.signer.address === shipment.shipper.address);
    return (
      <div className="journey signing">
        <ReportDone
          trip={trip}
          now={at}
          report={report}
          refused={refused}
          shipper={shipper}
          mine={mine}
          privacy={shipment.privacy}
          onMore={() => {
            setEntry(null);
            setMore(true);
          }}
        >
          <Standing online={online} ledger={shipment.ledger} />
          <Role>{whoYouAre(seat, trip)}</Role>
        </ReportDone>
        <Chart
          shipment={{ ...shipment, trips }}
          now={at}
          focus={position}
          note={`Trip ${position} of ${shipment.tripCount}.`}
        />
        <MoneyLine money={moneyOf(trips)} />
        <Act
          who={whoYouAre(seat, trip)}
          action={demo ? "See it as the shipper" : goTo(true, "/arrivals")}
          small={demo ? "In the demo you hold both sides." : ""}
          done={null}
          busy={false}
          onPress={() =>
            router.push(demo ? `/shipments/${id}?seat=${demo.n}` : `/arrivals?seat=${seat.n}`)
          }
          ways={
            refused && trip.status === "moving" && at < trip.terms.deliverBy
              ? [{ label: "Sign for it after all", href: sign }]
              : []
          }
        />
      </div>
    );
  }

  async function sign() {
    if (!session || !ready || !answer) return;
    setBusy(true);
    setMessage("");
    // The time on the screen is the time that is signed.
    const time = now;
    try {
      const off = await clockFault(session.chain.time, time, "report");
      if (off) return setMessage(off);
      const found = await onLedger(session, id, shipment, trip);
      if (found.kind !== "ok") return setMessage(answerWords(found));
      const saved = await fileReport({
        api: session.api(seat),
        shipmentId: id,
        signer: seat.signer,
        ledger: found.value,
        expected: total,
        entry: answer,
        time,
      });
      setFiled(saved);
      setMore(false);
    } catch (error) {
      setMessage(unsavedWords(error, "report"));
    } finally {
      await reload();
      setBusy(false);
    }
  }

  return (
    <div className="journey signing">
      <ReportView
        trip={trip}
        now={at}
        carrier={shortName(session, trip.carrier)}
        shipper={shipper}
        expected={total}
        unit={unit}
        entry={form}
        text={text}
        message={message}
        privacy={shipment.privacy}
        onChange={setEntry}
      >
        <Standing online={online} ledger={shipment.ledger} />
        <Role>{whoYouAre(seat, trip)}</Role>
      </ReportView>
      <Chart
        shipment={{ ...shipment, trips }}
        now={at}
        focus={position}
        note={`Trip ${position} of ${shipment.tripCount}.`}
      />
      <MoneyLine money={moneyOf(trips)} />
      <Act
        who={whoYouAre(seat, trip)}
        action={busy ? "Signing the report" : online ? "Sign the report" : "Needs a connection"}
        small={wait ?? NO_MONEY}
        done={null}
        busy={busy}
        off={!ready}
        onPress={() => once(sign)}
      />
    </div>
  );
});
