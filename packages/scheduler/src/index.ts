import {
  addDays,
  atMinute,
  type DayKey,
  toDayKey,
  toOffsetIso,
  toZonedDayKey,
  toZonedOffsetIso,
  weekday,
  zonedInstant,
  zonedWeekday,
} from "@cal/domain";

/*
 * The deterministic auto-scheduler (PLAN §5.5): greedy placement in slack order with
 * scored slots, a frozen near-term window, stickiness to the previous plan, reasons
 * for every placement, and earliest-deadline-first "at risk" checks. Pure: the same
 * inputs always give the same plan. Times are epoch milliseconds unless named *Min.
 */

export interface Interval {
  start: number;
  end: number;
}

export interface WorkItem {
  id: string;
  title: string;
  remainingMin: number;
  // Nothing is placed before this day.
  startDay?: DayKey;
  // Work should finish by the end of this day.
  deadline?: DayKey;
  // 1 (highest) to 4; undefined sorts last.
  priority?: number;
  // Smallest and largest block to place; a task's last piece may be smaller than min.
  minChunkMin?: number;
  maxChunkMin?: number;
  // Hard limits: no piece starts before or ends after these.
  earliestStartMs?: number;
  latestEndMs?: number;
  // Decides between otherwise equal items, before `id`. Set it when ids are random, so the
  // same request planned twice gives the same times.
  orderKey?: string | number;
}

export interface PlanInput {
  now: Date;
  // Days to plan, from today.
  horizonDays: number;
  // Working windows per weekday (0 = Sunday), as minutes after midnight.
  workingHours: Record<number, readonly { startMin: number; endMin: number }[]>;
  // Time already taken: busy events and blocks the scheduler must not touch.
  busy: readonly Interval[];
  // Blocks fixed by the user. Taken like `busy`; a previous placement never overlaps one.
  pinned?: readonly Interval[];
  work: readonly WorkItem[];
  // The scheduler's own blocks from the last run, which it prefers to keep.
  previous?: readonly Placement[];
  // Nothing starting sooner than this moves (default 90).
  frozenMin?: number;
  // Placement granularity (default 15).
  stepMin?: number;
  // Hard limits for every item: nothing starts before or ends after these.
  earliestStartMs?: number;
  latestEndMs?: number;
  // IANA zone that days and working hours are in; the device's when absent. Set it where
  // the code doesn't run in the user's zone, such as on the server.
  timeZone?: string;
}

export interface Placement extends Interval {
  id: string;
  reason: string;
}

export interface Unplaced {
  id: string;
  remainingMin: number;
  reason: string;
}

export interface Risk {
  // The deadline, or the day of the cutoff for work that has only a cutoff.
  deadline: DayKey;
  workMin: number;
  freeMin: number;
  ids: string[];
}

export interface Plan {
  placements: Placement[];
  unplaced: Unplaced[];
  risks: Risk[];
}

const MINUTE = 60_000;

// Day math in `zone`, or in the device's zone without one. Zone conversion is slow, so a
// clock remembers what it has worked out; make one per plan and share it.
function clock(zone?: string) {
  const known = new Map<string, number>();
  const instant = (day: DayKey, minutes: number) => {
    const key = `${day}/${minutes}`;
    let ms = known.get(key);
    if (ms === undefined) {
      ms = zone ? zonedInstant(day, minutes, zone) : atMinute(day, minutes).getTime();
      known.set(key, ms);
    }
    return ms;
  };
  return {
    instant,
    dayOf: (date: Date) => (zone ? toZonedDayKey(date.getTime(), zone) : toDayKey(date)),
    weekday: zone ? zonedWeekday : weekday,
    startOfDay: (day: DayKey) => instant(day, 0),
    endOfDay: (day: DayKey) => instant(addDays(day, 1), 0),
    // e.g. "2026-10-28 17:00"
    label: (ms: number) =>
      (zone ? toZonedOffsetIso(new Date(ms), zone) : toOffsetIso(new Date(ms)))
        .slice(0, 16)
        .replace("T", " "),
  };
}

type Keyed = Pick<WorkItem, "id" | "orderKey">;

const compare = (a: string | number, b: string | number) => (a < b ? -1 : a > b ? 1 : 0);

// Order keys first (numbers before text), then ids. Compared by code unit, never by the
// machine's language, so every device agrees.
function byKey(a: Keyed, b: Keyed) {
  const [x, y] = [a.orderKey ?? a.id, b.orderKey ?? b.id];
  const kinds = compare(typeof x, typeof y);
  return kinds || compare(x, y) || compare(a.id, b.id);
}

