import { expect, test } from "bun:test";
import { toZonedDayKey, toZonedOffsetIso, wallMove, zonedInstant, zonedWeekday } from "../src";

const iso = (ms: number | Date) => new Date(ms).toISOString();

test("a repeated fall-back time means its first pass; a skipped one moves forward", () => {
  // Paris falls back at 03:00 CEST on Oct 25, 2026, so 02:30 happens twice.
  expect(iso(zonedInstant("2026-10-25", 150, "Europe/Paris"))).toBe("2026-10-25T00:30:00.000Z");
  // New York springs forward at 02:00 on Mar 8, 2026: 02:30 reads as 03:30 EDT.
  expect(iso(zonedInstant("2026-03-08", 150, "America/New_York"))).toBe("2026-03-08T07:30:00.000Z");
  expect(iso(zonedInstant("2026-07-01", 9 * 60, "Asia/Kolkata"))).toBe("2026-07-01T03:30:00.000Z");
});

test("a wall-clock move keeps clock times across DST and keeps seconds", () => {
  const zone = "America/Los_Angeles";
  // Oct 31 09:00 PDT → Nov 1 09:00 PST: 25 hours, one day on the clock.
  const move = wallMove(
    new Date("2026-10-31T09:00:00-07:00"),
    new Date("2026-11-01T09:00:00-08:00"),
    zone,
  );
  expect(iso(move(new Date("2026-10-30T09:00:00-07:00")))).toBe("2026-10-31T16:00:00.000Z");
  const half = wallMove(
    new Date("2026-10-30T10:00:30-07:00"),
    new Date("2026-10-30T10:30:30-07:00"),
    zone,
  );
  expect(iso(half(new Date("2026-10-31T10:00:30-07:00")))).toBe("2026-10-31T17:30:30.000Z");
});

test("days, offsets and weekdays in a zone other than the device's", () => {
  const ms = Date.parse("2026-10-28T03:00:00Z");
  expect(toZonedDayKey(ms, "America/Los_Angeles")).toBe("2026-10-27");
  expect(toZonedDayKey(ms, "Asia/Kolkata")).toBe("2026-10-28");
  expect(toZonedOffsetIso(new Date(ms), "America/Los_Angeles")).toBe("2026-10-27T20:00:00-07:00");
  expect(toZonedOffsetIso(new Date(ms), "Asia/Kolkata")).toBe("2026-10-28T08:30:00+05:30");
  // Either side of the hour that repeats on Nov 1.
  const first = Date.parse("2026-11-01T08:30:00Z");
  const zone = "America/Los_Angeles";
  expect(toZonedOffsetIso(new Date(first), zone)).toBe("2026-11-01T01:30:00-07:00");
  expect(toZonedOffsetIso(new Date(first + 3_600_000), zone)).toBe("2026-11-01T01:30:00-08:00");
  expect(zonedWeekday("2026-10-28")).toBe(3);
  expect(zonedWeekday("2026-11-01")).toBe(0);
});

test("milliseconds are kept when there are some, so close instants stay apart", () => {
  const at = (text: string) => toZonedOffsetIso(new Date(text), "America/Los_Angeles");
  expect(at("2026-10-28T22:00:00.200Z")).toBe("2026-10-28T15:00:00.200-07:00");
  expect(at("2026-10-28T22:00:00.005Z")).toBe("2026-10-28T15:00:00.005-07:00");
  expect(at("2026-10-28T22:00:00.000Z")).toBe("2026-10-28T15:00:00-07:00");
  expect(Date.parse(at("1969-12-31T23:59:59.250Z"))).toBe(-750);
});
