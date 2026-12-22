import {
  type Area,
  addDays,
  blockMinutes,
  byPosition,
  type DayKey,
  DEFAULT_WORKING_HOURS,
  dayRange,
  dayStatuses,
  daysBetween,
  fromDayKey,
  type Habit,
  habitDay,
  habitLog,
  habitProgress,
  habitStats,
  inList,
  isDayKey,
  isOpen,
  isOverdue,
  type SmartList,
  streakLabel,
  type Task,
  toZonedDayKey,
  toZonedOffsetIso,
  wallParts,
  zonedInstant,
  zonedWeekday,
} from "@cal/domain";
import type { CalSnapshot, McpScope } from "@cal/intents";
import type { Interval } from "@cal/scheduler";
import { ToolError } from "./errors";
import type { CalendarView, CalSettings } from "./types";

/*
 * The user's records as callers read them. Everything is worked out in the user's zone,
 * never the zone of the machine this runs on, and every list has a limit.
 */

const MAX_RANGE_DAYS = 31;
const MAX_ITEMS = 500;
const MAX_NOTES = 1_000;

const shorten = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

// Cal's habit days run from 4am to 4am.
export function habitToday(now: number, zone: string): DayKey {
  const today = toZonedDayKey(now, zone);
  return wallParts(now, zone).hour < 4 ? addDays(today, -1) : today;
}

// Each end is a day, included in full, or an instant.
export function rangeOf(start: string, end: string, zone: string): Interval {
  const range = {
    start: isDayKey(start) ? zonedInstant(start, 0, zone) : Date.parse(start),
    end: isDayKey(end) ? zonedInstant(addDays(end, 1), 0, zone) : Date.parse(end),
  };
  if (!(range.end > range.start)) throw new ToolError("INVALID_INPUT", "end must be after start.");
  const days = daysBetween(toZonedDayKey(range.start, zone), toZonedDayKey(range.end - 1, zone));
  if (days >= MAX_RANGE_DAYS)
    throw new ToolError("INVALID_INPUT", `Ask for at most ${MAX_RANGE_DAYS} days at a time.`);
  return range;
}

// What stands in for a name the caller may not see.
export const HIDDEN_TITLE = "Busy";

// The scopes it takes to see whose block this is.
export const blockReads = (block: { task_uuid?: unknown; habit_uuid?: unknown }): McpScope[] => [
  ...(block.task_uuid ? (["tasks:read"] as const) : []),
  ...(block.habit_uuid ? (["habits:read"] as const) : []),
];

/** Sorted, with overlapping and touching ones joined. */
export function mergeIntervals(intervals: readonly Interval[]) {
  const merged: Interval[] = [];
  for (const { start, end } of [...intervals].sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else merged.push({ start, end });
  }
  return merged;
}

const clip = ({ start, end }: Interval, to: Interval): Interval[] => {
  const cut = { start: Math.max(start, to.start), end: Math.min(end, to.end) };
  return cut.end > cut.start ? [cut] : [];
};

const minutes = (intervals: readonly Interval[]) =>
  Math.round(intervals.reduce((sum, { start, end }) => sum + end - start, 0) / 60_000);

// `window` without `busy`, which is merged.
function gaps(window: Interval, busy: readonly Interval[]) {
  const free: Interval[] = [];
  let at = window.start;
  for (const { start, end } of busy.flatMap((each) => clip(each, window))) {
    if (start > at) free.push({ start: at, end: start });
    at = end;
  }
  if (at < window.end) free.push({ start: at, end: window.end });
  return free;
}

