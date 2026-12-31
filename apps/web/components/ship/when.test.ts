import { expect, test } from "bun:test";
import { at, inDays, monthOf, monthsOn } from "./when";

const utc = (text: string) => Date.parse(`${text}T00:00:00Z`);
test("a month starts under its own weekday and has all its days", () => {
  const january = monthOf(utc("2027-01-20"));
  // 1 January 2027 is a Friday.
  expect([january.before, january.days.length]).toEqual([4, 31]);
  expect(monthOf(utc("2028-02-01")).days).toHaveLength(29);
  expect(monthOf(utc("2027-08-01")).before).toBe(6);
});
test("an empty or half-typed field is no time", () => {
  for (const none of ["", "2027-01", "2027-01-15"]) expect(at(none)).toBeNaN();
  expect(at("2027-01-15T09:00")).toBe(Date.parse("2027-01-15T09:00:00Z"));
});
test("another month keeps the day, or takes its last one", () => {
  expect(monthsOn(utc("2027-01-31"), 1)).toBe(utc("2027-02-28"));
  expect(monthsOn(utc("2027-01-15"), -1)).toBe(utc("2026-12-15"));
});
test("a quick answer is a day from now at nine, across the year's end", () => {
  expect(inDays(Date.parse("2026-12-31T23:30:00Z"), 1)).toBe("2027-01-01T09:00");
});
