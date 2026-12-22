import { activeSet, agendaDays, type TimedEntry } from "@cal/app-core";
import type { ExternalEvent } from "@cal/calendar-source";
import {
  addDays,
  type DayKey,
  eventToJoin,
  fromDayKey,
  type Habit,
  type HabitEntry,
  type HabitPause,
  localTimeZone,
  meetingOf,
  type Project,
  type Task,
  type TimeBlock,
  toDayKey,
} from "@cal/domain";
import type { DeskPrefs } from "../shared/api";
import {
  elapsedText,
  isActive,
  type RecordingState,
  type RecordingWarning,
  warningText,
} from "../shared/meetings";

/*
 * What the menu bar and notifications say (main/desk.ts shows it), worked out from the
 * day's events and the local tables. No Electron here, so it can be tested.
 */

const MINUTE = 60_000;

// "9:30 AM" or "09:30", on this Mac's clock.
export function clockText(at: Date, hour12: boolean) {
  const minutes = String(at.getMinutes()).padStart(2, "0");
  if (!hour12) return `${String(at.getHours()).padStart(2, "0")}:${minutes}`;
  const hour = at.getHours() % 12 || 12;
  return `${hour}${minutes === "00" ? "" : `:${minutes}`} ${at.getHours() < 12 ? "AM" : "PM"}`;
}

