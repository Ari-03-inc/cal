import { describe, expect, test } from "bun:test";
import {
  addDays,
  dayStatuses,
  type Habit,
  type HabitEntry,
  type HabitPause,
  habitLog,
  habitTodayAt,
  heatMonths,
  heatWeeks,
  missedYesterday,
  streakLabel,
  weekday,
} from "../src";

// A Wednesday.
const today = "2026-10-28";
const yesterday = "2026-10-27";

const habit = (uuid: string, fields: Partial<Habit> = {}): Habit => ({
  uuid,
  created_at: new Date(2026, 9, 1, 9).getTime(),
  updated_at: 0,
  title: uuid,
  kind: "check",
  schedule: "fixed",
  rrule: "FREQ=DAILY",
  display: "strip",
  position: 0,
  ...fields,
});
const entry = (habit_uuid: string, date: string, value = 1): HabitEntry => ({
  uuid: `${habit_uuid}-${date}`,
  created_at: 0,
  updated_at: 0,
  habit_uuid,
  date,
  value,
  source: "manual",
});
const pause = (start_date: string, end_date: string, habit_uuid?: string): HabitPause => ({
  uuid: `pause-${start_date}`,
  created_at: 0,
  updated_at: 0,
  habit_uuid,
  start_date,
  end_date,
});

describe("habitTodayAt", () => {
  test("the habit day turns over at 4am, not midnight", () => {
    expect(habitTodayAt(new Date(2026, 9, 28, 0, 0))).toBe(yesterday);
    expect(habitTodayAt(new Date(2026, 9, 28, 2, 30))).toBe(yesterday);
    expect(habitTodayAt(new Date(2026, 9, 28, 3, 59))).toBe(yesterday);
    expect(habitTodayAt(new Date(2026, 9, 28, 4, 0))).toBe(today);
    expect(habitTodayAt(new Date(2026, 9, 28, 10, 40))).toBe(today);
  });
});

describe("missedYesterday", () => {
  const missed = (
    habits: Habit[],
    entries: HabitEntry[] = [],
    pauses: HabitPause[] = [],
    day = today,
  ) => missedYesterday(habits, (row) => habitLog(row, entries, pauses), day).map((row) => row.uuid);

  test("keeps missed habits, leaving out done, paused, skipped, off and covered ones", () => {
    const habits = [
      habit("open"),
      habit("partial", { kind: "measure", target: 20 }),
      habit("done"),
      habit("skipped"),
      habit("off", { rrule: "FREQ=WEEKLY;BYDAY=MO,WE" }),
      habit("covered", { schedule: "interval", interval_days: 3 }),
      habit("quota", { schedule: "quota", quota_count: 3, quota_period: "week" }),
      habit("archived", { archived_at: 1 }),
    ];
    const entries = [
      entry("done", yesterday),
      entry("partial", yesterday, 5),
      entry("covered", "2026-10-26"),
    ];
    expect(missed(habits, entries, [pause(yesterday, yesterday, "skipped")])).toEqual([
      "open",
      "partial",
    ]);
    expect(missed(habits, entries, [pause("2026-10-20", "2026-10-30")])).toEqual([]);
  });

  test("logging or skipping the last one empties the list", () => {
    expect(missed([habit("read")])).toEqual(["read"]);
    expect(missed([habit("read")], [entry("read", yesterday)])).toEqual([]);
    expect(missed([habit("read")], [], [pause(yesterday, yesterday, "read")])).toEqual([]);
  });

  test("a habit made today owes nothing for yesterday", () => {
    const fresh = habit("fresh", { created_at: new Date(2026, 9, 28, 9).getTime() });
    expect(missed([fresh])).toEqual([]);
    expect(missed([fresh], [], [], "2026-10-29")).toEqual(["fresh"]);
  });

  test("filling in an older day of a habit made today doesn't make it owe yesterday", () => {
    const fresh = habit("fresh", { created_at: new Date(2026, 9, 28, 9).getTime() });
    expect(missed([fresh], [entry("fresh", "2026-10-26")])).toEqual([]);
  });

  test("a habit made at 1:30am owes its habit day once 4am passes", () => {
    const made = new Date(2026, 9, 28, 1, 30);
    const late = habit("late", { created_at: made.getTime() });
    expect(habitTodayAt(made)).toBe(yesterday);
    expect(dayStatuses(habitLog(late, []), yesterday, yesterday).get(yesterday)).toBe("open");
    expect(missed([late], [], [], habitTodayAt(made))).toEqual([]);
    const morning = habitTodayAt(new Date(2026, 9, 28, 4, 0));
    expect(missed([late], [], [], morning)).toEqual(["late"]);
    expect(missed([late], [entry("late", yesterday)], [], morning)).toEqual([]);
  });
});

describe("heatWeeks", () => {
  test("53 whole weeks from the week start, ending with today's", () => {
    for (const weekStart of [0, 1]) {
      const weeks = heatWeeks(habitLog(habit("h"), [], [], weekStart), today);
      expect(weeks).toHaveLength(53);
      for (const week of weeks) {
        expect(week).toHaveLength(7);
        expect(weekday(week[0]?.day ?? "")).toBe(weekStart);
      }
      const last = weeks.at(-1) ?? [];
      expect(last.find(({ day }) => day === today)?.level).toBe("open");
      expect(last.filter(({ day }) => day > today).every(({ level }) => !level)).toBe(true);
    }
  });

  test("grades each day", () => {
    const read = habit("read", { kind: "measure", target: 20 });
    const log = habitLog(
      read,
      [
        entry("read", "2026-10-26", 20),
        entry("read", "2026-10-25", 10),
        entry("read", "2026-10-24", 9),
      ],
      [pause("2026-10-23", "2026-10-23")],
    );
    const levels = new Map(
      heatWeeks(log, today)
        .flat()
        .map(({ day, level }) => [day, level]),
    );
    expect(levels.get("2026-10-26")).toBe("done");
    expect(levels.get("2026-10-25")).toBe("partHigh");
    expect(levels.get("2026-10-24")).toBe("partLow");
    expect(levels.get("2026-10-23")).toBe("paused");
    expect(levels.get("2026-10-22")).toBe("missed");
    // Before the habit existed.
    expect(levels.get("2026-09-30")).toBe("off");
  });

  test("days between an interval habit's checks are covered", () => {
    const log = habitLog(habit("h", { schedule: "interval", interval_days: 3 }), [
      entry("h", "2026-10-20"),
    ]);
    const days = heatWeeks(log, today).flat();
    const level = (day: string) => days.find((each) => each.day === day)?.level;
    expect([level("2026-10-21"), level("2026-10-22"), level("2026-10-23")]).toEqual([
      "covered",
      "covered",
      "missed",
    ]);
  });

  test("month names sit over the column holding the first", () => {
    const weeks = heatWeeks(habitLog(habit("h"), []), today);
    const months = heatMonths(weeks);
    expect(months).toHaveLength(12);
    for (const { column, day } of months) {
      const monday = weeks[column]?.[0]?.day ?? "";
      expect(monday <= day && day <= addDays(monday, 6)).toBe(true);
    }
  });
});

test("streaks name their unit", () => {
  const stats = { score: 0.5, total: 3 };
  expect(streakLabel({ ...stats, streak: 12, streakUnit: "day" })).toBe("12d");
  expect(streakLabel({ ...stats, streak: 4, streakUnit: "week" })).toBe("4 wk");
  expect(streakLabel({ ...stats, streak: 3, streakUnit: "month" })).toBe("3 mo");
});
