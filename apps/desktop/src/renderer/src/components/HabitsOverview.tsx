import { useCal } from "@cal/app-core";
import {
  addDays,
  type DayKey,
  dayRange,
  dayStatuses,
  type HabitLog,
  habitStart,
  habitStats,
  streakLabel,
} from "@cal/domain";
import { habitColors } from "@cal/theme";
import { Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useApp } from "../lib/app";
import { hueFor } from "../lib/data";
import { activeHabits } from "../lib/habits";
import { dayNumber, formatWeekday, formatWeekdayMonthDay } from "../lib/time";
import { closeOverlay, openEditHabit, openPauseHabits, ui, useUi } from "../lib/ui";
import { HabitHeatmap } from "./HabitHeatmap";
import { HabitRing } from "./habitRing";
import { pauseTooltip, useHabitControls } from "./PauseHabits";
import { IconButton, Overlay, Segmented, trapTab } from "./ui";

const SPANS = [
  { value: "7", label: "7" },
  { value: "14", label: "14" },
  { value: "21", label: "21" },
] as const;

const textButton = "h-6 rounded-md px-2 text-small text-ink-2 hover:bg-hover active:bg-active";

// Ledger widths in px: the least a name gets, a day, and the strength and streak.
const LEDGER = { name: 112, day: 20, stats: 96 };

const strength = (score: number) => `${Math.round(score * 100)}%`;

/*
 * Habits Overview (the sidebar's Habits heading, or ⌘K): the last days of every habit as
 * a ledger of rings that log like the day strip's, over the year of the selected one.
 */
export function HabitsOverview() {
  const { habitUuid } = useUi((state) => state.habitsOverview);
  const { data, habitToday: today } = useApp();
  const { commands } = useCal();
  const { controls, contextMenu } = useHabitControls();
  const [span, setSpan] = useState<(typeof SPANS)[number]["value"]>("14");
  const [selected, setSelected] = useState(habitUuid);
  const heading = useRef<HTMLHeadingElement>(null);
  const habits = activeHabits(data.habits);
  const shown = habits.find((habit) => habit.uuid === selected) ?? habits[0];
  const log = shown && data.logFor(shown);
  const days = dayRange(addDays(today, 1 - Number(span)), Number(span));

  // Closing to the window hands focus back to whatever had it; a dialog opened from here
  // takes it instead.
  const [opener] = useState(() => document.activeElement);
  useEffect(
    () => () => {
      if (ui.get().overlay === null && opener instanceof HTMLElement && opener.isConnected)
        opener.focus();
    },
    [opener],
  );

  // On open, and once a closed menu has let go of the keys.
  const menuOpen = Boolean(contextMenu);
  useEffect(() => {
    if (!menuOpen) heading.current?.focus();
  }, [menuOpen]);

  return (
    <>
      <Overlay
        onClose={closeOverlay}
        width={720}
        label="Habits Overview"
        onKeyDown={(event) => {
          // ⌘Z takes back a log made here; other keys never reach the calendar behind.
          const undo = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z";
          if (!undo) event.stopPropagation();
          if (event.key === "Escape") closeOverlay();
          else trapTab(event);
        }}
      >
        <div className="flex max-h-[76vh] flex-col">
          <header className="flex items-center gap-2 px-4 pt-4 pb-2">
            <h2
              ref={heading}
              tabIndex={-1}
              className="flex-1 text-title-3 font-semibold text-ink outline-none"
            >
              Habits
            </h2>
            <Segmented label="Days shown" value={span} options={SPANS} onChange={setSpan} />
            <button type="button" className={textButton} onClick={() => openPauseHabits()}>
              Pause…
            </button>
            <IconButton label="New Habit…" onClick={() => commands.run("habit.new")}>
              <Plus size={16} strokeWidth={1.5} absoluteStrokeWidth />
            </IconButton>
          </header>
          {!log ? (
            <p className="px-4 pt-2 pb-6 text-body text-ink-3">No habits yet</p>
          ) : (
            <>
              <div className="min-h-14 overflow-auto px-2 pb-2" data-dense data-ledger>
                {/* Too narrow for the days, header and rows scroll sideways as one. */}
                <div style={{ minWidth: LEDGER.name + days.length * LEDGER.day + LEDGER.stats }}>
                  <div
                    aria-hidden
                    className="sticky top-0 z-10 flex h-8 items-center justify-end bg-raised pr-24 text-center text-caption text-ink-3 tnum"
                  >
                    {days.map((day) => (
                      <span
                        key={day}
                        className={`w-5 shrink-0 leading-3 ${day === today ? "font-semibold text-ink" : ""}`}
                      >
                        {formatWeekday(day).slice(0, 1)}
                        <br />
                        {dayNumber(day)}
                      </span>
                    ))}
                  </div>
                  {habits.map((habit) => (
                    <LedgerRow
                      key={habit.uuid}
                      log={data.logFor(habit)}
                      days={days}
                      selected={habit.uuid === shown.uuid}
                      onSelect={() => setSelected(habit.uuid)}
                      controls={controls}
                    />
                  ))}
                </div>
              </div>
              {/* On the canvas: a missed day's fill would vanish into the panel when dark. */}
              <section className="shrink-0 border-t border-grid bg-canvas px-4 pt-3 pb-4">
                <HabitSummary log={log} />
                <HabitHeatmap log={log} controls={controls} />
              </section>
            </>
          )}
        </div>
      </Overlay>
      {/* Outside the panel, which would clip it. */}
      {contextMenu}
    </>
  );
}

