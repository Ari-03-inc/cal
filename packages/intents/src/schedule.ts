import {
  addDays,
  blockMinutes,
  type DayKey,
  DEFAULT_WORKING_HOURS,
  inList,
  isOpen,
  startDay,
  type Task,
  type TimeBlock,
  toZonedDayKey,
  toZonedOffsetIso,
  zonedInstant,
} from "@cal/domain";
import {
  combinedRisks,
  type Interval,
  type Placement,
  type PlanInput,
  plan,
  type Risk,
  type Unplaced,
} from "@cal/scheduler";
import type { Draft } from "./draft";
import { IntentError } from "./errors";
import type { CompileContext, Intent } from "./types";

type SchedulePlan = Extract<Intent, { kind: "schedule_plan" }>;

const WEEKDAYS = Object.fromEntries(
  [1, 2, 3, 4, 5].map((day) => [
    day,
    [{ startMin: DEFAULT_WORKING_HOURS.start, endMin: DEFAULT_WORKING_HOURS.end }],
  ]),
);

const DEFAULT_BLOCK_MIN = 30;

const spanOf = (block: TimeBlock): Interval => ({
  start: Date.parse(block.start_at),
  end: Date.parse(block.end_at),
});

// e.g. "2026-10-28 10:00-11:00"
export function spanLabel({ start, end }: Interval, zone: string) {
  const [from, to] = [start, end].map((ms) => toZonedOffsetIso(new Date(ms), zone));
  return `${from?.slice(0, 16).replace("T", " ")}-${to?.slice(11, 16)}`;
}

/**
 * A block's stored times. Compared as stored, since that's what every reader sees: times
 * closer than a millisecond would otherwise make a block with no length.
 */
export function blockTimes(start: number, end: number, zone: string) {
  const [start_at, end_at] = [start, end].map((ms) => toZonedOffsetIso(new Date(ms), zone));
  if (!start_at || !end_at || !(Date.parse(end_at) > Date.parse(start_at)))
    throw new IntentError("The block must end after it starts.");
  return { start_at, end_at, time_zone: zone };
}

const sumMinutes = (blocks: readonly TimeBlock[]) =>
  blocks.reduce((total, block) => total + blockMinutes(block), 0);

/*
 * Minutes of `task` to place, on top of `fixed` blocks, which stay where they are. Past
 * blocks never marked done don't count, since that time wasn't spent on it. Without an
 * estimate, a task keeps the time its movable blocks already have, or gets one short
 * block if it has none at all.
 */
function minutesToPlace(
  task: Task,
  fixed: readonly TimeBlock[],
  movable: readonly TimeBlock[],
  now: number,
) {
  const ahead = fixed.filter((block) => block.done_at === undefined && spanOf(block).end > now);
  if (task.estimate_min !== undefined) {
    const done = fixed.filter((block) => block.done_at !== undefined);
    return Math.max(0, task.estimate_min - sumMinutes(done) - sumMinutes(ahead));
  }
  return sumMinutes(movable) || (ahead.length ? 0 : DEFAULT_BLOCK_MIN);
}

function selectTasks(
  draft: Draft,
  intent: SchedulePlan,
  today: DayKey,
  lastDay: DayKey,
  taskFor: (id: string) => Task,
) {
  if (intent.taskUuids) {
    const tasks = new Map(intent.taskUuids.map((id) => [taskFor(id).uuid, taskFor(id)]));
    if (!tasks.size) throw new IntentError("The plan names no to-dos to schedule.");
    for (const task of tasks.values()) {
      if (!isOpen(task)) throw new IntentError(`"${task.title}" is already done.`);
    }
    return [...tasks.values()];
  }
  if (intent.scope === "today") {
    return draft.list("tasks").filter((task) => inList(task, "today", today));
  }
  if (intent.scope === "unscheduled") {
    return draft
      .list("tasks")
      .filter(
        (task) => isOpen(task) && task.when !== "someday" && (startDay(task) ?? today) <= lastDay,
      );
  }
  throw new IntentError("A plan needs either taskUuids or a scope.");
}

/**
 * How a to-do was last planned, kept so its risk can be worked out again at the end:
 * the plan's own settings, the blocks it treated as fixed, and the to-dos that had an
 * estimate for it to fit.
 */
export interface PlanSettings {
  input: Omit<PlanInput, "work" | "previous" | "pinned">;
  fixed: ReadonlySet<string>;
  estimated: ReadonlySet<string>;
}

