import { describe, expect, test } from "bun:test";
import {
  addDays,
  atMinute,
  dayRange,
  dayStatuses,
  type Habit,
  type HabitEntry,
  type HabitPause,
  habitDay,
  habitLog,
  habitProgress,
  habitStart,
  habitStats,
  latestEntries,
  quotaProgress,
} from "../src";

const today = "2026-10-28";
const created = new Date(2026, 9, 1, 9).getTime();

const habit = (fields: Partial<Habit> = {}): Habit => ({
  uuid: "h",
  created_at: created,
  updated_at: created,
  title: "Habit",
  kind: "check",
  schedule: "fixed",
  rrule: "FREQ=DAILY",
  display: "strip",
  position: 0,
  ...fields,
});

const entries = (days: string[], value = 1): HabitEntry[] =>
  days.map((date) => ({
    uuid: date,
    created_at: 0,
    updated_at: 0,
    habit_uuid: "h",
    date,
    value,
    source: "manual",
  }));

const lastDays = (count: number, skip: number[] = []) =>
  Array.from({ length: count }, (_, index) => addDays(today, -index)).filter(
    (_, index) => !skip.includes(index),
  );

describe("habitStats", () => {
  test("a daily habit done every day has a full streak and a rising score", () => {
    const stats = habitStats(habitLog(habit(), entries(lastDays(28))), today);
    expect(stats.streak).toBe(28);
    expect(stats.total).toBe(28);
    expect(stats.score).toBeGreaterThan(0.6);
  });

  test("one missed day doesn't break the streak; two in a row do", () => {
    expect(habitStats(habitLog(habit(), entries(lastDays(10, [3]))), today).streak).toBe(9);
    expect(habitStats(habitLog(habit(), entries(lastDays(10, [3, 4]))), today).streak).toBe(3);
  });

  test("today not done yet is open, not a miss", () => {
    const stats = habitStats(habitLog(habit(), entries(lastDays(6, [0]))), today);
    expect(stats.streak).toBe(5);
  });

  test("a weekly quota covers the rest of the week once met", () => {
    const gym = habit({
      schedule: "quota",
      quota_count: 3,
      quota_period: "week",
      rrule: undefined,
    });
    const statuses = dayStatuses(
      habitLog(gym, entries(["2026-10-26", "2026-10-27", "2026-10-28"])),
      "2026-10-26",
      "2026-10-30",
    );
    expect([...statuses.values()]).toEqual(["done", "done", "done", "covered", "covered"]);
  });

  test("fixed weekdays only count on scheduled days", () => {
    const mwf = habit({ rrule: "FREQ=WEEKLY;BYDAY=MO,WE,FR" });
    const statuses = dayStatuses(
      habitLog(mwf, entries(["2026-10-26"])),
      "2026-10-26",
      "2026-10-28",
    );
    expect([...statuses.values()]).toEqual(["done", "off", "open"]);
  });

  test("unscheduled days don't add strength or forgive misses", () => {
    const mondays = habit({ rrule: "FREQ=WEEKLY;BYDAY=MO" });
    expect(habitStats(habitLog(mondays, []), today).score).toBe(0);
    // Done Oct 5 and 26, missed the Mondays between: two misses in a row.
    expect(habitStats(habitLog(mondays, entries(["2026-10-05", "2026-10-26"])), today).streak).toBe(
      1,
    );
  });

  test("BYDAY limits a daily rule too", () => {
    const mwf = habit({ rrule: "FREQ=DAILY;BYDAY=MO,WE,FR" });
    const statuses = dayStatuses(habitLog(mwf, []), "2026-10-26", "2026-10-27");
    expect([...statuses.values()]).toEqual(["missed", "off"]);
  });

  test("two entries for one day, from two devices, count once (the newest)", () => {
    const both = entries([today, today]).map((entry, index) => ({
      ...entry,
      uuid: index === 0 ? "mac" : "phone",
      value: index === 0 ? 1 : 0,
      updated_at: index === 0 ? 5 : 9,
    }));
    expect(habitDay(habitLog(habit(), both), today).value).toBe(0);
    expect(latestEntries(both).map((entry) => entry.uuid)).toEqual(["phone"]);
    expect(habitStats(habitLog(habit(), both), today).total).toBe(0);
  });

  test("a measured habit is done only at its target", () => {
    const read = habit({ kind: "measure", target: 20 });
    expect(habitStats(habitLog(read, entries([today], 10)), today).total).toBe(0);
    expect(habitStats(habitLog(read, entries([today], 25)), today).total).toBe(1);
  });
});

