import { useActions } from "@cal/app-core";
import {
  addDays,
  type DayKey,
  type Habit,
  type HabitLog,
  type HabitPause,
  habitDay,
  isDayKey,
} from "@cal/domain";
import { habitColors } from "@cal/theme";
import { type MouseEvent, useState } from "react";
import { useApp } from "../lib/app";
import { now } from "../lib/clock";
import { hueFor } from "../lib/data";
import { activeHabits, pausePatch } from "../lib/habits";
import { formatMonthDay, formatWeekdayMonthDay } from "../lib/time";
import { showToast } from "../lib/toast";
import { closeOverlay, openEditHabit, openPauseHabits, useUi } from "../lib/ui";
import { HabitRing } from "./habitRing";
import { ContextMenu, Keycaps, type MenuItem, Overlay, Segmented } from "./ui";

const isSkip = (pause: HabitPause) =>
  Boolean(pause.habit_uuid) && pause.start_date === pause.end_date && !pause.label;

// The first day a new pause can start.
const earliestPause = (today: DayKey) => addDays(today, -7);

function preferredPause(log: HabitLog, day: DayKey) {
  const pauses = log.pausesOn(day);
  return pauses.find((row) => row.habit_uuid) ?? pauses[0];
}

export function pauseCaption(pause: HabitPause) {
  return isSkip(pause) ? "Skipped" : `until ${formatMonthDay(pause.end_date)}`;
}

export function pauseTooltip(habit: Habit, pause: HabitPause, canLog = true) {
  const state = isSkip(pause) ? "Skipped" : `Paused ${pauseCaption(pause)}`;
  return [habit.title, state, pause.label, canLog && "Click to log anyway"]
    .filter(Boolean)
    .join(" · ");
}

// Both the sidebar and strip log against the same day and offer the same menu.
// A completed day still has its pause for editing, even though its ring is filled.
export function useHabitControls() {
  const actions = useActions();
  const { data, habitToday: today } = useApp();
  const [menu, setMenu] = useState<{ x: number; y: number; uuid: string; day: DayKey } | null>(
    null,
  );

  function controls(log: HabitLog, day: DayKey) {
    const { habit } = log;
    const state = habitDay(log, day);
    const pause = state.done ? undefined : preferredPause(log, day);
    return {
      ...state,
      pause,
      onContextMenu(event: MouseEvent) {
        event.preventDefault();
        setMenu({ x: event.clientX, y: event.clientY, uuid: habit.uuid, day });
      },
      async onClick(event: MouseEvent) {
        if (day > today) return;
        await actions.logHabit(habit.uuid, day, event.altKey ? state.less : state.next);
        if (!pause || event.altKey || state.next <= 0) return;
        const activeToday = pause.start_date <= today && today <= pause.end_date;
        if (!activeToday) return;
        const skipped = isSkip(pause);
        const message = skipped ? "was skipped today" : `stays paused ${pauseCaption(pause)}`;
        showToast(`Logged. ${habit.title} ${message}.`, {
          label: skipped ? "Undo Skip" : "Resume",
          run: () =>
            void (skipped
              ? actions.removePause(pause.uuid)
              : actions.resumeHabits(today, habit.uuid)),
        });
      },
    };
  }

  function items(habit: Habit, day: DayKey): MenuItem[] {
    const pause = preferredPause(data.logFor(habit), day);
    const uuid = habit.uuid;
    const edit: MenuItem = { label: "Edit…", run: () => openEditHabit(uuid) };
    const archive: MenuItem = {
      label: "Archive",
      divider: true,
      run: () => void actions.updateHabit(uuid, { archived_at: now().getTime() }, "Archive Habit"),
    };
    if (!pause) {
      // No new pause or skip starts further back than the pause form allows.
      if (day < earliestPause(today)) return [edit, archive];
      return [
        {
          label: day === today ? "Skip Today" : "Skip This Day",
          run: () => void actions.skipHabit(uuid, day),
        },
        { label: "Pause…", run: () => openPauseHabits({ habitUuids: [uuid], start: day }) },
        edit,
        archive,
      ];
    }
    const rows: MenuItem[] = [];
    if (pause.start_date <= today && today <= pause.end_date) {
      rows.push({ label: "Resume Today", run: () => void actions.resumeHabits(today, uuid) });
    }
    return [
      ...rows,
      { label: "Edit Pause…", run: () => openPauseHabits({ pauseUuid: pause.uuid }) },
      {
        label: !pause.habit_uuid
          ? "Remove All-Habits Pause"
          : isSkip(pause)
            ? "Undo Skip"
            : "Remove Pause",
        run: () => void actions.removePause(pause.uuid),
      },
      edit,
      archive,
    ];
  }

  const habit = menu && data.habits.find((row) => row.uuid === menu.uuid);
  const contextMenu = menu && habit && (
    <ContextMenu
      x={menu.x}
      y={menu.y}
      onClose={() => setMenu(null)}
      items={items(habit, menu.day)}
    />
  );
  return { controls, contextMenu };
}

