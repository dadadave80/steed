"use client";

import "./stops.css";
import { moneyOf, parseReport } from "@steed/sdk/shipment";
import type { Report, Trip } from "@steed/sdk/shipment-wire";
import { type ReactNode, useEffect, useState } from "react";
import {
  clockFault,
  draftReport,
  type Entry,
  fileReport,
  onLedger,
  unsavedWords,
} from "../../lib/ship/report";
import { usePlay } from "../../lib/ship/types";
import { answerWords, clock, xlm } from "../../lib/ship/words";
import {
  called,
  counted,
  Fault,
  forgettable,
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
import { SignForm, validCount } from "./sign";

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

/** What the form holds before a word is typed. A stop that refuses the box has not taken it, so it counts none. */
export const firstEntry = (refused: boolean, total: number): Entry => ({
  how: refused ? "refused" : "intact",
  counted: refused ? 0 : total,
  note: "",
});

export function ReportView({
  trip,
  now,
  carrier,
  shipper,
  expected,
  unit,
  entry,
  text,
  mine,
  message,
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
  entry: Entry;
  /** The ten lines as they will be signed. */
  text: string;
  /** The reports this company has filed on this waybill, oldest first. */
  mine: Report[];
  message: string;
  onChange(entry: Entry): void;
  /** Who reports, over the headline. */
  children?: ReactNode;
}) {
  const last = mine[mine.length - 1];
  const line = useSeen(message);
  const refused = last && trip.deliveredAt === null && parseReport(last.text)?.condition === "refused";
  const pickup = BigInt(trip.terms.pickupFee);
  const fullName = called(trip.carrier, carrier);
  return (
    <>
      <section className="say" aria-label="The report">
        {children}
        <h1>Report a problem with trip {trip.position}.</h1>
        <div role="status">
          {message && (
            <p className="saved" ref={line}>
              {message}
            </p>
          )}
          {last && (
            <div className="saved">
              {refused ? (
                <>
                  <p>
                    <b>You refused the box.</b>
                  </p>
                  <p>
                    {fullName} keeps {xlm(pickup)}. Your report is saved. The box is still with{" "}
                    {fullName}.
                  </p>
                </>
              ) : (
                <p>
                  <b>Your report is saved.</b>
                </p>
              )}
              <p>
                {shipper} and the companies on this trip can see it. So can anyone with the shipment
                link.
              </p>
              {mine.length > 1 && (
                <p>
                  You have filed {mine.length} reports on this trip.
                  {differ(mine) ? " They say different things." : ""}
                </p>
              )}
              <p>
                <a
                  className="link"
                  href={copy(last)}
                  download={`steed-report-trip-${trip.position}.json`}
                >
                  Save a copy
                </a>
              </p>
              <p>A saved copy checks without Steed.</p>
            </div>
          )}
        </div>
      </section>
      <SignForm expected={expected} unit={unit} entry={entry} refusal onChange={onChange} />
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
          <li>The time on it is your own clock. Nothing on the ledger fixes it.</li>
        </ul>
      </section>
    </>
  );
}

export const ReportScreen = forgettable(function ReportScreen({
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
  const [entry, setEntry] = useState<Entry>();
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
  const { total, unit } = counted(shipment);
  const form = entry ?? firstEntry(!!query?.refused, total);
  const address = seat.signer.address;
  const valid = validCount(form.counted);
  const text = valid
    ? draftReport({ trip, stop: address, expected: total, entry: form, time: now })
    : "Enter the count.";
  const mine = shipment.reports.filter(
    (r) => r.waybillId === trip.waybillId && r.signer.address === address,
  );
  const trips = tripsNow(play.shipment, shipment);
  const ready = valid && !!trip.waybillId && online;

  async function sign() {
    if (!session || !ready) return;
    setBusy(true);
    setMessage("");
    // The time on the screen is the time that is signed.
    const time = now;
    try {
      const off = await clockFault(session.chain.time, time, "report");
      if (off) return setMessage(off);
      const found = await onLedger(session, id, shipment, trip);
      if (found.kind !== "ok") return setMessage(answerWords(found));
      await fileReport({
        api: session.api(seat),
        shipmentId: id,
        signer: seat.signer,
        ledger: found.value,
        expected: total,
        entry: form,
        time,
      });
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
        now={shipment.ledger.at ?? 0}
        carrier={shortName(session, trip.carrier)}
        shipper={called(shipment.shipper, "The shipper")}
        expected={total}
        unit={unit}
        entry={form}
        text={text}
        mine={mine}
        message={message}
        onChange={setEntry}
      >
        <Standing online={online} ledger={shipment.ledger} />
        <Role>{whoYouAre(seat, trip)}</Role>
      </ReportView>
      <Chart
        shipment={{ ...shipment, trips }}
        now={shipment.ledger.at ?? 0}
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
