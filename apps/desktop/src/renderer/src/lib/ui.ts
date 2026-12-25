import {
  addDays,
  addMonths,
  type DayKey,
  dayRange,
  type SmartList,
  startOfMonth,
  startOfWeek,
  toDayKey,
} from "@cal/domain";
import type { MeetingEventRef } from "../../../shared/meetings";
import { createStore, useStore } from "./store";
import { sameYear, startOfYear } from "./year";

/*
 * What the window is showing: the calendar view and its first day, which list the
 * to-do pane shows, what's selected, and which overlay is open. Views read it with
 * `useUi`; commands and pointer handlers write it through the helpers below.
 */

export type View =
  | { kind: "days"; count: number }
  | { kind: "month" }
  | { kind: "year" }
  // A list of `span` days from the anchor, which grows as it's scrolled.
  | { kind: "agenda"; span: number };

// A sidebar entry: a smart list, or one project or area.
export type ListId = SmartList | `project:${string}` | `area:${string}`;

export type Selection =
  | { kind: "task"; uuid: string }
  | { kind: "block"; uuid: string }
  | { kind: "event"; id: string };

export type Overlay =
  | "palette"
  | "shortcuts"
  | "quickEntry"
  | "signIn"
  | "when"
  | "move"
  | "newHabit"
  | "editHabit"
  | "pauseHabits"
  | "habitsOverview"
  | "settings"
  | "zonePicker"
  | "welcome"
  | "recordSetup"
  | "meetingNotes"
  | "proposal";

export type SettingsSection =
  | "general"
  | "appearance"
  | "grid"
  | "zones"
  | "calendars"
  | "account"
  | "ai"
  | "meetings"
  | "connectedApps"
  | "shortcuts"
  | "about";

// Why the zone picker is open: to add a column, swap the zone of column `index` (or
// the primary zone when `index` is absent), travel (`Z`), or set an event's zone.
export type ZonePickerPurpose =
  | { kind: "add" }
  | { kind: "change"; index?: number }
  | { kind: "travel" }
  | { kind: "event" };

export interface PauseOptions {
  start?: DayKey;
  habitUuids?: string[];
  pauseUuid?: string;
}

export interface HabitsOverviewOptions {
  // The habit whose year shows; the first one without it.
  habitUuid?: string;
}

export interface MeetingNotesOptions {
  // The recording to show, without the list of the others; the list and the newest without it.
  meetingId?: string;
}

// What the recording about to be set up is of; nothing for one started on its own.
export interface RecordSetupOptions {
  title?: string;
  // The call to join along with it.
  call?: { url: string; service: string };
  event?: MeetingEventRef;
}

export interface UiState {
  view: View;
  // First visible day (days view) or any day of the visible month or year.
  anchor: DayKey;
  sidebar: boolean;
  tasks: boolean;
  list: ListId;
  selection: Selection | null;
  overlay: Overlay | null;
  pauseOptions: PauseOptions;
  habitsOverview: HabitsOverviewOptions;
  // The habit the "editHabit" overlay edits.
  editHabitUuid: string | null;
  meetingNotes: MeetingNotesOptions;
  // Counts its openings, so one over another shows what it was opened for.
  meetingNotesKey: number;
  recordSetup: RecordSetupOptions;
  // Counts its openings, so one over another starts from a fresh form.
  recordSetupKey: number;
  // The change proposed over Remote MCP that the "proposal" overlay reviews.
  proposalId: string | null;
  // Counts its openings, so its link followed again loads it again.
  proposalKey: number;
  // The to-do open as a card (lib/card.ts); clearing it closes and saves the card.
  editing: string | null;
  // The project or area whose sidebar row is being renamed, and the list to go back to
  // if it was new and gets discarded (Escape or an empty title).
  renaming: { uuid: string; back: ListId } | null;
  // Set after a jump (T, `.`) so the grid can flash the target day once.
  flashDay: DayKey | null;
  // Counts jumps to a day, so the agenda goes back to its top on one to where it starts.
  jumps: number;
  // First day of the week (0 = Sunday), mirrored from the account setting so view
  // helpers can read it without a settings handle.
  weekStart: number;
  settingsSection: SettingsSection;
  zonePicker: ZonePickerPurpose;
  // The zone the grid shows while travelling (`Z`); null when not travelling.
  travelZone: string | null;
}