const hasEstimate = (task: Task) => (task.estimate_min ?? 0) > 0;

/**
 * What still doesn't fit once every intent has run. A later edit can shorten, finish or
 * delete a to-do that was planned earlier, so this reads the draft as it ended up rather
 * than trusting what each plan said at the time.
 */
export function outcome(
  draft: Draft,
  plans: ReadonlyMap<string, PlanSettings>,
  leftOver: ReadonlyMap<string, Unplaced>,
  now: number,
): { unplaced: Unplaced[]; risks: Risk[] } {
  const blocks = draft.list("time_blocks");
  const planned = [...plans].flatMap(([uuid, settings]) => {
    const task = draft.get("tasks", uuid);
    if (!task || !isOpen(task)) return [];
    // Its estimate was cleared since, so there is no amount of work left to fall short of.
    if (settings.estimated.has(uuid) && !hasEstimate(task)) return [];
    const own = blocks.filter((block) => block.task_uuid === uuid);
    // Blocks the plan could place or move, unless pinned or done since.
    const flexible = own.filter(
      (block) =>
        !settings.fixed.has(block.uuid) &&
        block.done_at === undefined &&
        block.pinned_at === undefined,
    );
    const fixed = own.filter((block) => !flexible.includes(block));
    return [{ task, settings, own, flexible, fixed }];
  });

  // In the scheduler's own order, which doesn't depend on how the snapshot was sorted.
  const unplaced = [...leftOver.values()].flatMap((left) => {
    const found = planned.find(({ task }) => task.uuid === left.id);
    if (!found) return [];
    const { task, own } = found;
    const needed =
      task.estimate_min === undefined ? left.remainingMin : minutesToPlace(task, own, [], now);
    const remainingMin = Math.min(left.remainingMin, needed);
    return remainingMin > 0 ? [{ ...left, remainingMin }] : [];
  });

  // Planned blocks are the work itself, so their time counts as free here.
  const flexible = new Set(planned.flatMap((each) => each.flexible));
  const pinned = blocks
    .filter((block) => !flexible.has(block))
    .map(spanOf)
    .filter(({ start, end }) => end > start);
  const risks = combinedRisks(
    [...new Set(planned.map((each) => each.settings))].map((settings) => {
      const group = planned.filter((each) => each.settings === settings);
      return {
        ...settings.input,
        pinned,
        previous: group.flatMap(({ task, flexible }) =>
          flexible.map((block) => ({ id: task.uuid, ...spanOf(block), reason: "" })),
        ),
        work: group.map(({ task, flexible, fixed }) => ({
          ...workItem(draft, task),
          remainingMin:
            task.estimate_min === undefined
              ? sumMinutes(flexible) + (leftOver.get(task.uuid)?.remainingMin ?? 0)
              : minutesToPlace(task, fixed, flexible, now),
        })),
      };
    }),
  );
  return { unplaced, risks };
}

const workItem = (draft: Draft, task: Task) => ({
  id: task.uuid,
  title: task.title,
  startDay: startDay(task),
  deadline: task.deadline,
  priority: task.priority,
  orderKey: draft.orderKey(task.uuid),
});

/**
 * Plans the chosen to-dos into free time and writes the difference to `draft`: a block
 * that keeps its time isn't touched, one that moves is updated, and only then are blocks
 * added or removed. With `scope: "unscheduled"` every existing block is fixed, and only
 * the minutes not on the calendar yet are placed.
 */