const overlaps = (a: Interval, b: Interval) => a.start < b.end && a.end > b.start;
const formatMin = (minutes: number) =>
  minutes >= 60
    ? `${Math.floor(minutes / 60)}h${minutes % 60 ? String(minutes % 60).padStart(2, "0") : ""}`
    : `${minutes}m`;

// `free` minus `taken`, keeping order; both sorted and non-overlapping within themselves.
export function subtract(free: readonly Interval[], taken: readonly Interval[]) {
  let result = [...free];
  for (const cut of taken) {
    result = result.flatMap((slot) => {
      if (cut.end <= slot.start || cut.start >= slot.end) return [slot];
      const pieces: Interval[] = [];
      if (cut.start > slot.start) pieces.push({ start: slot.start, end: cut.start });
      if (cut.end < slot.end) pieces.push({ start: cut.end, end: slot.end });
      return pieces;
    });
  }
  return result;
}

const minutesIn = (slots: readonly Interval[], from: number, to: number) =>
  slots.reduce(
    (total, slot) =>
      total + Math.max(0, Math.min(slot.end, to) - Math.max(slot.start, from)) / MINUTE,
    0,
  );

// Working time from `frozenUntil` to the end of the horizon, minus busy time, on the step grid.
function freeTime(
  input: PlanInput,
  { dayOf, instant, weekday }: ReturnType<typeof clock>,
  frozenUntil: number,
  step: number,
) {
  const today = dayOf(input.now);
  const windows: Interval[] = [];
  for (let offset = 0; offset < input.horizonDays; offset++) {
    const day = addDays(today, offset);
    for (const { startMin, endMin } of input.workingHours[weekday(day)] ?? []) {
      windows.push({ start: instant(day, startMin), end: instant(day, endMin) });
    }
  }
  const stepMs = step * MINUTE;
  const open = subtract(windows, [
    { start: 0, end: frozenUntil },
    ...input.busy,
    ...(input.pinned ?? []),
  ]);
  return open
    .map((slot) => ({
      start: Math.ceil(slot.start / stepMs) * stepMs,
      end: Math.floor(slot.end / stepMs) * stepMs,
    }))
    .filter((slot) => slot.end > slot.start);
}

interface Window {
  from: number;
  // When the work should be done.
  to: number;
  // When it must be.
  hardTo: number;
  // The day risks report it under: its deadline, or its own cutoff's day. Without either,
  // nothing is due.
  due?: DayKey;
}

/*
 * What plan() and risks() share: free time (minus the frozen window, busy time, and
 * last run's placements kept in the frozen window), each item's work left after those
 * kept placements, and the window each item may be placed in, worked out once. A placement in the frozen
 * window is kept only if it clears busy and pinned time and its item's hard limits.
 */
function prepare(input: PlanInput) {
  const step = input.stepMin ?? 15;
  const now = input.now.getTime();
  const frozenUntil = now + (input.frozenMin ?? 90) * MINUTE;
  const time = clock(input.timeZone);
  const { dayOf, startOfDay, endOfDay } = time;
  const horizonEnd = endOfDay(addDays(dayOf(input.now), input.horizonDays - 1));
  const earliest = input.earliestStartMs ?? Number.NEGATIVE_INFINITY;
  const latest = Math.min(horizonEnd, input.latestEndMs ?? Number.POSITIVE_INFINITY);
  const limitsOf = (item?: WorkItem) => ({
    release: Math.max(
      earliest,
      item?.earliestStartMs ?? Number.NEGATIVE_INFINITY,
      item?.startDay ? startOfDay(item.startDay) : Number.NEGATIVE_INFINITY,
    ),
    hardTo: Math.min(latest, item?.latestEndMs ?? Number.POSITIVE_INFINITY),
  });
  const taken = [...input.busy, ...(input.pinned ?? [])];
  const items = new Map(input.work.map((item) => [item.id, item]));
  const retained = (input.previous ?? []).filter((placement) => {
    if (placement.start >= frozenUntil || placement.end <= now) return false;
    const { release, hardTo } = limitsOf(items.get(placement.id));
    return (
      placement.start >= release &&
      placement.end <= hardTo &&
      !taken.some((each) => overlaps(each, placement))
    );
  });
  const free = subtract(freeTime(input, time, frozenUntil, step), [
    ...retained,
    { start: Number.NEGATIVE_INFINITY, end: earliest },
    { start: latest, end: Number.POSITIVE_INFINITY },
  ]);
  const remaining = new Map(input.work.map((item) => [item.id, item.remainingMin]));
  for (const placement of retained) {
    const left = (remaining.get(placement.id) ?? 0) - (placement.end - placement.start) / MINUTE;
    remaining.set(placement.id, Math.max(0, left));
  }
  const windows = new Map(
    input.work.map((item): [WorkItem, Window] => {
      const { release, hardTo } = limitsOf(item);
      const { deadline, latestEndMs } = item;
      // A cutoff at midnight belongs to the day it ends.
      const cutoffDay =
        latestEndMs !== undefined && Number.isFinite(latestEndMs)
          ? dayOf(new Date(latestEndMs - 1))
          : undefined;
      return [
        item,
        {
          from: Math.max(release, frozenUntil),
          to: deadline ? Math.min(endOfDay(deadline), hardTo) : hardTo,
          hardTo,
          due: deadline ?? cutoffDay,
        },
      ];
    }),
  );
  return { step, frozenUntil, horizonEnd, retained, free, remaining, windows, time };
}