export function scheduleView(
  snapshot: CalSnapshot,
  calendar: CalendarView,
  { workingHours }: CalSettings,
  range: Interval,
  zone: string,
  // Whether the caller has a scope. Blocks of to-dos and habits they may not read are only
  // taken time.
  can: (scope: McpScope) => boolean,
) {
  const iso = (ms: number) => toZonedOffsetIso(new Date(ms), zone);
  const span = (each: { start: string; end: string }) => ({
    start: Date.parse(each.start),
    end: Date.parse(each.end),
  });
  const taskTitles = new Map(snapshot.tasks.map(({ uuid, title }) => [uuid, title]));
  const habitTitles = new Map(snapshot.habits.map(({ uuid, title }) => [uuid, title]));
  const blocks = snapshot.time_blocks
    .map((block) => ({ block, at: span({ start: block.start_at, end: block.end_at }) }))
    .filter(({ at }) => clip(at, range).length > 0)
    .sort((a, b) => a.at.start - b.at.start || (a.block.uuid < b.block.uuid ? -1 : 1));
  const events = calendar.events
    .map((event) => ({ event, at: span(event) }))
    .filter(({ at }) => clip(at, range).length > 0)
    .sort((a, b) => a.at.start - b.at.start);
  const busy = mergeIntervals(
    [...blocks, ...events.filter(({ event }) => event.busy)].flatMap(({ at }) => clip(at, range)),
  );
  const show = ({ start, end }: Interval) => ({ start: iso(start), end: iso(end) });
  const first = toZonedDayKey(range.start, zone);
  const last = toZonedDayKey(range.end - 1, zone);
  const { start: startMin, end: endMin } = DEFAULT_WORKING_HOURS;
  const days = dayRange(first, daysBetween(first, last) + 1).map((day) => {
    const weekday = zonedWeekday(day);
    const windows =
      workingHours?.[weekday] ??
      (!workingHours && weekday >= 1 && weekday <= 5 ? [{ startMin, endMin }] : []);
    const work = windows.flatMap((window) =>
      clip(
        {
          start: zonedInstant(day, window.startMin, zone),
          end: zonedInstant(day, window.endMin, zone),
        },
        range,
      ),
    );
    const free = work.flatMap((window) => gaps(window, busy));
    const [workingMin, freeMin] = [minutes(work), minutes(free)];
    return { day, workingMin, busyMin: workingMin - freeMin, freeMin, free: free.map(show) };
  });
  return {
    ...show(range),
    timeZone: zone,
    coverage: calendar.coverage,
    blocks: blocks.slice(0, MAX_ITEMS).map(({ block, at }) => {
      const base = { uuid: block.uuid, ...show(at), minutes: blockMinutes(block) };
      if (!blockReads(block).every(can)) return { ...base, title: HIDDEN_TITLE };
      return {
        ...base,
        title:
          (block.task_uuid
            ? taskTitles.get(block.task_uuid)
            : block.habit_uuid
              ? habitTitles.get(block.habit_uuid)
              : undefined) ?? "Untitled",
        taskUuid: block.task_uuid,
        habitUuid: block.habit_uuid,
        placedBy: block.source === "scheduler" ? "scheduler" : "user",
        pinned: block.pinned_at !== undefined,
        done: block.done_at !== undefined,
      };
    }),
    events: events.slice(0, MAX_ITEMS).map(({ event, at }) => ({
      id: event.id,
      title: event.title,
      calendar: event.calendar,
      ...show(at),
      allDay: event.allDay ?? false,
      busy: event.busy,
    })),
    truncated: blocks.length > MAX_ITEMS || events.length > MAX_ITEMS,
    // Within working hours, as far as the calendars that could be seen go.
    freeBusy: { busy: busy.slice(0, MAX_ITEMS).map(show), days },
  };
}

export const TASK_LISTS = [
  "inbox",
  "today",
  "anytime",
  "someday",
  "upcoming",
  "all",
] as const satisfies readonly (SmartList | "all")[];
export type TaskList = (typeof TASK_LISTS)[number];

export interface TaskFilter {
  list: TaskList;
  projectUuid?: string;
  areaUuid?: string;
  tag?: string;
  includeCompleted?: boolean;
  limit: number;
}

const tagsOf = (task: Task) => task.tags?.split(",").filter(Boolean) ?? [];