const pause = (start_date: string, end_date: string, habit_uuid?: string): HabitPause => ({
  uuid: "pause",
  created_at: 0,
  updated_at: 0,
  start_date,
  end_date,
  habit_uuid,
});

describe("habit pauses and strength", () => {
  test("overlapping global and individual pauses are available in input order", () => {
    const global = pause("2026-10-26", today);
    const individual = pause(today, "2026-10-29", "h");
    const log = habitLog(habit(), [], [global, pause(today, today, "other"), individual]);
    expect(log.pausesOn(today)).toEqual([global, individual]);
    expect(log.pauseOn(today)).toBe(global);
    expect(log.pausesOn("2026-10-30")).toEqual([]);
  });

  test("two weeks away preserve strength and streak, then the next check adds one", () => {
    const done = dayRange("2026-10-01", 20);
    const away = pause("2026-10-21", "2026-11-03");
    const log = habitLog(habit(), entries(done), [away]);
    const before = habitStats(log, "2026-10-20");
    expect(before).toMatchObject({ streak: 20, streakUnit: "day" });
    expect(habitStats(log, away.end_date)).toEqual(before);
    const next = "2026-11-04";
    expect(habitStats(habitLog(habit(), entries([...done, next]), [away]), next).streak).toBe(21);
  });

  test("a check wins over a matching pause and leaves it intact", () => {
    const away = Object.freeze(pause("2026-10-27", "2026-10-29", "h"));
    const log = habitLog(habit(), entries(["2026-10-26", today]), [
      away,
      pause("2026-10-25", today, "other"),
    ]);
    expect(log.isPaused("2026-10-25")).toBe(false);
    expect(log.pauseOn(today)).toBe(away);
    expect([...dayStatuses(log, "2026-10-26", "2026-10-29").values()]).toEqual([
      "done",
      "paused",
      "done",
      "paused",
    ]);
    expect(habitStats(log, today).streak).toBe(2);
    expect(log.pauses).toEqual([away]);
  });

  test("a pause between two misses does not restore grace", () => {
    const log = habitLog(habit(), entries(["2026-10-24", today]), [
      pause("2026-10-26", "2026-10-26"),
    ]);
    expect(habitStats(log, today).streak).toBe(1);
  });

  test("half the measured target gives half the strength on settled days", () => {
    const read = habit({ kind: "measure", target: 20 });
    const days = lastDays(28, [0]);
    const strength = (value: number) =>
      habitStats(habitLog(read, entries(days, value)), today).score;
    expect(strength(10)).toBeCloseTo(strength(20) / 2, 12);
  });

  test("interval coverage expires on the scheduled day even with a pause", () => {
    const log = habitLog(
      habit({ schedule: "interval", interval_days: 3 }),
      entries(["2026-10-25"]),
      [pause("2026-10-26", "2026-10-26")],
    );
    expect([...dayStatuses(log, "2026-10-25", today).values()]).toEqual([
      "done",
      "paused",
      "covered",
      "open",
    ]);
    expect(habitStats(log, today).streak).toBe(1);
  });
});