const durations = [
  { value: "1", label: "Today" },
  { value: "3", label: "3 days" },
  { value: "7", label: "1 week" },
  { value: "14", label: "2 weeks" },
  { value: "custom", label: "Custom" },
] as const;

const reasons = ["Away", "Sick", "Resting", "Busy", "Personal"];
const inputClass =
  "h-7 rounded-md bg-canvas px-2 text-body text-ink shadow-[inset_0_0_0_1px_var(--cal-edge)] outline-none placeholder:text-ink-3 focus:shadow-[inset_0_0_0_1px_var(--cal-accent)]";

function dateRange(start: DayKey, end: DayKey, today: DayKey) {
  if (start === end) return start === today ? "Today" : formatWeekdayMonthDay(start);
  return `${formatWeekdayMonthDay(start)} – ${formatWeekdayMonthDay(end)}`;
}

export function PauseHabits() {
  const { data } = useApp();
  const { habitUuids, pauseUuid, start } = useUi((state) => state.pauseOptions);
  const pause = data.pauses.find((row) => row.uuid === pauseUuid);
  if (pauseUuid && !pause) {
    return (
      <Overlay
        onClose={closeOverlay}
        width={440}
        label="Edit Pause"
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape") closeOverlay();
        }}
      >
        <div className="flex items-center justify-between p-4 text-body">
          This pause was removed.
          <button
            type="button"
            // biome-ignore lint/a11y/noAutofocus: keep keyboard focus inside the replacement dialog.
            autoFocus
            onClick={closeOverlay}
            className="text-accent"
          >
            Close
          </button>
        </div>
      </Overlay>
    );
  }
  return <PauseForm key={pauseUuid} pause={pause} habitUuids={habitUuids} start={start} />;
}

