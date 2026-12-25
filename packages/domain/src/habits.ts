import {
  addDays,
  type DayKey,
  dayRange,
  daysInMonth,
  logicalToday,
  startOfMonth,
  startOfWeek,
  weekday,
} from "./dates";
import type { Habit, HabitEntry, HabitPause } from "./tasks";

/*
 * Habit progress derives from entries and pauses (PLAN §5.4). Loop strength tracks
 * consistency, streaks forgive one miss at a time, and the total never resets.
 */

// A day can be done, paused, off (nothing due), covered by a met quota or interval,
// missed (past due), or open (due today).
export type DayStatus = "done" | "paused" | "off" | "covered" | "missed" | "open";

const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

// The weekdays a fixed habit is scheduled on: its RRULE's BYDAY, or every day.
export function scheduledWeekdays(habit: Habit) {
  const byDay = habit.rrule?.match(/BYDAY=([A-Z,]+)/)?.[1];
  if (!byDay) return [0, 1, 2, 3, 4, 5, 6];
  return byDay
    .split(",")
    .map((code) => WEEKDAYS.indexOf(code))
    .filter((day) => day >= 0);
}

/**
 * One entry per habit and day, the most recently updated. Logging replaces a day's
 * entry, but two devices logging the same day offline each create one and sync keeps
 * both, so everything that reads entries goes through this.
 */
export function latestEntries(entries: readonly HabitEntry[]) {
  const latest = new Map<string, HabitEntry>();
  for (const entry of entries) {
    const key = `${entry.habit_uuid}|${entry.date}`;
    const current = latest.get(key);
    const newer =
      !current ||
      entry.updated_at > current.updated_at ||
      (entry.updated_at === current.updated_at && entry.uuid > current.uuid);
    if (newer) latest.set(key, entry);
  }
  return [...latest.values()];
}

// Resolve offline duplicates once for all the views of this habit.
export function habitLog(
  habit: Habit,
  entries: readonly HabitEntry[],
  pauses: readonly HabitPause[] = [],
  weekStart = 1,
) {
  const own = latestEntries(entries.filter((entry) => entry.habit_uuid === habit.uuid));
  const values = new Map(own.map((entry) => [entry.date, entry.value]));
  const matching = pauses.filter((pause) => !pause.habit_uuid || pause.habit_uuid === habit.uuid);
  const covers = (day: DayKey) => (pause: HabitPause) =>
    pause.start_date <= day && day <= pause.end_date;
  const pausesOn = (day: DayKey): readonly HabitPause[] => matching.filter(covers(day));
  return {
    habit,
    values,
    pauses: matching,
    isPaused: (day: DayKey) => matching.some(covers(day)),
    pausesOn,
    pauseOn: (day: DayKey) => pausesOn(day)[0],
    weekStart,
  };
}

export type HabitLog = ReturnType<typeof habitLog>;

// Habit days run from 4am to 4am, so a habit logged at 1am counts for the day before.
const DAY_START_HOUR = 4;

// The habit day in progress at `now`.
export const habitTodayAt = (now: Date) => logicalToday(now, DAY_START_HOUR);

// The first habit day a habit counts from. Backfilled entries can predate its creation.
export function habitStart({ habit, values }: HabitLog) {
  let first = habitTodayAt(new Date(habit.created_at));
  for (const day of values.keys()) if (day < first) first = day;
  return first;
}

// Also accept the original (habit, entries, day) form for single-day reads.
type DayArgs =
  | [log: HabitLog, day: DayKey]
  | [habit: Habit, entries: readonly HabitEntry[], day: DayKey];
const logAndDay = (args: DayArgs) =>
  args.length === 2 ? args : ([habitLog(args[0], args[1]), args[2]] as const);

// Whether a logged value counts as done: any check, or reaching a measure's target.
export const isDone = (habit: Habit, value: number) =>
  habit.kind === "check" ? value > 0 : value >= (habit.target ?? 1);

/**
 * Whether a habit is counted in whole times a day ("brush teeth twice"): a measure
 * with no unit. Each click logs one more, where a measure with a unit ("20 min") logs
 * its whole target at once.
 */