describe("calendar quotas", () => {
  const gym = habit({ schedule: "quota", quota_count: 3, quota_period: "week" });
  const monday = "2026-10-26";
  const sunday = "2026-11-01";
  const lastWeek = ["2026-10-23", "2026-10-24", "2026-10-25"];

  for (const [day, quota_count] of [
    ["2026-10-30", 1],
    [sunday, 3],
  ] as const) {
    test(`a ${quota_count}x/week habit created on ${day} opens with a target of one`, () => {
      const log = habitLog(
        { ...gym, created_at: atMinute(day, 9 * 60).getTime(), quota_count },
        [],
      );
      expect(quotaProgress(log, day)?.target).toBe(1);
      expect(dayStatuses(log, day, day).get(day)).toBe("open");
    });
  }

  test("a habit created at 1:30am starts on the habit day still in progress", () => {
    const log = habitLog(
      { ...gym, created_at: new Date(2026, 9, 29, 1, 30).getTime(), quota_count: 1 },
      [],
    );
    expect(habitStart(log)).toBe(today);
    expect(quotaProgress(log, today)?.target).toBeGreaterThanOrEqual(1);
    expect(dayStatuses(log, today, today).get(today)).toBe("open");
    // On a Sunday night, that day is the only one of its week.
    const late = habitLog({ ...gym, created_at: new Date(2026, 10, 2, 1, 30).getTime() }, []);
    expect(quotaProgress(late, sunday)?.target).toBe(1);
    expect(dayStatuses(late, sunday, sunday).get(sunday)).toBe("open");
  });

  test("excused days shrink the target and an entirely paused week is skipped", () => {
    for (const [start, target] of [
      ["2026-10-31", 2],
      ["2026-10-29", 1],
      [monday, 0],
    ] as const) {
      const log = habitLog(gym, entries(lastWeek), [pause(start, sunday)]);
      expect(quotaProgress(log, today)).toEqual({ count: 0, target, base: 3 });
      expect(habitProgress(log, today)).toBe(`0/${target} this week`);
      // Even after a further missed week, the paused week hasn't spent grace.
      if (!target) expect(habitStats(log, "2026-11-09").streak).toBe(1);
    }
    const lateStart = habitLog(
      habit({ ...gym, created_at: new Date(2026, 9, 30, 9).getTime() }),
      [],
    );
    expect(quotaProgress(lateStart, sunday)?.target).toBe(1);
  });

  test("a check during a pause counts toward the reduced quota without changing its target", () => {
    const log = habitLog(gym, entries([monday, "2026-10-31"]), [pause("2026-10-31", sunday)]);
    expect(quotaProgress(log, sunday)).toEqual({ count: 2, target: 2, base: 3 });
    expect(dayStatuses(log, monday, sunday).get("2026-10-31")).toBe("done");
    expect(habitStats(log, sunday)).toMatchObject({ streak: 1, total: 2 });
  });

  test("the new week opens with no carryover and follows the account week start", () => {
    const log = habitLog(gym, entries(lastWeek));
    expect(dayStatuses(log, monday, monday).get(monday)).toBe("open");
    expect(habitProgress(log, monday)).toBe("0/3 this week");
    const sun = habitLog(gym, entries(lastWeek), [], 0);
    expect(habitProgress(sun, monday)).toBe("1/3 this week");
    expect(habitStats(sun, monday).streak).toBe(0);
    expect(habitStats(log, monday).streak).toBe(1);
    expect([...dayStatuses(log, monday, today).values()]).toEqual(["off", "off", "open"]);
    expect(dayStatuses(log, monday, "2026-11-02").get(monday)).toBe("missed");
  });

  test("streaks count met weeks, forgiving one closed miss but not two", () => {
    const days = [0, 1, 2, 3].flatMap((week) => dayRange(addDays("2026-10-05", 7 * week), 3));
    const log = habitLog(gym, entries(days));
    expect(habitStats(log, today)).toMatchObject({ streak: 4, streakUnit: "week" });
    expect(habitStats(log, "2026-11-09").streak).toBe(4);
    expect(habitStats(log, "2026-11-16").streak).toBe(0);
  });

  test("months use the actual month length and reset on the first", () => {
    const log = habitLog(
      habit({ ...gym, quota_period: "month", quota_count: 10 }),
      entries(dayRange("2026-10-01", 5)),
      [pause("2026-10-16", "2026-10-31")],
    );
    expect(quotaProgress(log, today)).toEqual({ count: 5, target: 5, base: 10 });
    expect(habitProgress(log, sunday)).toBe("0/10 this month");
    expect(habitStats(log, sunday)).toMatchObject({ streak: 1, streakUnit: "month" });
  });

  test("a paused week takes no space in the rolling strength window", () => {
    const check = (day: string, pauses: HabitPause[]) =>
      habitStats(habitLog(gym, entries([...lastWeek, day]), pauses), day).score;
    expect(check("2026-11-02", [pause(monday, sunday)])).toBe(check(monday, []));
    const m = 0.5 ** (Math.sqrt(3 / 7) / 13);
    const first = habitLog(gym, entries([monday]));
    expect(habitStats(first, monday).score).toBeCloseTo((1 - m) / 3, 12);
  });
});