export function tasksView(
  { tasks, projects, areas }: CalSnapshot,
  { list, projectUuid, areaUuid, tag, includeCompleted = false, limit }: TaskFilter,
  today: DayKey,
) {
  const projectOf = new Map(projects.map((project) => [project.uuid, project]));
  const areaOf = new Map(areas.map((area) => [area.uuid, area]));
  const wanted = tag?.toLowerCase();
  // A finished to-do stays under the list it was in.
  const belongs = (task: Task) =>
    list === "all" ||
    inList({ ...task, completed_at: undefined, canceled_at: undefined }, list, today);
  const found = tasks
    .filter(
      (task) =>
        (includeCompleted || isOpen(task)) &&
        belongs(task) &&
        (projectUuid === undefined || task.project_uuid === projectUuid) &&
        (areaUuid === undefined ||
          task.area_uuid === areaUuid ||
          projectOf.get(task.project_uuid ?? "")?.area_uuid === areaUuid) &&
        (wanted === undefined || tagsOf(task).some((each) => each.toLowerCase() === wanted)),
    )
    .sort(byPosition);
  return {
    list,
    today,
    total: found.length,
    truncated: found.length > limit,
    tasks: found.slice(0, limit).map((task) => ({
      uuid: task.uuid,
      title: task.title,
      status:
        task.canceled_at !== undefined
          ? "canceled"
          : task.completed_at !== undefined
            ? "completed"
            : "open",
      when: task.when,
      whenDate: task.when_date,
      deadline: task.deadline,
      overdue: isOverdue(task, today),
      estimateMin: task.estimate_min,
      priority: task.priority,
      projectUuid: task.project_uuid,
      project: projectOf.get(task.project_uuid ?? "")?.title,
      areaUuid: task.area_uuid,
      area: areaOf.get(task.area_uuid ?? "")?.title,
      tags: tagsOf(task),
      reminderAt: task.reminder_at,
      recurrenceRule: task.recurrence_rule,
      notes: task.notes && shorten(task.notes, MAX_NOTES),
    })),
  };
}

export function habitsView(
  { habits, habit_entries, habit_pauses }: CalSnapshot,
  { timeZone, weekStartsOn }: CalSettings,
  now: number,
  includeArchived = false,
) {
  const today = habitToday(now, timeZone);
  /*
   * `@cal/domain` reads a habit's first day off its creation time in the machine's zone.
   * Noon there, on the day it was for the user, reads as that day whatever the zone.
   */
  const created = (habit: Habit): Habit => {
    const noon = fromDayKey(habitToday(habit.created_at, timeZone));
    noon.setHours(12);
    return { ...habit, created_at: noon.getTime() };
  };
  const pauseView = (pause: CalSnapshot["habit_pauses"][number]) => ({
    start: pause.start_date,
    end: pause.end_date,
    label: pause.label,
  });
  return {
    today,
    habits: habits
      .filter((habit) => includeArchived || habit.archived_at === undefined)
      .sort(byPosition)
      .slice(0, MAX_ITEMS)
      .map((habit) => {
        const log = habitLog(created(habit), habit_entries, habit_pauses, weekStartsOn);
        const stats = habitStats(log, today);
        const { value, target, done } = habitDay(log, today);
        return {
          uuid: habit.uuid,
          title: habit.title,
          kind: habit.kind,
          target: habit.target,
          unit: habit.unit,
          schedule: habit.schedule,
          archived: habit.archived_at !== undefined,
          streak: { count: stats.streak, unit: stats.streakUnit, label: streakLabel(stats) },
          // 0 to 100.
          strength: Math.round(stats.score * 100),
          totalDone: stats.total,
          today: {
            // A habit made later today counts from its first day.
            status: dayStatuses(log, today, today).get(today) ?? "off",
            value,
            target,
            done,
            progress: habitProgress(log, today) || undefined,
          },
          activePauses: log.pausesOn(today).map(pauseView),
        };
      }),
    // Pauses on every habit at once.
    activePauses: habit_pauses
      .filter((pause) => !pause.habit_uuid && pause.start_date <= today && today <= pause.end_date)
      .map(pauseView),
  };
}

export function projectsView({ areas, projects, tasks }: CalSnapshot) {
  const active = projects
    .filter((project) => project.completed_at === undefined && project.canceled_at === undefined)
    .sort(byPosition);
  const open = tasks.filter(isOpen);
  const inProject = (uuid: string) => open.filter((task) => task.project_uuid === uuid).length;
  const inArea = (area: Area) =>
    open.filter((task) => task.area_uuid === area.uuid).length +
    active
      .filter((project) => project.area_uuid === area.uuid)
      .reduce((sum, project) => sum + inProject(project.uuid), 0);
  return {
    areas: areas
      .filter((area) => area.archived_at === undefined)
      .sort(byPosition)
      .slice(0, MAX_ITEMS)
      // Counts to-dos in its projects too.
      .map((area) => ({ uuid: area.uuid, title: area.title, openTasks: inArea(area) })),
    projects: active.slice(0, MAX_ITEMS).map((project) => ({
      uuid: project.uuid,
      title: project.title,
      areaUuid: project.area_uuid,
      deadline: project.deadline,
      openTasks: inProject(project.uuid),
    })),
  };
}
