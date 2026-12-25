import { useActions, useCal } from "@cal/app-core";
import { dayStatuses, habitProgress, habitStats, missedYesterday } from "@cal/domain";
import { habitColors } from "@cal/theme";
import { Pause, Plus } from "lucide-react";
import { useApp } from "../lib/app";
import { hueFor } from "../lib/data";
import { activeHabits } from "../lib/habits";
import { formatMonthDay } from "../lib/time";
import { openHabitsOverview, openPauseHabits } from "../lib/ui";
import { HabitRing } from "./habitRing";
import { pauseCaption, pauseTooltip, useHabitControls } from "./PauseHabits";
import { ROW } from "./Sidebar";
import { YesterdayHabits } from "./YesterdayHabits";

const headerButton =
  "flex h-6 w-6 items-center justify-center rounded-md text-ink-2 opacity-0 transition-opacity duration-100 group-hover/habits:opacity-100 group-focus-within/habits:opacity-100 hover:bg-hover hover:duration-0 active:bg-active";

// Today's rings log just like the strip. A global pause gets one shared caption.
export function HabitList() {
  const { data, habitToday: today, mode } = useApp();
  const actions = useActions();
  const { commands } = useCal();
  const { controls, contextMenu } = useHabitControls();
  const habits = activeHabits(data.habits);
  const missed = missedYesterday(habits, data.logFor, today);
  const global = data.pauses.find(
    (row) => !row.habit_uuid && row.start_date <= today && today <= row.end_date,
  );
  return (
    <section className="group/habits mt-5" data-habit-list>
      <div className="flex h-7 items-center pl-2 text-small text-ink-3">
        <button
          type="button"
          title="Habits Overview"
          onClick={() => openHabitsOverview()}
          className="h-full flex-1 text-left hover:text-ink"
        >
          Habits
        </button>
        <button
          type="button"
          aria-label="Pause Habits…"
          title="Pause Habits…"
          onClick={() => commands.run("habit.pause")}
          className={headerButton}
        >
          <Pause size={14} strokeWidth={1.5} absoluteStrokeWidth />
        </button>
        <button
          type="button"
          aria-label="New Habit…"
          title="New Habit…"
          onClick={() => commands.run("habit.new")}
          className={headerButton}
        >
          <Plus size={14} strokeWidth={1.5} absoluteStrokeWidth />
        </button>
      </div>
      {global && (
        <div className="group/pause flex h-7 items-center rounded-md px-2 text-small hover:bg-hover">
          <button
            type="button"
            className="flex h-full min-w-0 flex-1 items-center gap-2 text-left text-ink-2 tnum"
            title={[`Paused until ${formatMonthDay(global.end_date)}`, global.label]
              .filter(Boolean)
              .join(" · ")}
            onClick={() => openPauseHabits({ pauseUuid: global.uuid })}
          >
            <Pause
              size={14}
              strokeWidth={1.5}
              absoluteStrokeWidth
              className="shrink-0 text-ink-3"
            />
            <span className="truncate">
              Paused until {formatMonthDay(global.end_date)}
              {global.label && <span className="text-ink-3"> · {global.label}</span>}
            </span>
          </button>
          <button
            type="button"
            className="hidden h-full pl-1 text-accent group-hover/pause:block group-focus-within/pause:block"
            onClick={() => void actions.resumeHabits(today)}
          >
            Resume
          </button>
        </div>
      )}
      {missed.length > 0 && <YesterdayHabits habits={missed} />}
      {habits.length === 0 ? (
        <p className="flex h-7 items-center px-2 text-small text-ink-3">No habits yet</p>
      ) : (
        <ul>
          {habits.map((habit) => {
            const log = data.logFor(habit);
            const { done, fraction, segments, pause, onClick, onContextMenu } = controls(
              log,
              today,
            );
            const status = dayStatuses(log, today, today).get(today) ?? "open";
            const progress = pause
              ? pause.habit_uuid && pauseCaption(pause)
              : habitProgress(log, today);
            const { score, streak, streakUnit } = habitStats(log, today);
            const strength = `${Math.round(score * 100)}% strength · ${streak} ${streakUnit} streak`;
            return (
              <li key={habit.uuid}>
                <button
                  type="button"
                  title={pause ? `${pauseTooltip(habit, pause)} · ${strength}` : strength}
                  aria-pressed={done}
                  onClick={onClick}
                  onContextMenu={onContextMenu}
                  className={`${ROW} hover:bg-hover ${pause ? "text-ink-3" : "text-ink"}`}
                >
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                    <HabitRing
                      fraction={fraction}
                      status={status}
                      color={habitColors(hueFor(habit), mode).ring}
                      segments={segments}
                    />
                  </span>
                  <span className="flex-1 truncate">{habit.title}</span>
                  {progress && <span className="text-caption text-ink-3 tnum">{progress}</span>}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {contextMenu}
    </section>
  );
}