const WEEK = 7;

export const ui = createStore<UiState>({
  view: { kind: "days", count: WEEK },
  anchor: startOfWeek(toDayKey(new Date())),
  sidebar: true,
  tasks: true,
  list: "today",
  selection: null,
  overlay: null,
  pauseOptions: {},
  habitsOverview: {},
  editHabitUuid: null,
  meetingNotes: {},
  meetingNotesKey: 0,
  recordSetup: {},
  recordSetupKey: 0,
  proposalId: null,
  proposalKey: 0,
  editing: null,
  renaming: null,
  flashDay: null,
  jumps: 0,
  weekStart: 1,
  settingsSection: "general",
  zonePicker: { kind: "add" },
  travelZone: null,
});

export const useUi = <R>(select: (state: UiState) => R) => useStore(ui, select);

// Whether the view on screen holds `today`.
function showsToday({ view, anchor }: UiState, today: DayKey) {
  if (view.kind === "days") return dayRange(anchor, view.count).includes(today);
  if (view.kind === "agenda") return dayRange(anchor, view.span).includes(today);
  return view.kind === "month" ? anchor.slice(0, 7) === today.slice(0, 7) : sameYear(anchor, today);
}

/**
 * Shows `count` days. A week starts on the configured weekday. Narrower spans start on
 * today when it's in view (week → day lands on today, like Notion), else keep their
 * first day (a month's or a year's first day).
 */
export function showDays(count: number, today: DayKey, from?: DayKey) {
  ui.set((state) => {
    const { anchor, view, weekStart } = state;
    const first =
      view.kind === "month"
        ? startOfMonth(anchor)
        : view.kind === "year"
          ? startOfYear(anchor)
          : anchor;
    const base = from ?? (showsToday(state, today) ? today : first);
    return {
      view: { kind: "days", count },
      anchor: count === WEEK ? startOfWeek(base, weekStart) : base,
    };
  });
}

/**
 * Applies a new first day of the week, re-aligning the week view to it: to today's week
 * when today is showing, otherwise to the week that shares the most days with the old one.
 */
export function setWeekStart(weekStart: number, today: DayKey) {
  ui.set(({ view, anchor }) => {
    if (view.kind !== "days" || view.count !== WEEK) return { weekStart };
    const base = dayRange(anchor, WEEK).includes(today) ? today : addDays(anchor, 3);
    return { weekStart, anchor: startOfWeek(base, weekStart) };
  });
}

// Window-size defaults: panes hide on narrow windows and come back when there's room.
export const COMPACT_WIDTH = 1100;
export const TIGHT_WIDTH = 900;

// Shows the anchor's month. From the year view: today's month when today is in that
// year, else January.
export function showMonth(today: DayKey) {
  ui.set((state) => ({
    view: { kind: "month" },
    anchor:
      state.view.kind !== "year"
        ? state.anchor
        : showsToday(state, today)
          ? today
          : startOfYear(state.anchor),
  }));
}

// Shows the year holding today when the view shows today, else the anchor's year.
export function showYear(today: DayKey) {
  ui.set((state) => ({
    view: { kind: "year" },
    anchor: showsToday(state, today) ? today : state.anchor,
  }));
}

// How many days the agenda starts with, adds when scrolled to its end, and stops at.
const AGENDA = { step: 30, max: 366 };

// Lists the days from today when it's in view, else from the anchor.
export function showAgenda(today: DayKey) {
  ui.set((state) => ({
    view: { kind: "agenda", span: AGENDA.step },
    anchor: showsToday(state, today) ? today : state.anchor,
  }));
}

// Adds days to the end of the agenda; false once it's as long as it gets.
export function extendAgenda() {
  const { view } = ui.get();
  if (view.kind !== "agenda" || view.span >= AGENDA.max) return false;
  ui.set({ view: { kind: "agenda", span: Math.min(AGENDA.max, view.span + AGENDA.step) } });
  return true;
}

// Moves by the visible span: N days, a month, or a year; a week in the agenda.
export function moveView(direction: 1 | -1) {
  ui.set(({ view, anchor }) => ({
    anchor:
      view.kind === "month"
        ? addMonths(anchor, direction)
        : view.kind === "year"
          ? addMonths(anchor, direction * 12)
          : addDays(anchor, direction * (view.kind === "agenda" ? WEEK : view.count)),
  }));
}

