import { useActions } from "@cal/app-core";
import type { DayKey, Habit, HabitLog, HabitPause } from "@cal/domain";
import { router } from "expo-router";
import { useApp } from "../lib/app";
import { now } from "../lib/clock";
import { useMode } from "../lib/theme";
import { formatMonthDay } from "../lib/time";
import { type ActionItem, showActionSheet } from "../ui/actionSheet";

/*
 * A habit's pause in words, and the long-press menu of the Habits list, for
 * today or another day of the week row. Both match the Mac's (PauseHabits.tsx).
 */

// A skip is one habit's one-day pause with no reason.
export const isSkip = (pause: HabitPause) =>
  Boolean(pause.habit_uuid) && pause.start_date === pause.end_date && !pause.label;

// A habit's own pause wins over an all-habits one on the same day.
export function preferredPause(log: HabitLog, day: DayKey) {
  const pauses = log.pausesOn(day);
  return pauses.find((row) => row.habit_uuid) ?? pauses[0];
}

export const pauseCaption = (pause: HabitPause) =>
  isSkip(pause) ? "Skipped" : `until ${formatMonthDay(pause.end_date)}`;

export function useHabitMenu() {
  const actions = useActions();
  const { data, habitToday: today } = useApp();
  const mode = useMode();

  return (habit: Habit, day: DayKey) => {
    const { uuid } = habit;
    const pause = preferredPause(data.logFor(habit), day);
    const coversToday = pause && pause.start_date <= today && today <= pause.end_date;
    const pauseItems: ActionItem[] = pause
      ? [
          ...(coversToday
            ? [{ label: "Resume Today", run: () => void actions.resumeHabits(today, uuid) }]
            : []),
          {
            label: "Edit Pause…",
            run: () => router.push({ pathname: "/pause", params: { pauseUuid: pause.uuid } }),
          },
          {
            label: !pause.habit_uuid
              ? "Remove All-Habits Pause"
              : isSkip(pause)
                ? "Undo Skip"
                : "Remove Pause",
            run: () => void actions.removePause(pause.uuid),
          },
        ]
      : [
          {
            label: day === today ? "Skip Today" : "Skip This Day",
            run: () => void actions.skipHabit(uuid, day),
          },
          {
            label: "Pause…",
            run: () => router.push({ pathname: "/pause", params: { habitUuid: uuid, start: day } }),
          },
        ];
    const items: ActionItem[] = [
      ...pauseItems,
      { label: "Edit…", run: () => router.push({ pathname: "/habit", params: { uuid } }) },
      {
        label: "Archive",
        run: () =>
          void actions.updateHabit(uuid, { archived_at: now().getTime() }, "Archive Habit"),
      },
    ];
    showActionSheet(habit.title, items, mode);
  };
}
