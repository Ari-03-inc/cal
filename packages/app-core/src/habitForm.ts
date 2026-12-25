import {
  byPosition,
  countsTimes,
  type DayKey,
  type Habit,
  type HabitPause,
  scheduledWeekdays,
} from "@cal/domain";
import type { NewRow, RowPatch } from "@cal/sync";

/*
 * The habit form's choices and the `habits` row they make, for the Mac and iOS forms
 * that create and edit habits. The form keeps numbers as typed text; `habitRow` checks them and maps the four schedule choices onto the
 * row's fields (PLAN §5.4): every day and specific weekdays are fixed RRULEs, "N times
 * per week or month" is a quota, and "every N days" an interval. How a habit stands on
 * a day (habitDay, habitProgress) lives in @cal/domain, shared with the iOS app.
 */

export type HabitSchedule = "daily" | "weekdays" | "quota" | "interval";

export interface HabitDraft {
  title: string;
  schedule: HabitSchedule;
  // Days for "weekdays", 0 = Sunday.
  weekdays: readonly number[];
  // Times per period, for "quota".
  count: string;
  period: "week" | "month";
  // Days between, for "interval".
  every: string;
  // What a day logs: done or not, a number of times ("twice a day"), or an amount
  // toward a target ("20 min").
  track: "check" | "times" | "amount";
  // Times a day, for "times".
  times: string;
  // For "amount".
  target: string;
  unit: string;
  // Where the calendar shows it. Only the iOS form offers the choice.
  display: Habit["display"];
}

export const emptyHabit: HabitDraft = {
  title: "",
  schedule: "daily",
  weekdays: [1, 3, 5],
  count: "3",
  period: "week",
  every: "2",
  track: "check",
  times: "2",
  target: "",
  unit: "",
  display: "strip",
};

const RRULE_DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

// The most times a day a habit can ask for.
const MAX_TIMES = 20;

// A whole number typed into a field, if it's between `min` and `max`.
function whole(text: string, min: number, max: number) {
  const value = Number(text.trim());
  return /^\d+$/.test(text.trim()) && value >= min && value <= max ? value : undefined;
}

type HabitRow = Omit<NewRow<"habits">, "position">;
type ScheduleFields = Pick<
  HabitRow,
  "schedule" | "rrule" | "quota_count" | "quota_period" | "interval_days"
>;

// The schedule fields of a draft, or undefined while a number is missing or out of range.
function scheduleFields(draft: HabitDraft): ScheduleFields | undefined {
  switch (draft.schedule) {
    case "daily":
      return { schedule: "fixed", rrule: "FREQ=DAILY" };
    case "weekdays": {
      const days = [...new Set(draft.weekdays)]
        .filter((day) => day >= 0 && day < 7)
        .sort((a, b) => a - b);
      if (days.length === 0) return undefined;
      if (days.length === 7) return { schedule: "fixed", rrule: "FREQ=DAILY" };
      const byDay = days.map((day) => RRULE_DAYS[day]).join(",");
      return { schedule: "fixed", rrule: `FREQ=WEEKLY;BYDAY=${byDay}` };
    }
    case "quota": {
      const count = whole(draft.count, 1, draft.period === "week" ? 7 : 31);
      return count === undefined
        ? undefined
        : { schedule: "quota", quota_count: count, quota_period: draft.period };
    }
    case "interval": {
      const days = whole(draft.every, 1, 365);
      return days === undefined ? undefined : { schedule: "interval", interval_days: days };
    }
  }
}

type TrackFields = Pick<HabitRow, "kind" | "target" | "unit">;

// The tracking fields of a draft, or undefined while a number is missing or out of range.
function trackFields(draft: HabitDraft): TrackFields | undefined {
  if (draft.track === "check") return { kind: "check" };
  if (draft.track === "times") {
    // Counted in whole times: a measure without a unit (see countsTimes). Once a day is
    // plain done-or-not.
    const times = whole(draft.times, 1, MAX_TIMES);
    if (times === undefined) return undefined;
    return times === 1 ? { kind: "check" } : { kind: "measure", target: times };
  }
  const target = Number(draft.target.trim());
  if (!draft.target.trim() || !Number.isFinite(target) || target <= 0) return undefined;
  const unit = draft.unit.trim();
  return { kind: "measure", target, ...(unit && { unit }) };
}