export function compileSchedule(
  draft: Draft,
  intent: SchedulePlan,
  ctx: CompileContext,
  zone: string,
  helpers: { taskFor: (id: string) => Task; instant: (text: string, zone: string) => number },
): { unplaced: Unplaced[]; taskUuids: string[]; settings: PlanSettings } {
  const now = ctx.now.getTime();
  const today = toZonedDayKey(now, zone);
  const horizonDays = intent.horizonDays ?? (!intent.taskUuids && intent.scope === "today" ? 1 : 7);
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 90)
    throw new IntentError("horizonDays must be a whole number from 1 to 90.");
  if (
    intent.frozenMin !== undefined &&
    !(Number.isFinite(intent.frozenMin) && intent.frozenMin >= 0)
  )
    throw new IntentError("frozenMin must be a number of minutes, 0 or more.");
  const instant = (text?: string) => (text === undefined ? undefined : helpers.instant(text, zone));
  const earliest = instant(intent.earliestStart);
  const latest = instant(intent.latestEnd);
  if (earliest !== undefined && latest !== undefined && latest <= earliest)
    throw new IntentError("latestEnd must be after earliestStart.");

  const chosen = selectTasks(
    draft,
    intent,
    today,
    addDays(today, horizonDays - 1),
    helpers.taskFor,
  );
  const selected = new Set(chosen.map((task) => task.uuid));
  const onlyAdds = !intent.taskUuids && intent.scope === "unscheduled";
  const horizonEnd = zonedInstant(addDays(today, horizonDays), 0, zone);
  // Blocks already under way or past the days being planned stay, whoever placed them.
  const isMovable = (block: TimeBlock) => {
    const { start, end } = spanOf(block);
    return (
      !onlyAdds &&
      block.task_uuid !== undefined &&
      selected.has(block.task_uuid) &&
      block.done_at === undefined &&
      block.pinned_at === undefined &&
      (block.source === "scheduler" || intent.protectManualBlocks === false) &&
      start >= now &&
      start < horizonEnd &&
      end > start
    );
  };
  const blocks = draft.list("time_blocks");
  const movable = blocks.filter(isMovable);
  const fixed = blocks.filter((block) => !isMovable(block));
  const ofTask = (list: readonly TimeBlock[], uuid: string) =>
    list
      .filter((block) => block.task_uuid === uuid)
      .sort(
        (a, b) =>
          spanOf(a).start - spanOf(b).start ||
          (draft.orderKey(a.uuid) < draft.orderKey(b.uuid) ? -1 : 1),
      );
  const work = chosen
    .map((task) => ({
      task,
      remainingMin: minutesToPlace(task, ofTask(fixed, task.uuid), ofTask(movable, task.uuid), now),
    }))
    .filter(({ remainingMin }) => !onlyAdds || remainingMin > 0);
  const tasks = work.map(({ task }) => task);

  // The times chosen depend on each to-do, on how much of it is already scheduled
  // (anywhere), and on every block in the days planned.
  for (const { uuid } of tasks) {
    draft.read("tasks", uuid);
    draft.readAll({ table: "time_blocks", where: { task_uuid: uuid } });
  }
  if (tasks.length)
    draft.readAll({ table: "time_blocks", window: { start: now, end: horizonEnd } });

  const input = {
    now: ctx.now,
    timeZone: zone,
    horizonDays,
    workingHours: ctx.workingHours ?? WEEKDAYS,
    busy: (ctx.externalBusy ?? []).filter(({ start, end }) => end > start),
    frozenMin: intent.frozenMin,
    earliestStartMs: earliest,
    latestEndMs: latest,
  };
  const result = plan({
    ...input,
    pinned: fixed.map(spanOf).filter(({ start, end }) => end > start),
    previous: movable.map((block) => ({ id: block.task_uuid ?? "", ...spanOf(block), reason: "" })),
    work: work.map(({ task, remainingMin }) => ({ ...workItem(draft, task), remainingMin })),
  });

  for (const task of tasks) {
    const unmatched = ofTask(movable, task.uuid);
    const moved: Placement[] = [];
    for (const placement of result.placements.filter((each) => each.id === task.uuid)) {
      const same = unmatched.findIndex((block) => {
        const { start, end } = spanOf(block);
        return start === placement.start && end === placement.end;
      });
      if (same >= 0) unmatched.splice(same, 1);
      else moved.push(placement);
    }
    for (const placement of moved) {
      const times = {
        ...blockTimes(placement.start, placement.end, zone),
        source: "scheduler" as const,
      };
      const block = unmatched.shift();
      const to = spanLabel(placement, zone);
      if (block) {
        const from = spanLabel(spanOf(block), zone);
        const summary = `Move "${task.title}" from ${from} to ${to}`;
        draft.update("time_blocks", block.uuid, times, summary, placement.reason);
      } else {
        const summary = `Schedule "${task.title}" ${to}`;
        draft.insert("time_blocks", { task_uuid: task.uuid, ...times }, summary, placement.reason);
      }
    }
    for (const block of unmatched) {
      const summary = `Remove the "${task.title}" block ${spanLabel(spanOf(block), zone)}`;
      draft.remove("time_blocks", block.uuid, summary);
    }
  }
  return {
    unplaced: result.unplaced,
    taskUuids: tasks.map((task) => task.uuid),
    settings: {
      input,
      fixed: new Set(fixed.map((block) => block.uuid)),
      estimated: new Set(tasks.filter(hasEstimate).map((task) => task.uuid)),
    },
  };
}
