import {
  addDays,
  type DayKey,
  type HabitLog,
  type HeatDay,
  type HeatLevel,
  habitDay,
  heatMonths,
  heatWeeks,
} from "@cal/domain";
import { heatColors } from "@cal/theme";
import { type CSSProperties, type KeyboardEvent, useEffect, useMemo, useRef } from "react";
import { useApp } from "../lib/app";
import { hueFor } from "../lib/data";
import { formatMonthShort, formatWeekday, formatWeekdayMonthDay } from "../lib/time";
import { pauseCaption, type useHabitControls } from "./PauseHabits";

const CELL = 10;
const PITCH = CELL + 2;

// Arrow keys move a day down a column, or a week across.
const ARROWS: Record<string, number> = {
  ArrowUp: -1,
  ArrowDown: 1,
  ArrowLeft: -7,
  ArrowRight: 7,
};

/*
 * A habit's year (PLAN §5.4): 53 weeks as columns, each day a cell in the habit's hue,
 * stronger for a fuller day. Missed days are only a quiet fill, never red. A cell logs
 * its day and right-clicks to the same menu as the day strip. Without room for the year
 * it scrolls sideways, starting from this week.
 */
export function HabitHeatmap({
  log,
  controls,
}: {
  log: HabitLog;
  controls: ReturnType<typeof useHabitControls>["controls"];
}) {
  const { habitToday: today, mode } = useApp();
  const weeks = useMemo(() => heatWeeks(log, today), [log, today]);
  const fills = heatColors(hueFor(log.habit), mode);

  // The observer also reports once on start, so this places a newly shown habit too.
  const scroller = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: back to this week on each habit.
  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      element.scrollLeft = element.scrollWidth;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [log.habit.uuid]);

  function move(event: KeyboardEvent<HTMLDivElement>) {
    const step = ARROWS[event.key];
    const day = event.target instanceof HTMLElement && event.target.dataset.day;
    if (!step || !day) return;
    event.preventDefault();
    event.currentTarget
      .querySelector<HTMLButtonElement>(`[data-day='${addDays(day, step)}']`)
      ?.focus();
  }

  return (
    <div className="flex gap-2 text-caption text-ink-3" data-heatmap>
      <div aria-hidden className="w-6 shrink-0 pt-4">
        {weeks[0]?.map(({ day }, row) => (
          <div key={day} className="flex items-center" style={{ height: PITCH }}>
            {row % 2 === 0 && formatWeekday(day)}
          </div>
        ))}
      </div>
      {/* The padding keeps the edge cells' focus rings from being clipped. */}
      <div ref={scroller} className="-m-1 min-w-0 flex-1 overflow-x-auto p-1">
        <div className="relative w-max pt-4">
          {heatMonths(weeks).map(({ column, day }) => (
            <span
              aria-hidden
              key={day}
              className="absolute top-0 whitespace-nowrap"
              style={{ left: column * PITCH }}
            >
              {formatMonthShort(day)}
            </span>
          ))}
          {/* biome-ignore lint/a11y/useSemanticElements: a grid of buttons, not a fieldset. */}
          <div
            role="group"
            aria-label={`${log.habit.title}, past year`}
            className="grid grid-flow-col gap-[2px]"
            style={{ gridTemplateRows: `repeat(7, ${CELL}px)`, gridAutoColumns: CELL }}
            onKeyDown={move}
          >
            {weeks.flat().map(({ day, level }: HeatDay) => {
              if (!level) return <span key={day} />;
              const { done, pause, onClick, onContextMenu } = controls(log, day);
              const text = pause ? `Paused ${pauseCaption(pause)}` : levelText(log, day, level);
              const label = `${formatWeekdayMonthDay(day)}, ${day.slice(0, 4)} · ${text}`;
              return (
                <button
                  type="button"
                  key={day}
                  data-day={day}
                  data-level={level}
                  // One tab stop, on today; the arrow keys reach the rest.
                  tabIndex={day === today ? 0 : -1}
                  title={label}
                  aria-label={label}
                  aria-pressed={done}
                  onClick={onClick}
                  onContextMenu={onContextMenu}
                  className="rounded-[2px] hover:outline-1 hover:outline-ink-3 hover:outline-offset-0"
                  style={cellStyle(level, fills, day === today)}
                />
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function cellStyle(
  level: HeatLevel,
  fills: ReturnType<typeof heatColors>,
  today: boolean,
): CSSProperties {
  if (level === "paused")
    return { border: `1px dashed var(--cal-${today ? "ink-2" : "edge-strong"})` };
  const ring = today ? "ink-2" : level === "off" || level === "open" ? "grid" : undefined;
  return {
    background:
      level === "missed"
        ? "var(--cal-hover)"
        : level === "off" || level === "open"
          ? undefined
          : fills[level],
    boxShadow: ring && `inset 0 0 0 1px var(--cal-${ring})`,
  };
}

// What a day came to: "20/20 min", "Done", "Missed".
function levelText(log: HabitLog, day: DayKey, level: HeatLevel) {
  const { habit } = log;
  const { value, target } = habitDay(log, day);
  if (habit.kind === "measure" && value > 0)
    return `${value}/${target}${habit.unit ? ` ${habit.unit}` : ""}`;
  switch (level) {
    case "done":
      return "Done";
    case "covered":
      return "Covered";
    case "missed":
      return "Missed";
    case "open":
      return "Open";
    default:
      return "Not due";
  }
}
