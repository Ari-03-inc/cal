import { useCal } from "@cal/app-core";
import {
  type DayKey,
  dayStatuses,
  type Habit,
  type HabitLog,
  habitDay,
  quotaProgress,
  startOfMonth,
  startOfWeek,
} from "@cal/domain";
import { habitColors } from "@cal/theme";
import { Plus } from "lucide-react";
import { useApp } from "../../lib/app";
import { hueFor } from "../../lib/data";
import { activeHabits } from "../../lib/habits";
import { HabitRing, InitialRing, QuotaPips } from "../habitRing";
import { pauseTooltip, useHabitControls } from "../PauseHabits";
import { ringLabels } from "./habitLabels";

/*
 * Habit chips under the day headers (PLAN §5.4 "day strip"): a ring per habit per
 * day that fills as it's done. A click logs the day: one more time for a times-a-day
 * habit (its ring is split into that many arcs), done for the rest, and it clears a day
 * that's already full; ⌥-click takes one time back. Days after today can't be logged.
 * Narrow columns show rings only, each in its habit's hue with the habit's initial
 * inside (see ringLabels), and the title and progress on hover. Today's chip shows a
 * weekly quota as dots. Today's column (the first if today isn't shown) ends with a
 * dashed + for New Habit…; with no habits it holds an "Add a habit" pill instead.
 */
export function HabitStrip({
  days,
  columnWidth,
}: {
  days: readonly DayKey[];
  columnWidth: number;
}) {
  const { data, today: calendarToday, habitToday: today, mode } = useApp();
  const { controls, contextMenu } = useHabitControls();
  const habits = activeHabits(data.habits).filter((habit) => habit.display === "strip");
  const compact = columnWidth < 60 * habits.length + 16;
  const anchor = days.includes(calendarToday) ? calendarToday : days[0];

  const logs = habits.map(data.logFor);
  const statuses = logs.map((log) => dayStatuses(log, days[0] ?? today, today));
  const letters = ringLabels(habits.map((habit) => habit.title));

  return (
    <div className="flex min-w-0 flex-1">
      {days.map((day) => (
        <div key={day} className="flex min-w-0 flex-1 flex-wrap gap-1 px-2 py-1">
          {logs.map((log, index) => {
            const { habit } = log;
            const { value, done, fraction, segments, pause, onClick, onContextMenu } = controls(
              log,
              day,
            );
            const status = pause
              ? "paused"
              : day > today
                ? "future"
                : (statuses[index]?.get(day) ?? "open");
            const colors = habitColors(hueFor(habit), mode);
            const hover = day <= today ? "hover:bg-hover" : "";
            const quota = quotaProgress(log, day);
            const title = pause
              ? pauseTooltip(habit, pause, day <= today)
              : tooltip(log, day, today, quota);
            // Today's chip shows a weekly quota as dots, one per time owed.
            const weekly = habit.schedule === "quota" && habit.quota_period !== "month";
            const pips = weekly && !pause && day === today ? (quota?.target ?? 0) : 0;
            if (compact) {
              return (
                <button
                  type="button"
                  key={habit.uuid}
                  title={title}
                  // The ring only has room for an initial; the name is the habit's.
                  aria-label={title}
                  aria-pressed={done}
                  aria-disabled={day > today || undefined}
                  onClick={onClick}
                  onContextMenu={onContextMenu}
                  className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${hover}`}
                >
                  <InitialRing
                    letter={letters[index] ?? ""}
                    fraction={fraction}
                    segments={segments}
                    status={status}
                    colors={colors}
                  />
                </button>
              );
            }
            return (
              <button
                type="button"
                key={habit.uuid}
                title={title}
                aria-pressed={done}
                aria-disabled={day > today || undefined}
                onClick={onClick}
                onContextMenu={onContextMenu}
                className={`flex h-5 shrink-0 items-center gap-1 rounded-full pr-2 pl-1 text-caption font-medium tnum ${
                  done ? "" : pause ? `text-ink-3 ${hover}` : "bg-hover text-ink-2"
                }`}
                style={done ? { background: colors.fill, color: colors.label } : undefined}
              >
                <HabitRing
                  fraction={fraction}
                  status={status}
                  color={colors.ring}
                  segments={segments}
                />
                <span className="truncate">{label(habit, value, done)}</span>
                {pips > 0 && (
                  <QuotaPips count={quota?.count ?? 0} total={pips} color={colors.ring} />
                )}
              </button>
            );
          })}
          {day === anchor && <AddHabit pill={habits.length === 0 && columnWidth >= 112} />}
        </div>
      ))}
      {contextMenu}
    </div>
  );
}

// The dashed control that runs New Habit…: a 20px round + after the chips, or the
// "Add a habit" pill an empty strip shows in a column wide enough for it.
function AddHabit({ pill }: { pill: boolean }) {
  const { commands } = useCal();
  const dashed =
    "flex h-5 shrink-0 items-center rounded-full border border-edge-strong border-dashed text-ink-2 transition-colors duration-100 hover:bg-hover hover:duration-0";
  const plus = <Plus size={12} strokeWidth={1.5} absoluteStrokeWidth className="shrink-0" />;
  if (pill) {
    return (
      <button
        type="button"
        onClick={() => commands.run("habit.new")}
        className={`${dashed} gap-1 pr-2 pl-1.5 text-caption font-medium`}
        data-add-habit
      >
        {plus}
        Add a habit
      </button>
    );
  }
  return (
    <button
      type="button"
      aria-label="New Habit…"
      title="New Habit…"
      onClick={() => commands.run("habit.new")}
      className={`${dashed} w-5 justify-center`}
      data-add-habit
    >
      {plus}
    </button>
  );
}

// "Gym", or "Read 15/20" for a day that's part-way.
const label = (habit: Habit, value: number, done: boolean) =>
  habit.kind === "measure" && !done && value > 0
    ? `${habit.title} ${value}/${habit.target ?? 1}`
    : habit.title;

// A chip's hover text: "Read · 15/20 min", "Gym · 2/5 this week", or both parts.
function tooltip(
  log: HabitLog,
  day: DayKey,
  today: DayKey,
  quota: ReturnType<typeof quotaProgress>,
) {
  const { habit } = log;
  const parts = [habit.title];
  if (habit.kind === "measure") {
    const { value, target } = habitDay(log, day);
    parts.push(`${value}/${target}${habit.unit ? ` ${habit.unit}` : ""}`);
  }
  if (quota) {
    const month = habit.quota_period === "month";
    const start = (date: DayKey) => (month ? startOfMonth(date) : startOfWeek(date, log.weekStart));
    const which = start(day) === start(today) ? "this" : "that";
    parts.push(`${quota.count}/${quota.target} ${which} ${month ? "month" : "week"}`);
  }
  return parts.join(" · ");
}