/**
 * The row a draft makes, or null while it's incomplete: no
 * title, no weekday picked, or a count, interval, times or target that isn't a usable
 * number.
 */
export function habitRow(draft: HabitDraft): HabitRow | null {
  const title = draft.title.trim();
  const schedule = scheduleFields(draft);
  const track = trackFields(draft);
  if (!title || !schedule || !track) return null;
  return { title, display: draft.display, ...schedule, ...track };
}

// The choices that make `habit`, to edit it: the inverse of `habitRow`.
export function habitDraft(habit: Habit): HabitDraft {
  const draft: HabitDraft = { ...emptyHabit, title: habit.title, display: habit.display };
  if (habit.schedule === "quota") {
    draft.schedule = "quota";
    draft.count = String(habit.quota_count ?? 1);
    draft.period = habit.quota_period ?? "week";
  } else if (habit.schedule === "interval") {
    draft.schedule = "interval";
    draft.every = String(habit.interval_days ?? 1);
  } else {
    const days = scheduledWeekdays(habit);
    if (days.length < 7) {
      draft.schedule = "weekdays";
      draft.weekdays = days;
    }
  }
  if (habit.kind === "measure") {
    const target = String(habit.target ?? 1);
    // A target the times field can't hold (1, 2.5, 50) stays an amount without a unit.
    if (countsTimes(habit) && target !== "1" && whole(target, 1, MAX_TIMES) !== undefined) {
      draft.track = "times";
      draft.times = target;
    } else {
      draft.track = "amount";
      draft.target = target;
      draft.unit = habit.unit ?? "";
    }
  }
  return draft;
}

/**
 * What an edit changed since the form opened with `initial`; empty when nothing did, or
 * while the draft is incomplete. Sync merges field by field, so resending an untouched
 * field would undo a newer edit from another device. The tracking fields only make sense
 * together, as do the schedule's: a change to one sends its group, clearing the unused.
 */
export function habitPatch(draft: HabitDraft, initial: HabitDraft): RowPatch<"habits"> {
  const row = habitRow(draft);
  if (!row) return {};
  const patch: RowPatch<"habits"> = {};
  if (row.title !== initial.title.trim()) patch.title = row.title;
  if (row.display !== initial.display) patch.display = row.display;

  const track = trackFields(initial);
  if (row.kind !== track?.kind || row.target !== track.target || row.unit !== track.unit) {
    patch.kind = row.kind;
    patch.target = row.target ?? null;
    patch.unit = row.unit ?? null;
  }

  const schedule = scheduleFields(initial);
  if (
    row.schedule !== schedule?.schedule ||
    row.rrule !== schedule.rrule ||
    row.quota_count !== schedule.quota_count ||
    row.quota_period !== schedule.quota_period ||
    row.interval_days !== schedule.interval_days
  ) {
    patch.schedule = row.schedule;
    patch.rrule = row.rrule ?? null;
    patch.quota_count = row.quota_count ?? null;
    patch.quota_period = row.quota_period ?? null;
    patch.interval_days = row.interval_days ?? null;
  }
  return patch;
}

/**
 * What an edit changed since the form opened with `initial`; empty when nothing did.
 * Resending untouched dates could bring back a pause that another device has resumed.
 */
export function pausePatch(
  next: { start: DayKey; end: DayKey; label: string },
  initial: HabitPause,
) {
  const patch: { start_date?: DayKey; end_date?: DayKey; label?: string | null } = {};
  if (next.start !== initial.start_date) patch.start_date = next.start;
  if (next.end !== initial.end_date) patch.end_date = next.end;
  if (next.label !== (initial.label ?? "")) patch.label = next.label || null;
  return patch;
}

// Habits that aren't archived, in `position` order.
export const activeHabits = (habits: readonly Habit[]) =>
  habits.filter((habit) => habit.archived_at === undefined).sort(byPosition);