function LedgerRow({
  log,
  days,
  selected,
  onSelect,
  controls,
}: {
  log: HabitLog;
  days: readonly DayKey[];
  selected: boolean;
  onSelect: () => void;
  controls: ReturnType<typeof useHabitControls>["controls"];
}) {
  const { habitToday: today, mode } = useApp();
  const { habit } = log;
  const color = habitColors(hueFor(habit), mode).ring;
  const statuses = dayStatuses(log, days[0] ?? today, today);
  const now = controls(log, today);
  const stats = habitStats(log, today);
  const first = habitStart(log);
  return (
    <div className={`flex h-7 items-center rounded-md ${selected ? "bg-active" : ""}`}>
      <button
        type="button"
        aria-pressed={selected}
        data-ledger-habit={habit.title}
        onClick={onSelect}
        className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-body text-ink"
      >
        <HabitRing
          fraction={now.fraction}
          status={statuses.get(today) ?? "open"}
          color={color}
          segments={now.segments}
        />
        <span className="truncate">{habit.title}</span>
      </button>
      {days.map((day) => {
        const { done, value, target, fraction, segments, pause, onClick, onContextMenu } = controls(
          log,
          day,
        );
        const status = statuses.get(day) ?? "open";
        // Nothing was due: fainter than a miss.
        const off = status === "off" || (status === "missed" && day < first);
        const amount =
          habit.kind === "measure"
            ? ` · ${value}/${target}${habit.unit ? ` ${habit.unit}` : ""}`
            : "";
        const label = `${pause ? pauseTooltip(habit, pause) : habit.title + amount} · ${formatWeekdayMonthDay(day)}`;
        return (
          <button
            type="button"
            key={day}
            title={label}
            aria-label={label}
            aria-pressed={done}
            onClick={onClick}
            onContextMenu={onContextMenu}
            className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full hover:bg-hover ${
              off && fraction === 0 ? "opacity-40" : ""
            }`}
          >
            <HabitRing fraction={fraction} status={status} color={color} segments={segments} />
          </button>
        );
      })}
      <span className="w-24 shrink-0 pr-2 text-right text-caption text-ink-2 tnum">
        {strength(stats.score)} · {streakLabel(stats)}
      </span>
    </div>
  );
}

function HabitSummary({ log }: { log: HabitLog }) {
  const { habitToday } = useApp();
  const { habit } = log;
  const stats = habitStats(log, habitToday);
  return (
    <div className="mb-3 flex items-center gap-2">
      <h3 className="min-w-0 truncate text-body font-semibold text-ink">{habit.title}</h3>
      <p className="flex-1 whitespace-nowrap text-small text-ink-2 tnum">
        {strength(stats.score)} strength · {streakLabel(stats)} streak · {stats.total} total
      </p>
      <button type="button" className={textButton} onClick={() => openEditHabit(habit.uuid)}>
        Edit…
      </button>
      <button
        type="button"
        className={textButton}
        onClick={() => openPauseHabits({ habitUuids: [habit.uuid] })}
      >
        Pause…
      </button>
    </div>
  );
}