export const countsTimes = (habit: Habit) => habit.kind === "measure" && !habit.unit;

// The most parts a ring is split into; a larger count draws one continuous arc.
const MAX_SEGMENTS = 6;

/**
 * A habit on one day, as its ring and its click need it:
 * - `value` logged against `target` (1 for done-or-not), `done`, and how full the ring is;
 * - `segments`, the parts the ring is split into (one per time, for a times-a-day habit
 *   with a small whole target);
 * - `next`, the value a click logs: one more for a times-a-day habit, the whole target
 *   otherwise (also from part-way), and 0 (clear the day) once the day is done;
 * - `less`, the value an ⌥-click or long press logs: one time fewer, or 0.
 */
export function habitDay(...args: DayArgs) {
  const [{ habit, values }, day] = logAndDay(args);
  const value = values.get(day) ?? 0;
  const target = habit.kind === "measure" ? (habit.target ?? 1) : 1;
  const done = isDone(habit, value);
  const times = countsTimes(habit);
  return {
    value,
    target,
    done,
    fraction: done ? 1 : Math.min(1, value / target),
    segments:
      times && Number.isInteger(target) && target >= 2 && target <= MAX_SEGMENTS ? target : 1,
    next: done ? 0 : times ? Math.min(target, Math.floor(value) + 1) : target,
    less: times ? Math.max(0, Math.ceil(value) - 1) : 0,
  };
}

// Targets use the full calendar period, even while the period is still open.
// A check on a paused day still counts without adding that day back to the target.
function quotaPeriod(log: HabitLog, day: DayKey, first: DayKey, through?: DayKey) {
  const { habit, values, weekStart } = log;
  const month = habit.quota_period === "month";
  const start = month ? startOfMonth(day) : startOfWeek(day, weekStart);
  const length = month ? daysInMonth(day) : 7;
  const base = habit.quota_count ?? 1;
  let count = 0;
  let eligible = 0;
  for (const date of dayRange(start, length)) {
    if (date < first) continue;
    if (!log.isPaused(date)) eligible++;
    if ((!through || date <= through) && isDone(habit, values.get(date) ?? 0)) count++;
  }
  const target = eligible === 0 ? 0 : Math.max(1, Math.round((base * eligible) / length));
  return { start, end: addDays(start, length - 1), count, target, base };
}

export function quotaProgress(log: HabitLog, day: DayKey) {
  if (log.habit.schedule !== "quota") return undefined;
  const { count, target, base } = quotaPeriod(log, day, habitStart(log));
  return { count, target, base };
}

export function quotaCount(...args: DayArgs) {
  const [log, day] = logAndDay(args);
  return quotaProgress(log, day)?.count;
}

/**
 * A habit's progress in words, always naming its period so a count per day never reads
 * like a count per week: "1/2 today", "15/20 min", "2/5 this week". A habit with both
 * shows both, shortened ("1/2 day · 2/5 wk"). "" for a habit that's simply done or not.
 */
export function habitProgress(...args: DayArgs) {
  const [log, today] = logAndDay(args);
  const { habit } = log;
  const progress = quotaProgress(log, today);
  const quota = progress && `${progress.count}/${progress.target}`;
  const month = habit.quota_period === "month";
  if (habit.kind !== "measure") return quota ? `${quota} this ${month ? "month" : "week"}` : "";
  const { value, target } = habitDay(log, today);
  const amount = `${value}/${target}`;
  const unit = habit.unit ? ` ${habit.unit}` : "";
  if (quota) return `${amount}${unit || " day"} · ${quota} ${month ? "mo" : "wk"}`;
  return `${amount}${unit || " today"}`;
}

/*
 * Expected completions per scored day, for Loop's score multiplier. Fixed habits are
 * scored only on their scheduled days, so each of those counts as one expected check.
 */
function frequency(habit: Habit) {
  switch (habit.schedule) {
    case "quota":
      return (habit.quota_count ?? 1) / (habit.quota_period === "month" ? 30 : 7);
    case "interval":
      return 1 / Math.max(1, habit.interval_days ?? 1);
    case "fixed":
      return 1;
  }
}