function PauseForm({
  pause: current,
  habitUuids,
  start: initialStart,
}: {
  pause?: HabitPause;
  habitUuids?: string[];
  start?: DayKey;
}) {
  // Kept from when the form opened: the live row follows edits synced from other devices.
  const [pause] = useState(current);
  const { data, habitToday: today, mode } = useApp();
  const actions = useActions();
  const habits = activeHabits(data.habits);
  // One-day skips already have Undo Skip on the chip and sidebar row.
  const existing = data.pauses
    .filter((row) => row.end_date >= today && !isSkip(row))
    .sort((a, b) => a.start_date.localeCompare(b.start_date));
  const scopeTitle = (row: HabitPause) =>
    row.habit_uuid
      ? (data.habits.find((habit) => habit.uuid === row.habit_uuid)?.title ?? "Unknown habit")
      : "All habits";

  const [scope, setScope] = useState(habitUuids?.length ? "choose" : "all");
  const [selected, setSelected] = useState(habitUuids ?? []);
  const otherDay = initialStart && initialStart !== today;
  const [duration, setDuration] = useState(pause || otherDay ? "custom" : "1");
  const [from, setFrom] = useState(pause?.start_date ?? initialStart ?? today);
  const [until, setUntil] = useState(
    pause?.end_date ?? (otherDay ? addDays(initialStart, 6) : today),
  );
  const [reason, setReason] = useState(reasons.find((value) => value === pause?.label));
  const [note, setNote] = useState(reason ? "" : (pause?.label ?? ""));
  const custom = duration === "custom";
  const start = custom ? from : today;
  const end = custom ? until : addDays(today, Number(duration) - 1);
  const earliest = earliestPause(today);
  // A long-running pause can keep its original start while its end or reason changes.
  const validStart = start === pause?.start_date || start >= earliest;
  const validDates = isDayKey(start) && isDayKey(end) && validStart && start <= end;
  const chosen = habits.filter((habit) => selected.includes(habit.uuid)).map((habit) => habit.uuid);
  const valid = validDates && (!!pause || scope === "all" || chosen.length > 0);
  const title = pause ? "Edit Pause" : "Pause Habits";
  const submit = pause ? "Save" : "Pause";

  function save() {
    if (!valid) return;
    const label = reason || note.trim();
    if (pause) {
      const patch = pausePatch({ start, end, label }, pause);
      if (Object.keys(patch).length > 0) void actions.updatePause(pause.uuid, patch);
    } else {
      void actions.pauseHabits({
        habitUuids: scope === "choose" ? chosen : undefined,
        start,
        end,
        label: label || undefined,
      });
    }
    closeOverlay();
  }

  return (
    <Overlay
      onClose={closeOverlay}
      width={440}
      label={title}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape") closeOverlay();
        else if (
          event.key === "Enter" &&
          !event.nativeEvent.isComposing &&
          (event.metaKey ||
            event.ctrlKey ||
            !(event.target instanceof Element && event.target.closest("[data-native-enter]")))
        )
          save();
        else return;
        event.preventDefault();
      }}
    >
      <div className="flex max-h-[76vh] flex-col">
        <div className="flex flex-col gap-3 overflow-y-auto p-4">
          <h2
            className="text-title-3 font-semibold text-ink outline-none"
            tabIndex={-1}
            ref={focusHeading}
          >
            {title}
          </h2>
          <div className="flex min-h-7 items-center gap-2">
            <span className="w-14 shrink-0 text-small text-ink-2">Scope</span>
            {pause ? (
              <span className="truncate text-body">{scopeTitle(pause)}</span>
            ) : (
              <Segmented
                label="Scope"
                value={scope}
                options={[
                  { value: "all", label: "All habits" },
                  { value: "choose", label: "Choose" },
                ]}
                onChange={setScope}
              />
            )}
          </div>
          {!pause && scope === "choose" && (
            <div className="pl-16">
              {habits.length === 0 && <p className="text-small text-ink-3">No habits yet</p>}
              {habits.map((habit) => {
                const checked = selected.includes(habit.uuid);
                const toggle = () =>
                  setSelected(
                    checked
                      ? selected.filter((uuid) => uuid !== habit.uuid)
                      : [...selected, habit.uuid],
                  );
                return (
                  <label
                    className="flex h-7 items-center gap-2 rounded-md px-1 text-body hover:bg-hover"
                    key={habit.uuid}
                  >
                    <HabitRing
                      fraction={0}
                      status="open"
                      color={habitColors(hueFor(habit), mode).ring}
                    />
                    <span className="min-w-0 flex-1 truncate">{habit.title}</span>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={toggle}
                      className="size-3.5 shrink-0 cursor-default accent-accent"
                    />
                  </label>
                );
              })}
              {chosen.length === 0 && habits.length > 0 && (
                <p className="text-small text-ink-3">Choose at least one habit.</p>
              )}
            </div>
          )}
          <div className="flex flex-col gap-2">
            {!pause && (
              <div className="flex min-h-7 items-center gap-2">
                <span className="w-14 shrink-0 text-small text-ink-2">Duration</span>
                <Segmented
                  label="Duration"
                  value={duration}
                  options={durations}
                  onChange={setDuration}
                />
              </div>
            )}
            {custom && (
              <div className="flex gap-3 text-small text-ink-2">
                <label className="flex min-w-0 flex-1 items-center gap-2">
                  From
                  <input
                    type="date"
                    className={`${inputClass} min-w-0 flex-1 tnum`}
                    min={from === pause?.start_date && from < earliest ? from : earliest}
                    value={from}
                    onChange={(event) => setFrom(event.target.value)}
                  />
                </label>
                <label className="flex min-w-0 flex-1 items-center gap-2">
                  Until
                  <input
                    type="date"
                    className={`${inputClass} min-w-0 flex-1 tnum`}
                    min={from}
                    value={until}
                    onChange={(event) => setUntil(event.target.value)}
                  />
                </label>
              </div>
            )}
            <p className="pl-16 text-small text-ink-3 tnum">
              {validDates
                ? `${dateRange(start, end, today)} · back ${formatWeekdayMonthDay(addDays(end, 1))}`
                : isDayKey(start) && !validStart
                  ? "A pause can start up to 7 days back."
                  : !isDayKey(start) || !isDayKey(end)
                    ? "Choose valid start and end dates."
                    : "Choose an end date on or after the start."}
            </p>
          </div>
          <div className="flex flex-col gap-2">
            <div className="flex min-h-7 items-center gap-2">
              <span className="w-14 shrink-0 text-small text-ink-2">Reason</span>
              <div className="flex flex-wrap gap-1">
                {reasons.map((value) => (
                  <button
                    type="button"
                    key={value}
                    aria-pressed={reason === value}
                    className={`h-6 rounded-full px-2 text-small hover:bg-active hover:text-ink ${reason === value ? "bg-accent-soft text-accent" : "bg-hover text-ink-2"}`}
                    onClick={() => {
                      setNote("");
                      setReason(value === reason ? undefined : value);
                    }}
                  >
                    {value}
                  </button>
                ))}
              </div>
            </div>
            <input
              className={`${inputClass} ml-16`}
              value={note}
              placeholder="Or a note"
              aria-label="Optional note"
              onChange={(event) => {
                setReason(undefined);
                setNote(event.target.value);
              }}
            />
          </div>
          {!pause && existing.length > 0 && (
            <section data-native-enter>
              <h3 className="text-small text-ink-2">Existing pauses</h3>
              {existing.map((row) => {
                const dates =
                  row.start_date === row.end_date
                    ? formatMonthDay(row.start_date)
                    : `${formatMonthDay(row.start_date)} – ${formatMonthDay(row.end_date)}`;
                const detail = [dates, row.label].filter(Boolean).join(" · ");
                return (
                  <div key={row.uuid} className="flex h-7 items-center gap-1 text-small">
                    <span
                      className="min-w-0 flex-1 truncate tnum"
                      title={`${scopeTitle(row)} · ${detail}`}
                    >
                      {scopeTitle(row)} <span className="text-caption text-ink-3">{detail}</span>
                    </span>
                    <button
                      type="button"
                      className="h-6 shrink-0 rounded-md px-1 text-ink-2 hover:bg-hover"
                      onClick={() => openPauseHabits({ pauseUuid: row.uuid })}
                    >
                      Edit…
                    </button>
                    <button
                      type="button"
                      className="h-6 shrink-0 rounded-md px-1 text-ink-2 hover:bg-hover"
                      onClick={(event) => {
                        event.currentTarget
                          .closest<HTMLElement>("[role=dialog]")
                          ?.querySelector<HTMLElement>("h2")
                          ?.focus();
                        void actions.removePause(row.uuid);
                      }}
                    >
                      Remove
                    </button>
                  </div>
                );
              })}
            </section>
          )}
        </div>
        <div className="flex h-11 shrink-0 items-center gap-4 border-t border-grid px-4 text-caption text-ink-3">
          <span className="flex items-center gap-1">
            <Keycaps binding="enter" /> {submit}
          </span>
          <span className="flex items-center gap-1">
            <Keycaps binding="escape" /> Cancel
          </span>
          <span className="flex-1" />
          <button
            type="button"
            data-native-enter
            onClick={closeOverlay}
            className="h-7 rounded-md px-3 text-small font-medium text-ink shadow-[inset_0_0_0_1px_var(--cal-edge)] hover:bg-hover"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={save}
            disabled={!valid}
            className="h-7 rounded-md bg-accent-solid px-3 text-small font-medium text-white enabled:hover:brightness-95 disabled:bg-active disabled:text-ink-3"
          >
            {submit}
          </button>
        </div>
      </div>
    </Overlay>
  );
}

// Start on the heading so Enter submits and Escape cancels before any clicks.
function focusHeading(heading: HTMLHeadingElement | null) {
  heading?.focus();
}
