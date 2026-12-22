import { addDays, type DayKey, dayRange, startOfWeek } from "./dates";
import {
  dayStatuses,
  type HabitLog,
  type HabitStats,
  habitDay,
  habitStart,
  habitTodayAt,
} from "./habits";
import type { Habit } from "./tasks";

/*
 * Habits looked back on: what yesterday still owes, and a year of days for the heatmap
 * both apps draw.
 */

// The active habits missed the day before `today`. One created since then owes nothing for
// it, even with an older day filled in, so this asks for the creation day, not `habitStart`.
export function missedYesterday(
  habits: readonly Habit[],
  logFor: (habit: Habit) => HabitLog,
  today: DayKey,
) {
  const yesterday = addDays(today, -1);
  return habits.filter((habit) => {
    if (habit.archived_at !== undefined) return false;
    if (habitTodayAt(new Date(habit.created_at)) > yesterday) return false;
    return dayStatuses(logFor(habit), yesterday, today).get(yesterday) === "missed";
  });
}

// How a heatmap cell is drawn. The two parts are days logged short of their target.
export type HeatLevel =
  | "done"
  | "partHigh"
  | "partLow"
  | "covered"
  | "missed"
  | "off"
  | "paused"
  | "open";

export interface HeatDay {
  day: DayKey;
  // Absent for the days of this week still to come.
  level?: HeatLevel;
}

/**
 * The heatmap's columns, oldest first: `count` whole weeks of seven days, the last one
 * holding `today`. Days before the habit existed are off rather than missed.
 */
export function heatWeeks(log: HabitLog, today: DayKey, count = 53): HeatDay[][] {
  const from = addDays(startOfWeek(today, log.weekStart), -7 * (count - 1));
  const first = habitStart(log);
  const statuses = dayStatuses(log, from, today);
  const levelOn = (day: DayKey): HeatLevel | undefined => {
    const status = statuses.get(day);
    if (!status || status === "done" || status === "paused") return status;
    const { fraction } = habitDay(log, day);
    if (fraction > 0) return fraction >= 0.5 ? "partHigh" : "partLow";
    return day < first ? "off" : status;
  };
  return Array.from({ length: count }, (_, week) =>
    dayRange(addDays(from, week * 7), 7).map((day) => ({ day, level: levelOn(day) })),
  );
}

// Where the heatmap's month names go: the columns holding the first of a month, once reached.
export const heatMonths = (weeks: readonly HeatDay[][]) =>
  weeks.flatMap((week, column) => {
    const first = week.find(({ day, level }) => level && day.endsWith("-01"));
    return first ? [{ column, day: first.day }] : [];
  });

const STREAK_UNITS = { day: "d", week: " wk", month: " mo" };

// "12d", "4 wk" or "3 mo".
export const streakLabel = ({ streak, streakUnit }: HabitStats) =>
  `${streak}${STREAK_UNITS[streakUnit]}`;