/*
 * Whether a piece of `length` minutes is allowed with `left` minutes of work to go: at
 * most maxChunk, at least minChunk (or all that's left), and never leaving a remainder
 * too small to place on its own.
 */
function validPiece(length: number, left: number, minChunk: number, maxChunk: number) {
  const rest = left - length;
  return (
    length > 0 &&
    length <= Math.min(left, maxChunk) &&
    length >= Math.min(left, minChunk) &&
    !(rest > 0 && rest < minChunk)
  );
}

// The longest valid piece that fits in `room` minutes, if any.
function pieceFor(room: number, left: number, minChunk: number, maxChunk: number) {
  let length = Math.min(left, maxChunk, room);
  const rest = left - length;
  if (rest > 0 && rest < minChunk) length = left - minChunk;
  return validPiece(length, left, minChunk, maxChunk) ? length : undefined;
}

/**
 * Plans `work` into free time. Order: least slack first (free time before the deadline
 * or the item's own cutoff, whichever is sooner, minus the work left), then priority, then
 * order key. Each piece goes in the cheapest slot,
 * where cost favors keeping last run's placement, finishing before the deadline, and
 * earlier times. Previous placements in the frozen window stay as they are.
 */
export function plan(input: PlanInput): Plan {
  const prepared = prepare(input);
  const { step, frozenUntil, horizonEnd, retained, remaining, windows, time } = prepared;
  let { free } = prepared;
  const stepMs = step * MINUTE;
  const now = input.now.getTime();
  const placements: Placement[] = [...retained];

  const slackOf = (item: WorkItem, { from, to, due }: Window) =>
    due === undefined
      ? Number.POSITIVE_INFINITY
      : minutesIn(free, from, to) - (remaining.get(item.id) ?? 0);
  const ordered = [...windows]
    .map(([item, window]) => ({ item, window, slack: slackOf(item, window) }))
    .sort(
      (a, b) =>
        compare(a.slack, b.slack) ||
        (a.item.priority ?? 5) - (b.item.priority ?? 5) ||
        byKey(a.item, b.item),
    );

  const unplaced: Unplaced[] = [];
  for (const { item, window } of ordered) {
    const slack = slackOf(item, window);
    const { from, to, hardTo } = window;
    const minChunk = item.minChunkMin ?? 30;
    const maxChunk = item.maxChunkMin ?? 120;
    const previous = (input.previous ?? []).filter(
      (placement) => placement.id === item.id && placement.start >= frozenUntil,
    );
    let left = remaining.get(item.id) ?? 0;

    while (left > 0) {
      const want = Math.min(left, maxChunk);
      let best: { start: number; length: number; cost: number; kept: boolean } | undefined;
      const consider = (start: number, length: number, kept: boolean) => {
        const end = start + length * MINUTE;
        const late = end > to && item.deadline ? (end - to) / MINUTE : 0;
        const cost =
          (kept ? 0 : 50) + late * 1_000 + (start - now) / (60 * MINUTE) + (want - length) * 0.5;
        if (!best || cost < best.cost) best = { start, length, cost, kept };
      };
      for (const slot of free) {
        const start = Math.ceil(Math.max(slot.start, from) / stepMs) * stepMs;
        const room = Math.floor((Math.min(slot.end, hardTo) - start) / MINUTE);
        const length = pieceFor(room, left, minChunk, maxChunk);
        if (length === undefined) continue;
        const end = start + length * MINUTE;
        const kept = previous.some(
          (placement) => placement.start === start && placement.end === end,
        );
        consider(start, length, kept);
      }
      // Also try last run's exact slots, which may sit mid-interval.
      for (const placement of previous) {
        const length = (placement.end - placement.start) / MINUTE;
        const fits = free.some(
          (each) => each.start <= placement.start && each.end >= placement.end,
        );
        if (!fits || placement.start < from || placement.end > hardTo) continue;
        if (!validPiece(length, left, minChunk, maxChunk)) continue;
        consider(placement.start, length, true);
      }
      const chosen: { start: number; length: number; kept: boolean } | undefined = best;
      if (!chosen) break;

      const end = chosen.start + chosen.length * MINUTE;
      const parts = [
        chosen.kept ? "Kept from the last plan" : "Earliest free slot",
        item.startDay ? `after ${item.startDay}` : undefined,
        item.deadline ? `due ${item.deadline}` : undefined,
        Number.isFinite(slack) ? `${formatMin(Math.max(0, Math.round(slack)))} slack` : undefined,
      ];
      placements.push({
        id: item.id,
        start: chosen.start,
        end,
        reason: parts.filter(Boolean).join("; "),
      });
      free = subtract(free, [{ start: chosen.start, end }]);
      left -= chosen.length;
    }

    if (left > 0) {
      unplaced.push({
        id: item.id,
        remainingMin: left,
        reason:
          hardTo < horizonEnd
            ? `Not enough free time before the ${time.label(hardTo)} cutoff`
            : item.deadline
              ? `Not enough free time before ${item.deadline}`
              : `No free time in the next ${input.horizonDays} days`,
      });
    }
  }

  placements.sort((a, b) => a.start - b.start || compare(a.id, b.id));
  return { placements, unplaced, risks: risksOf([prepared]) };
}

