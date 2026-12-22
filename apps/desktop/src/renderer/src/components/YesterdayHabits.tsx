import { useActions } from "@cal/app-core";
import { addDays, type Habit } from "@cal/domain";
import { habitColors } from "@cal/theme";
import { History } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useApp } from "../lib/app";
import { hueFor } from "../lib/data";
import { HabitRing } from "./habitRing";
import { useHabitControls } from "./PauseHabits";

const WIDTH = 240;

/*
 * "Yesterday · 2 open" in the sidebar's Habits, for `habits` missed the day before. It
 * opens a popover that logs or skips each one; the sidebar drops the row with the last.
 */
export function YesterdayHabits({ habits }: { habits: readonly Habit[] }) {
  const { data, habitToday, mode } = useApp();
  const actions = useActions();
  const { controls } = useHabitControls();
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const yesterday = addDays(habitToday, -1);
  const open = at !== null;

  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setAt(null);
    };
    window.addEventListener("pointerdown", away);
    return () => window.removeEventListener("pointerdown", away);
  }, [open]);

  // Keys stay with the popover on open and after the row holding focus has gone.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a shorter list may drop the focused row.
  useEffect(() => {
    if (open && !popover.current?.contains(document.activeElement)) popover.current?.focus();
  }, [open, habits.length]);

  return (
    <div ref={root}>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        data-yesterday
        className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-small text-ink-2 tnum hover:bg-hover"
        onClick={(event) => {
          const { left, bottom } = event.currentTarget.getBoundingClientRect();
          // As tall as its rows, up to the 60vh it scrolls at.
          const height = Math.min(habits.length * 28 + 8, window.innerHeight * 0.6);
          const top = Math.max(16, Math.min(bottom + 4, window.innerHeight - height - 16));
          setAt(open ? null : { left, top });
        }}
      >
        <History size={14} strokeWidth={1.5} absoluteStrokeWidth className="text-ink-3" />
        Yesterday · {habits.length} open
      </button>
      {at && (
        <div
          ref={popover}
          role="dialog"
          aria-label="Yesterday's habits"
          tabIndex={-1}
          onKeyDown={(event) => {
            // ⌘Z takes back a log made here; other keys never reach the calendar behind.
            const undo = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z";
            if (!undo) event.stopPropagation();
            if (event.key === "Escape") {
              setAt(null);
              trigger.current?.focus();
            }
          }}
          className="pop-in fixed z-50 max-h-[60vh] origin-top-left overflow-y-auto rounded-lg bg-raised p-1 shadow-float outline-none"
          style={{ ...at, width: WIDTH }}
        >
          {habits.map((habit) => {
            const { fraction, segments, onClick } = controls(data.logFor(habit), yesterday);
            return (
              <div
                key={habit.uuid}
                className="flex h-7 items-center rounded-md text-body hover:bg-hover"
              >
                <button
                  type="button"
                  title={`Log ${habit.title} for yesterday`}
                  aria-label={`Log ${habit.title} for yesterday`}
                  onClick={onClick}
                  className="flex h-full min-w-0 flex-1 items-center gap-2 pl-2 text-left"
                >
                  <HabitRing
                    fraction={fraction}
                    status="open"
                    color={habitColors(hueFor(habit), mode).ring}
                    segments={segments}
                  />
                  <span className="truncate">{habit.title}</span>
                </button>
                <button
                  type="button"
                  aria-label={`Skip ${habit.title} yesterday`}
                  onClick={() => void actions.skipHabit(habit.uuid, yesterday)}
                  className="h-full px-2 text-small text-ink-3 hover:text-ink"
                >
                  Skip
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