// `J`/`K`: a week on, or a year in the year view, where a week wouldn't show.
export function moveWeek(direction: 1 | -1) {
  ui.set(({ view, anchor }) => ({
    anchor:
      view.kind === "year" ? addMonths(anchor, direction * 12) : addDays(anchor, direction * WEEK),
  }));
}

// `T`: jump to today. `leftAlign` keeps the span but puts today first (also ⌥T). The mini
// month jumps to any day the same way: the week holding it, or a span starting on it.
export function goToday(today: DayKey, leftAlign = false) {
  ui.set(({ view, weekStart, jumps }) => ({
    jumps: jumps + 1,
    anchor:
      view.kind === "days" && view.count === WEEK && !leftAlign
        ? startOfWeek(today, weekStart)
        : today,
    flashDay: today,
  }));
}

/**
 * Keeps a numbered view on today when the date rolls over (midnight, or waking from
 * sleep days later). A view whose days (`shown`) held the old today now starts on the
 * new one. A view paged away from today stays put, and so do the week, month and year
 * views, which keep their own alignment.
 */
export function followToday(previous: DayKey, today: DayKey, shown: readonly DayKey[]) {
  const { view } = ui.get();
  // The agenda follows only while it starts on today; one paged back keeps its place.
  const follows =
    view.kind === "days"
      ? view.count !== WEEK && shown.includes(previous)
      : view.kind === "agenda" && shown[0] === previous;
  if (follows) ui.set({ anchor: today });
}

/**
 * Shows `day` in the calendar and flashes it: a click in the mini month or the year view.
 * The year view, and a week or month that hides `day` as a weekend (`hiddenWeekend`),
 * give way to a span that shows it: the week holding it, or the day alone.
 */
export function jumpTo(day: DayKey, today: DayKey, hiddenWeekend: boolean) {
  const { view } = ui.get();
  if (view.kind === "year") showDays(hiddenWeekend ? 1 : WEEK, today, day);
  else if (
    hiddenWeekend &&
    (view.kind === "month" || (view.kind === "days" && view.count === WEEK))
  ) {
    showDays(1, today, day);
  }
  goToday(day);
}

// Shows or hides the sidebar or the to-do list (⌘\ and ⌘/, and the buttons by the
// traffic lights).
export const togglePane = (pane: "sidebar" | "tasks") =>
  ui.set((state) => ({ [pane]: !state[pane] }));

export const select = (selection: Selection | null) => ui.set({ selection, editing: null });

export function toggleOverlay(overlay: Overlay) {
  ui.set((state) => ({ overlay: state.overlay === overlay ? null : overlay }));
}

export const closeOverlay = () => ui.set({ overlay: null });

export const openPauseHabits = (pauseOptions: PauseOptions = {}) =>
  ui.set({ overlay: "pauseHabits", pauseOptions });

export const openHabitsOverview = (habitsOverview: HabitsOverviewOptions = {}) =>
  ui.set({ overlay: "habitsOverview", habitsOverview });

export const openEditHabit = (editHabitUuid: string) =>
  ui.set({ overlay: "editHabit", editHabitUuid });

export const openMeetingNotes = (meetingNotes: MeetingNotesOptions = {}) =>
  ui.set((state) => ({
    overlay: "meetingNotes",
    meetingNotes,
    meetingNotesKey: state.meetingNotesKey + 1,
  }));

export const openRecordSetup = (recordSetup: RecordSetupOptions = {}) =>
  ui.set((state) => ({
    overlay: "recordSetup",
    recordSetup,
    recordSetupKey: state.recordSetupKey + 1,
  }));

export const openProposal = (proposalId: string) =>
  ui.set((state) => ({
    overlay: "proposal",
    proposalId,
    proposalKey: state.proposalKey + 1,
  }));

export const openSettings = (section?: SettingsSection) =>
  ui.set((state) => ({ overlay: "settings", settingsSection: section ?? state.settingsSection }));

export const openZonePicker = (zonePicker: ZonePickerPurpose) =>
  ui.set({ overlay: "zonePicker", zonePicker });

// Switching lists drops a task selection, since the row it points at is no longer shown.
export const showList = (list: ListId) =>
  ui.set((state) => ({
    list,
    tasks: true,
    selection: state.selection?.kind === "task" ? null : state.selection,
    editing: null,
  }));