/**
 * Earliest-deadline-first capacity check, with start days: for each deadline, the work
 * that must happen between some start point and that deadline, against the free time
 * between them, e.g. "Thursday: 7h of work, 4h free". An item with an earlier hard limit
 * must be done by that instead, and one with only a hard limit is due on that day.
 * Reports the worst gap per deadline.
 */
export const risks = (input: PlanInput): Risk[] => combinedRisks([input]);

/**
 * The same check over several plans at once, each with its own horizon and limits, for
 * work planned in steps. Each item belongs in one input only, and `busy` and `pinned`
 * should leave out the blocks of every item given, whichever input it's in.
 */
export const combinedRisks = (inputs: readonly PlanInput[]): Risk[] => risksOf(inputs.map(prepare));

// Sorted, with overlapping and touching intervals joined.
function union(intervals: readonly Interval[]) {
  const joined: Interval[] = [];
  for (const each of [...intervals].sort((a, b) => a.start - b.start)) {
    const last = joined.at(-1);
    if (last && each.start <= last.end) last.end = Math.max(last.end, each.end);
    else joined.push({ ...each });
  }
  return joined;
}

function risksOf(plans: readonly ReturnType<typeof prepare>[]) {
  const free = subtract(
    union(plans.flatMap((each) => each.free)),
    plans.flatMap((each) => each.retained),
  );
  const items = plans
    .flatMap(({ windows, retained, remaining, time }) =>
      [...windows].flatMap(([item, { from, to, due }]) => {
        if (due === undefined) return [];
        // Kept work that runs past its own deadline still has to happen before it.
        const deadlineEnd = item.deadline ? time.endOfDay(item.deadline) : to;
        const late = retained
          .filter((placement) => placement.id === item.id)
          .reduce(
            (total, { start, end }) =>
              total + Math.max(0, end - Math.max(start, deadlineEnd)) / MINUTE,
            0,
          );
        const workMin = (remaining.get(item.id) ?? 0) + late;
        return workMin > 0 ? [{ item, from, to, due, workMin }] : [];
      }),
    )
    .sort((a, b) => compare(a.due, b.due) || byKey(a.item, b.item));
  const releases = [...new Set(items.map((each) => each.from))].sort((a, b) => a - b);

  const found: Risk[] = [];
  for (const deadline of new Set(items.map((each) => each.due))) {
    const ends = new Set(items.filter((each) => each.due === deadline).map((each) => each.to));
    let worst: Risk | undefined;
    for (const end of ends) {
      // Items cut off at the same moment, such as the horizon's end, still go by deadline.
      const dueBy = items.filter(({ to, due }) => to < end || (to === end && due <= deadline));
      for (const release of releases) {
        const within = dueBy.filter((each) => each.from >= release);
        if (within.length === 0) continue;
        const workMin = within.reduce((total, each) => total + each.workMin, 0);
        const freeMin = minutesIn(free, release, end);
        if (workMin <= freeMin) continue;
        if (!worst || workMin - freeMin > worst.workMin - worst.freeMin) {
          worst = { deadline, workMin, freeMin, ids: within.map((each) => each.item.id) };
        }
      }
    }
    if (worst) found.push(worst);
  }
  return found;
}