// "45m", "1h", "1h30".
function lengthText(minutes: number) {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest}m`;
  return rest === 0 ? `${hours}h` : `${hours}h${String(rest).padStart(2, "0")}`;
}

// Events the user sees at `now`: in the calendar set in force, not in a calendar hidden by
// hand, and not declined unless those show.
export function shownEvents(events: readonly ExternalEvent[], prefs: DeskPrefs, now: Date) {
  const set = activeSet(prefs.calendarSets, prefs.calendarSet, now);
  return events.filter(
    (event) =>
      (!set || set.calendars.includes(event.calendarId)) &&
      !prefs.hiddenCalendars.includes(event.calendarId) &&
      (prefs.showDeclined || event.myStatus !== "declined"),
  );
}

const timed = (events: readonly ExternalEvent[]) =>
  events.filter((event) => !event.allDay && event.myStatus !== "declined");

// Minutes from `now` to an event's start, rounded up so "in 1m" never reads "in 0m".
const minutesTo = (event: ExternalEvent, now: Date) =>
  Math.ceil((Date.parse(event.start) - now.getTime()) / MINUTE);

const LONGEST_TITLE = 28;
const short = (title: string) =>
  title.length > LONGEST_TITLE ? `${title.slice(0, LONGEST_TITLE - 1).trimEnd()}…` : title;

/**
 * The menu bar's text: the next event today with a countdown in its last hour
 * ("Standup in 5m") or its time before that, or the event on now with what's left of it
 * when nothing starts in the next ten minutes. Empty once the day's events are over.
 */
export function menuBarTitle(events: readonly ExternalEvent[], now: Date, hour12: boolean) {
  const today = toDayKey(now);
  const ahead = timed(events)
    .filter((event) => Date.parse(event.end) > now.getTime())
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const next = ahead.find((event) => Date.parse(event.start) > now.getTime());
  const current = ahead.findLast((event) => Date.parse(event.start) <= now.getTime());
  if (current && !(next && minutesTo(next, now) <= 10)) {
    const left = Math.ceil((Date.parse(current.end) - now.getTime()) / MINUTE);
    return `${short(current.title)} · ${lengthText(left)} left`;
  }
  if (!next || toDayKey(new Date(next.start)) !== today) return "";
  const minutes = minutesTo(next, now);
  return minutes <= 60
    ? `${short(next.title)} in ${lengthText(minutes)}`
    : `${short(next.title)} ${clockText(new Date(next.start), hour12)}`;
}

// The local tables the day is drawn from.
export interface DeskData {
  events: readonly ExternalEvent[];
  tasks: readonly Task[];
  blocks: readonly TimeBlock[];
  projects: readonly Project[];
  habits: readonly Habit[];
  entries: readonly HabitEntry[];
  pauses: readonly HabitPause[];
  weekStart: number;
}

// Today's agenda on this Mac's clock.
function todayOf(data: DeskData, now: Date) {
  const today = toDayKey(now);
  const [day] = agendaDays([today], {
    ...data,
    gridToday: today,
    today,
    zone: localTimeZone(),
  });
  return day;
}

export interface MenuModel {
  // The call to offer: the one on now or next today.
  join?: { label: string; url: string; eventId: string };
  day: DayKey;
  // All-day events, then what's still to come today.
  rows: { label: string; eventId?: string }[];
}

const rowTitle = (entry: TimedEntry) =>
  entry.kind === "event" ? entry.event.title : (entry.task?.title ?? "Block");

export function menuModel(data: DeskData, now: Date, hour12: boolean): MenuModel {
  const day = todayOf(data, now);
  const call = eventToJoin(
    data.events.filter((event) => toDayKey(new Date(event.start)) <= toDayKey(now)),
    now,
  );
  const meeting = call && meetingOf(call);
  return {
    join: meeting && {
      label: `Join ${short(call.title)} (${meeting.service})`,
      url: meeting.url,
      eventId: call.id,
    },
    day: toDayKey(now),
    rows: [
      ...(day?.allDay ?? []).map((event) => ({
        label: `All day   ${short(event.title)}`,
        eventId: event.id,
      })),
      ...(day?.timed ?? [])
        .filter((entry) => entry.end.getTime() > now.getTime())
        .map((entry) => ({
          label: `${clockText(entry.start, hour12)}   ${short(rowTitle(entry))}`,
          eventId: entry.kind === "event" ? entry.event.id : undefined,
        })),
    ],
  };
}

export type RecordingAction = "pause" | "resume" | "mute" | "unmute" | "stop" | "keep" | "show";

export interface RecordingMenu {
  // The menu bar's text while recording, in place of the next event.
  title: string;
  // A row without an action only says something.
  rows: { label: string; action?: RecordingAction }[];
}

const CUT_SHORT = "The recording was cut short.";
const STILL_HERE = "Still in this meeting?";

/**
 * What the menu bar shows and offers for a recording; undefined without one. `trouble` is
 * why the last thing chosen there didn't work.
 */
export function recordingMenu(
  recording: RecordingState,
  trouble?: string,
): RecordingMenu | undefined {
  const { status, title = "Untitled Meeting", elapsedMs, micMuted, warnings } = recording;
  const show = { label: "Show Recording Window", action: "show" as const };
  if (status === "failed")
    return {
      title: "Recording stopped",
      rows: [
        { label: `${short(title)}: stopped` },
        { label: recording.error ?? CUT_SHORT },
        ...(trouble ? [{ label: trouble }] : []),
        show,
      ],
    };
  if (!isActive(recording)) return undefined;
  // The first sentence says what is wrong; a menu has no room for the advice after it.
  const wrong = warnings.map((warning) => warningText(warning).replace(/(?<=\.) .*/, ""));
  const stop = { label: "Stop Recording", action: "stop" as const };
  const asking = recording.scheduledEndPrompt;
  const controls: RecordingMenu["rows"] =
    status === "starting"
      ? [{ label: "Starting…" }]
      : status === "stopping"
        ? [{ label: "Saving…" }]
        : [
            ...(asking
              ? [{ label: STILL_HERE }, { label: "Keep Recording", action: "keep" as const }, stop]
              : []),
            status === "paused"
              ? { label: "Resume Recording", action: "resume" }
              : { label: "Pause Recording", action: "pause" },
            micMuted
              ? { label: "Unmute My Recording", action: "unmute" }
              : { label: "Mute My Recording", action: "mute" },
            ...(asking ? [] : [stop]),
          ];
  return {
    title: `${status === "paused" ? "❙❙" : "●"} ${elapsedText(elapsedMs)}`,
    rows: [
      { label: short(title) },
      ...[...new Set([...(trouble ? [trouble] : []), ...wrong])].map((label) => ({ label })),
      ...controls,
      show,
    ],
  };
}

export interface RecordingNotice {
  // One of a key per recording: a warning that comes and goes is announced once.
  key: string;
  title: string;
  body: string;
  actions: { label: string; action: RecordingAction }[];
}

// Warnings worth interrupting for: what is being said now may be lost. A quiet app isn't,
// as nobody may be talking yet.
const isCritical = ({ kind, track }: RecordingWarning) =>
  kind === "write_failed" || (kind === "stalled" && track === "mic");

// What about a recording to notify the user of, who may have closed Cal's window.
export function recordingNotices(recording: RecordingState): RecordingNotice[] {
  const { status, title = "Untitled Meeting", warnings, scheduledEndPrompt } = recording;
  if (status === "failed")
    return [
      {
        key: "failed",
        title: `Recording stopped: ${short(title)}`,
        body: recording.error ?? CUT_SHORT,
        actions: [],
      },
    ];
  const stop = { label: "Stop", action: "stop" as const };
  return [
    ...(scheduledEndPrompt
      ? [
          {
            key: "end",
            title: STILL_HERE,
            body: `${short(title)} was due to end. Cal is still recording.`,
            actions: [stop, { label: "Keep Recording", action: "keep" as const }],
          },
        ]
      : []),
    ...warnings.filter(isCritical).map((warning) => ({
      key: `${warning.kind}:${warning.track ?? ""}`,
      title: `Problem recording ${short(title)}`,
      body: warningText(warning),
      actions: [stop],
    })),
  ];
}

// How long after its start a call is still announced, to a Mac that was asleep for it.
const LATE_MIN = 5;

/**
 * Events whose call starts within the minute, or started in the last few and is still on,
 * that aren't in `seen` yet. Keyed by start, so a moved event is new again.
 */
export function startingCalls(
  events: readonly ExternalEvent[],
  now: Date,
  seen: ReadonlySet<string>,
) {
  return timed(events).filter((event) => {
    const away = Date.parse(event.start) - now.getTime();
    return (
      away <= MINUTE &&
      away > -LATE_MIN * MINUTE &&
      Date.parse(event.end) > now.getTime() &&
      !seen.has(callKey(event)) &&
      meetingOf(event) !== undefined
    );
  });
}

export const callKey = (event: ExternalEvent) => `${event.id}@${Date.parse(event.start)}`;

// How late the morning summary may come, for a Mac opened after its time.
const SUMMARY_LATE_MIN = 4 * 60;

// Whether the morning summary set for `minutes` after midnight is due, given the last
// day it was shown.
export function summaryDue(minutes: number | null, now: Date, shown: DayKey | undefined) {
  if (minutes === null || shown === toDayKey(now)) return false;
  const late = now.getHours() * 60 + now.getMinutes() - minutes;
  return late >= 0 && late < SUMMARY_LATE_MIN;
}

const count = (amount: number, word: string) => `${amount} ${word}${amount === 1 ? "" : "s"}`;

const summaryDay = new Intl.DateTimeFormat(undefined, {
  weekday: "long",
  month: "long",
  day: "numeric",
});

// The morning summary: how many events and when the first starts, to-dos, and habits.
export function morningSummary(data: DeskData, now: Date, hour12: boolean) {
  const day = todayOf(data, now);
  const events = (day?.timed ?? []).filter(
    (entry) => entry.kind === "event" && entry.event.myStatus !== "declined",
  );
  const first = events.find((entry) => entry.start.getTime() > now.getTime());
  const scheduled = new Set(
    (day?.timed ?? []).flatMap((entry) =>
      entry.kind === "block" && entry.block.done_at === undefined ? (entry.task?.uuid ?? []) : [],
    ),
  );
  const todos = (day?.tasks.length ?? 0) + scheduled.size;
  const habits = day?.habits.length ?? 0;
  const parts = [
    events.length > 0 &&
      `${count(events.length, "event")}${
        first ? `, first ${rowTitle(first)} at ${clockText(first.start, hour12)}` : ""
      }`,
    ...(day?.allDay ?? []).map((event) => event.title),
    todos > 0 && count(todos, "to-do"),
    habits > 0 && count(habits, "habit"),
  ].filter((part) => typeof part === "string");
  return {
    title: summaryDay.format(now),
    body: parts.length > 0 ? parts.join(" · ") : "Nothing planned today",
  };
}

// The span events are read for: today and tomorrow, so a call just after midnight counts.
export function deskRange(now: Date) {
  const today = toDayKey(now);
  return { start: fromDayKey(today), end: fromDayKey(addDays(today, 2)) };
}