// Status from `from` through `today`. A quota is settled once per calendar period.
export function dayStatuses(log: HabitLog, from: DayKey, today: DayKey) {
  const { habit, values } = log;
  const done = (day: DayKey) => isDone(habit, values.get(day) ?? 0);
  const fixedDays = scheduledWeekdays(habit);
  const first = habitStart(log);
  const statuses = new Map<DayKey, DayStatus>();
  let period: ReturnType<typeof quotaPeriod> | undefined;
  const statusOn = (day: DayKey): DayStatus => {
    if (done(day)) return "done";
    if (log.isPaused(day)) return "paused";
    if (habit.schedule === "fixed" && !fixedDays.includes(weekday(day))) return "off";
    if (habit.schedule === "quota") {
      if (day < first) return "off";
      if (!period || day > period.end) period = quotaPeriod(log, day, first, today);
      if (period.target === 0) return "off";
      if (period.count >= period.target) return "covered";
      if (day < today && today <= period.end) return "off";
    }
    if (habit.schedule === "interval") {
      for (let back = 1; back < (habit.interval_days ?? 1); back++) {
        if (done(addDays(day, -back))) return "covered";
      }
    }
    return day === today ? "open" : "missed";
  };
  for (let day = from; day <= today; day = addDays(day, 1)) statuses.set(day, statusOn(day));
  return statuses;
}

export interface HabitStats {
  // Loop's habit strength, 0–1.
  score: number;
  streak: number;
  streakUnit: "day" | "week" | "month";
  total: number;
}

function quotaStreak(log: HabitLog, first: DayKey, today: DayKey) {
  let streak = 0;
  let graceUsed = false;
  let day = today;
  while (day >= first) {
    const period = quotaPeriod(log, day, first, today);
    day = addDays(period.start, -1);
    if (!period.target) continue;
    if (period.count >= period.target) {
      streak++;
      graceUsed = false;
    } else if (period.end < today) {
      if (graceUsed) break;
      graceUsed = true;
    }
  }
  return streak;
}

function dayStreak(statuses: Map<DayKey, DayStatus>) {
  let streak = 0;
  let graceUsed = false;
  for (const status of [...statuses.values()].reverse()) {
    if (status === "done") streak++;
    if (status === "done" || status === "covered") graceUsed = false;
    if (status === "missed") {
      if (graceUsed) break;
      graceUsed = true;
    }
  }
  return streak;
}

/**
 * Loop strength is an exponential moving average. Each scored day contributes
 * `score = previous·m + credit·(1−m)` with `m = 0.5^(√f/13)`, where `f` is expected
 * completions per scored day. Quotas use rolling credit independently of calendar streaks.
 */
export function habitStats(log: HabitLog, today: DayKey): HabitStats {
  const { habit } = log;
  const first = habitStart(log);
  const statuses = dayStatuses(log, first, today);
  const multiplier = 0.5 ** (Math.sqrt(frequency(habit)) / 13);
  const quota = habit.schedule === "quota";
  const window = habit.quota_period === "month" ? 30 : 7;
  const recent: number[] = [];
  let sum = 0;
  let score = 0;
  let total = 0;
  for (const [day, status] of statuses) {
    if (status === "paused") continue;
    if (status === "done") total++;
    const { fraction } = habitDay(log, day);
    let credit = status === "covered" ? 1 : fraction;
    if (quota) {
      // Unsettled days occupy a slot in the window, but don't step the score.
      recent.push(fraction);
      sum += fraction;
      if (recent.length > window) sum -= recent.shift() ?? 0;
      credit = Math.min(1, sum / (habit.quota_count ?? 1));
    }
    if (status === "open" || status === "off") continue;
    score = score * multiplier + credit * (1 - multiplier);
  }
  return {
    score,
    streak: quota ? quotaStreak(log, first, today) : dayStreak(statuses),
    streakUnit: quota ? (habit.quota_period ?? "week") : "day",
    total,
  };
}
