"use client";
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";
import { type KeyboardEvent, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Field } from "./trip-form";

// A day and a time as a date and time field gives them, 2027-01-15T09:00, in UTC.
const DAY = 86_400_000;
/** An empty field is no time. Some browsers read ":00Z" as the year 2000. */
export const at = (value: string) =>
  /^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value) ? Date.parse(`${value}:00Z`) : Number.NaN;
const dayOf = (time: number) => Math.floor(time / DAY) * DAY;
export const inDays = (now: number, days: number, time = "09:00") =>
  `${new Date(now + days * DAY).toISOString().slice(0, 10)}T${time}`;
/** The days of one month, each at its place in a week that starts on Monday. */
export function monthOf(time: number) {
  const seen = new Date(time);
  const [year, month] = [seen.getUTCFullYear(), seen.getUTCMonth()];
  const first = Date.UTC(year, month, 1);
  const many = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return {
    before: (new Date(first).getUTCDay() + 6) % 7,
    days: Array.from({ length: many }, (_, n) => first + n * DAY),
  };
}
/** The same day some months on, or that month's last day where it is shorter. */
export function monthsOn(time: number, months: number) {
  const seen = new Date(time);
  const [year, month] = [seen.getUTCFullYear(), seen.getUTCMonth() + months];
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Date.UTC(year, month, Math.min(seen.getUTCDate(), last));
}
const said = (time: number, how: Intl.DateTimeFormatOptions, timeZone: string | undefined = "UTC") =>
  new Date(time).toLocaleString("en-GB", { ...how, timeZone });
const LONG = { weekday: "long", day: "numeric", month: "long" } as const;
const TIMES = Array.from(
  { length: 48 },
  (_, n) => `${`${n >> 1}`.padStart(2, "0")}:${n % 2 ? "30" : "00"}`,
);
const QUICK = [
  ["Tomorrow", 1],
  ["In 3 days", 3],
  ["In a week", 7],
] as const;
const MOVES: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

/** A day after today and a time, picked from a month, by a quick answer, or typed. */
export function When(props: {
  label: string;
  value: string;
  fault?: string;
  onChange(value: string): void;
}) {
  const { label, value, fault, onChange } = props;
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  /** The day that the arrow keys are on. Its month is the one on show. */
  const [on, setOn] = useState<number>();
  const chosen = at(value);
  const known = !Number.isNaN(chosen);
  const time = known ? value.slice(11, 16) : "09:00";

  const first = () => dayOf(Date.now()) + DAY;
  const go = (to: number, focus = false) => {
    const day = Math.max(first(), to);
    setOn(day);
    if (focus)
      requestAnimationFrame(() => box.current?.querySelector<HTMLElement>('[tabindex="0"]')?.focus());
  };
  function open() {
    const pop = box.current;
    const field = pop?.parentElement?.querySelector("input")?.getBoundingClientRect();
    if (!pop || !field) return;
    // The month is drawn first, so that its height is known.
    flushSync(() => go(known ? dayOf(chosen) : first(), true));
    pop.showPopover();
    // It hangs under the field, or stands over it where there is no room below.
    const { height, width } = pop.getBoundingClientRect();
    const under = field.bottom + 8;
    pop.style.top = `${Math.max(
      8,
      Math.min(
        under + height > innerHeight && field.top - height - 8 >= 8 ? field.top - height - 8 : under,
        innerHeight - height - 8,
      ),
    )}px`;
    pop.style.left = `${Math.max(8, Math.min(field.left, innerWidth - width - 8))}px`;
  }
  const pick = (day: number) => {
    onChange(`${new Date(day).toISOString().slice(0, 10)}T${time}`);
    box.current?.hidePopover();
  };
  function keys(event: KeyboardEvent) {
    if (on === undefined) return;
    const step = MOVES[event.key];
    const months = { PageUp: -1, PageDown: 1 }[event.key];
    if (!step && !months) return;
    event.preventDefault();
    go(step ? on + step * DAY : monthsOn(on, months as number), true);
  }
  const month = on === undefined ? null : monthOf(on);
  const here =
    known &&
    `${said(chosen, { ...LONG, year: "numeric" })}. Where you are: ${said(chosen, { weekday: "short", hour: "2-digit", minute: "2-digit" }, Intl.DateTimeFormat().resolvedOptions().timeZone)}.`;
  return (
    <div className="when">
      <Field
        label={label}
        type="datetime-local"
        value={value}
        onChange={onChange}
        fault={fault}
        hint={here || undefined}
      />
      <button
        type="button"
        className="cal"
        aria-label="Pick a day"
        aria-haspopup="dialog"
        onClick={open}
      >
        <CalendarDays aria-hidden="true" />
      </button>
      <div className="quick">
        {QUICK.map(([name, days]) => (
          <button key={name} type="button" onClick={() => onChange(inDays(Date.now(), days))}>
            {name}
          </button>
        ))}
      </div>
      <div ref={box} popover="auto" role="dialog" aria-label="Pick a day" className="pop days">
        {month && on !== undefined && (
          <>
            <div className="turn">
              <button
                type="button"
                aria-label="Month before"
                aria-disabled={(month.days[0] as number) < first() || undefined}
                onClick={() => (month.days[0] as number) >= first() && go(monthsOn(on, -1))}
              >
                <ChevronLeft aria-hidden="true" />
              </button>
              <b aria-live="polite">{said(on, { month: "long", year: "numeric" })}</b>
              <button type="button" aria-label="Month after" onClick={() => go(monthsOn(on, 1))}>
                <ChevronRight aria-hidden="true" />
              </button>
            </div>
            <div className="month">
              {["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"].map((name) => (
                <i key={name} aria-hidden="true">
                  {name}
                </i>
              ))}
              {month.days.map((day, n) => (
                <button
                  key={day}
                  type="button"
                  style={n ? undefined : { gridColumnStart: month.before + 1 }}
                  tabIndex={day === on ? 0 : -1}
                  disabled={day < first()}
                  aria-label={said(day, LONG)}
                  aria-pressed={known && day === dayOf(chosen)}
                  onKeyDown={keys}
                  onClick={() => pick(day)}
                >
                  {n + 1}
                </button>
              ))}
            </div>
            <label className="hour" htmlFor={`${id}-time`}>
              Time, UTC
              <select
                id={`${id}-time`}
                value={time}
                onChange={(event) =>
                  onChange(
                    `${new Date(known ? chosen : on).toISOString().slice(0, 10)}T${event.target.value}`,
                  )
                }
              >
                {(TIMES.includes(time) ? TIMES : [time, ...TIMES]).map((one) => (
                  <option key={one}>{one}</option>
                ))}
              </select>
            </label>
          </>
        )}
      </div>
    </div>
  );
}
