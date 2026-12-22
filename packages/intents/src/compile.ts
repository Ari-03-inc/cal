import type { SyncedRow } from "@cal/backend/sync";
import {
  addDays,
  isDayKey,
  type Task,
  toZonedDayKey,
  toZonedOffsetIso,
  wallParts,
  zonedInstant,
} from "@cal/domain";
import { parseQuickEntry, type TaskEntry } from "@cal/nlp";
import type { Unplaced } from "@cal/scheduler";
import { Draft } from "./draft";
import { IntentError } from "./errors";
import { blockTimes, compileSchedule, outcome, type PlanSettings, spanLabel } from "./schedule";
import type { CalSnapshot, CompileContext, Intent, IntentTable, McpScope, Proposal } from "./types";
import { checkIntents, checkTaskFields } from "./validate";

type Of<K extends Intent["kind"]> = Extract<Intent, { kind: K }>;

const WRITE_SCOPE: Record<IntentTable, McpScope> = {
  areas: "tasks:write",
  projects: "tasks:write",
  tasks: "tasks:write",
  time_blocks: "schedule:write",
  habits: "habits:write",
  habit_entries: "habits:write",
  habit_pauses: "habits:write",
};

const LABELS: Record<Intent["kind"], string> = {
  create_task: "New To-Do",
  update_task: "Edit To-Do",
  complete_task: "Complete To-Do",
  delete_task: "Delete To-Do",
  schedule_plan: "Schedule To-Dos",
  move_block: "Move Block",
  delete_block: "Remove Block",
  log_habit: "Log Habit",
  pause_habit: "Pause Habits",
  resume_habits: "Resume Habits",
  create_project: "New Project",
  create_area: "New Area",
};

const NOUNS: Record<IntentTable, string> = {
  areas: "area",
  projects: "project",
  tasks: "to-do",
  time_blocks: "block",
  habits: "habit",
  habit_entries: "habit entry",
  habit_pauses: "pause",
};

function checkZone(zone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
  } catch {
    throw new IntentError(`"${zone}" isn't a time zone Cal knows.`);
  }
  return zone;
}

function checkTitle(title: string | undefined, noun: string) {
  const trimmed = title?.trim();
  if (!trimmed) throw new IntentError(`The ${noun} needs a title.`);
  return trimmed;
}

// An ISO instant in ms. Without an offset it is wall-clock time in `zone`, never the
// zone of whatever machine this runs on.
function parseInstant(text: string, zone: string) {
  const match =
    /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(
      text,
    );
  const [, day = "", hour, minute, second = "0", fraction = "", offset] = match ?? [];
  const ms = !isDayKey(day)
    ? Number.NaN
    : offset
      ? Date.parse(text)
      : Number(hour) < 24 && Number(minute) < 60 && Number(second) < 60
        ? zonedInstant(day, Number(hour) * 60 + Number(minute), zone) +
          Number(second) * 1000 +
          Number(fraction.slice(0, 3).padEnd(3, "0"))
        : Number.NaN;
  if (Number.isNaN(ms))
    throw new IntentError(`"${text}" isn't a date and time like 2026-10-28T10:00.`);
  return ms;
}

// `when` and its day, checked together. `current` supplies whichever one isn't given.
function whenFields(
  when: Task["when"] | undefined,
  day: string | null | undefined,
  current: { when?: Task["when"]; when_date?: string },
): { when?: Task["when"]; when_date?: string | null } {
  if (when === undefined && day === undefined) return {};
  if (when === undefined && day === null)
    throw new IntentError('To clear whenDate, also set when to "anytime", "someday" or "inbox".');
  const next = when ?? (current.when === "evening" ? "evening" : "date");
  if (next !== "date" && next !== "evening") {
    if (day) throw new IntentError(`A to-do set to "${next}" can't also have a whenDate.`);
    return { when: next, when_date: null };
  }
  const date = day === undefined ? current.when_date : day;
  if (!date) throw new IntentError(`A to-do set to "${next}" needs a whenDate.`);
  return { when: next, when_date: date };
}

/** Runs intents against a draft, one at a time, so each sees the ones before it. */
class Compiler {
  private readonly unplaced = new Map<string, Unplaced>();
  // Each planned to-do's latest plan.
  private readonly plans = new Map<string, PlanSettings>();
  private readonly tempIds = new Map<string, string>();

  constructor(
    readonly draft: Draft,
    private readonly ctx: CompileContext,
  ) {}

  outcome() {
    return outcome(this.draft, this.plans, this.unplaced, this.ctx.now.getTime());
  }

  run(intent: Intent) {
    switch (intent.kind) {
      case "create_task":
        return this.createTask(intent);
      case "update_task":
        return this.updateTask(intent);
      case "complete_task":
        return this.completeTask(intent);
      case "delete_task":
        return this.deleteTask(intent);
      case "schedule_plan":
        return this.schedulePlan(intent);
      case "move_block":
        return this.moveBlock(intent);
      case "delete_block":
        return this.deleteBlock(intent);
      case "log_habit":
        return this.logHabit(intent);
      case "pause_habit":
        return this.pauseHabit(intent);
      case "resume_habits":
        return this.resumeHabits(intent);
      case "create_project":
        return this.createProject(intent);
      case "create_area":
        return this.createArea(intent);
      default: {
        const unknown: never = intent;
        throw new IntentError(`Unknown intent ${JSON.stringify(unknown)}.`);
      }
    }
  }

  // The record `id` names. What an intent looks up, its outcome depends on.
  private find<T extends IntentTable>(table: T, id: string): SyncedRow<T> {
    const uuid = this.tempIds.get(id) ?? id;
    const row = this.draft.get(table, uuid);
    if (!row) throw new IntentError(`There is no ${NOUNS[table]} "${id}".`);
    this.draft.read(table, uuid);
    return row;
  }

  private name(tempId: string | undefined, uuid: string) {
    if (tempId === undefined) return;
    if (this.tempIds.has(tempId)) throw new IntentError(`tempId "${tempId}" is used twice.`);
    this.tempIds.set(tempId, uuid);
  }

  private iso(ms: number) {
    return toZonedOffsetIso(new Date(ms), this.ctx.timeZone);
  }

  // One past the highest position, so a new row lands at the end of its list.
  private endOf(table: "projects" | "areas") {
    return this.draft.list(table).reduce((last, row) => Math.max(last, row.position + 1), 0);
  }

  private blockTitle(block: SyncedRow<"time_blocks">) {
    const { task_uuid, habit_uuid } = block;
    const owner =
      (task_uuid && this.draft.get("tasks", task_uuid)) ||
      (habit_uuid && this.draft.get("habits", habit_uuid));
    const span = { start: Date.parse(block.start_at), end: Date.parse(block.end_at) };
    const label = spanLabel(span, this.ctx.timeZone);
    return { title: owner ? owner.title : "Untitled", label };
  }

  // The stored form of every task field but the title and When. `currentMode` is the
  // task's recurrence mode so far, which a new rule alone doesn't change.
  private taskFields(
    intent: Omit<Of<"update_task">, "kind" | "taskUuid">,
    currentMode?: Task["recurrence_mode"],
  ) {
    const { estimateMin, priority, projectUuid, areaUuid, tags, reminderAt } = intent;
    const project =
      typeof projectUuid === "string" ? this.find("projects", projectUuid).uuid : projectUuid;
    const area = typeof areaUuid === "string" ? this.find("areas", areaUuid).uuid : areaUuid;
    const { recurrenceRule: rule, recurrenceMode } = intent;
    // Repeats need a mode, so a new rule brings one; without a rule there is none.
    const newMode = rule && !currentMode ? "fixed" : undefined;
    return {
      notes: intent.notes,
      deadline: intent.deadline,
      estimate_min: estimateMin,
      priority,
      project_uuid: area && !project ? null : project,
      area_uuid: project ? null : area,
      tags: tags && (tags.join(",") || null),
      reminder_at:
        typeof reminderAt === "string"
          ? this.iso(parseInstant(reminderAt, this.ctx.timeZone))
          : reminderAt,
      recurrence_rule: rule,
      recurrence_mode:
        rule === null ? null : recurrenceMode === undefined ? newMode : recurrenceMode,
    };
  }

  private createTask(intent: Of<"create_task">) {
    const { ctx, draft } = this;
    const entry: Partial<TaskEntry> = intent.naturalText
      ? parseQuickEntry(intent.naturalText, {
          kind: "task",
          now: ctx.now,
          timeZone: ctx.timeZone,
          weekStartsOn: ctx.weekStartsOn,
          projects: draft
            .list("projects")
            .filter((each) => each.completed_at === undefined && each.canceled_at === undefined),
        })
      : {};
    const title = checkTitle(intent.title ?? entry.title, "to-do");
    // `null` is an answer too: the field stays empty whatever the text says.
    const pick = <V>(given: V | null | undefined, typed: V | undefined) =>
      given === undefined ? typed : given;
    const when = {
      ...(entry.when && { when: entry.when, when_date: entry.when_date }),
      ...whenFields(intent.when, intent.whenDate, entry),
    };
    const fields = {
      ...intent,
      deadline: pick(intent.deadline, entry.deadline),
      estimateMin: pick(intent.estimateMin, entry.estimate_min),
      priority: pick(intent.priority, entry.priority),
      projectUuid: pick(intent.projectUuid, intent.areaUuid ? undefined : entry.project_uuid),
      tags: pick(intent.tags, entry.tags),
      reminderAt: pick(intent.reminderAt, entry.reminder_at),
      recurrenceRule: pick(intent.recurrenceRule, entry.rrule),
      recurrenceMode: pick(intent.recurrenceMode, entry.repeat),
    };
    // The text can say things no field would be allowed to, such as an endless estimate.
    checkTaskFields({ ...fields, whenDate: when.when_date });
    const given = this.taskFields(fields);
    // A new row has empty fields rather than cleared ones.
    const orAbsent = <V>(value: V | null | undefined) => value ?? undefined;
    const uuid = draft.insert(
      "tasks",
      {
        title,
        position: -1,
        when: when.when ?? "inbox",
        when_date: orAbsent(when.when_date),
        notes: orAbsent(given.notes),
        deadline: orAbsent(given.deadline),
        estimate_min: orAbsent(given.estimate_min),
        priority: orAbsent(given.priority),
        project_uuid: orAbsent(given.project_uuid),
        area_uuid: orAbsent(given.area_uuid),
        tags: orAbsent(given.tags),
        reminder_at: orAbsent(given.reminder_at),
        recurrence_rule: orAbsent(given.recurrence_rule),
        recurrence_mode: orAbsent(given.recurrence_mode),
      },
      `Add to-do "${title}"`,
    );
    this.name(intent.tempId, uuid);

    // A time in the text places a block, on the day given here if that differs. An
    // undated When given here means no block at all.
    if (!entry.start_at || (intent.when && !when.when_date)) return;
    let start = Date.parse(entry.start_at);
    if (intent.whenDate && intent.whenDate !== toZonedDayKey(start, ctx.timeZone)) {
      const { hour, minute } = wallParts(start, ctx.timeZone);
      start = zonedInstant(intent.whenDate, hour * 60 + minute, ctx.timeZone);
    }
    const end = start + (given.estimate_min ?? 30) * 60_000;
    draft.readAll({ table: "time_blocks", window: { start, end } });
    draft.insert(
      "time_blocks",
      {
        task_uuid: uuid,
        ...blockTimes(start, end, ctx.timeZone),
        source: "manual",
      },
      `Schedule "${title}" ${spanLabel({ start, end }, ctx.timeZone)}`,
    );
  }

  private updateTask(intent: Of<"update_task">) {
    const task = this.find("tasks", intent.taskUuid);
    this.draft.update(
      "tasks",
      task.uuid,
      {
        title: intent.title === undefined ? undefined : checkTitle(intent.title, "to-do"),
        ...this.taskFields(intent, task.recurrence_mode),
        ...whenFields(intent.when, intent.whenDate, task),
      },
      `Edit to-do "${task.title}"`,
    );
  }

  private completeTask({ taskUuid, done = true }: Of<"complete_task">) {
    const task = this.find("tasks", taskUuid);
    if (done && task.completed_at !== undefined) return;
    this.draft.update(
      "tasks",
      task.uuid,
      { completed_at: done ? this.ctx.now.getTime() : null, canceled_at: null },
      `${done ? "Complete" : "Reopen"} to-do "${task.title}"`,
    );
  }

  private deleteTask({ taskUuid }: Of<"delete_task">) {
    const task = this.find("tasks", taskUuid);
    // A block added to it since would be left without its to-do.
    this.draft.readAll({ table: "time_blocks", where: { task_uuid: task.uuid } });
    for (const block of this.draft.list("time_blocks")) {
      if (block.task_uuid === task.uuid) this.removeBlock(block);
    }
    this.draft.remove("tasks", task.uuid, `Delete to-do "${task.title}"`);
  }

  private schedulePlan(intent: Of<"schedule_plan">) {
    const zone = intent.timeZone ? checkZone(intent.timeZone) : this.ctx.timeZone;
    const { unplaced, taskUuids, settings } = compileSchedule(this.draft, intent, this.ctx, zone, {
      taskFor: (id) => this.find("tasks", id),
      instant: parseInstant,
    });
    // A later plan's word on a to-do replaces an earlier one's.
    for (const uuid of taskUuids) {
      this.unplaced.delete(uuid);
      this.plans.set(uuid, settings);
    }
    for (const each of unplaced) this.unplaced.set(each.id, each);
  }

  private moveBlock(intent: Of<"move_block">) {
    const { timeZone } = this.ctx;
    const block = this.find("time_blocks", intent.blockUuid);
    const start = parseInstant(intent.start, timeZone);
    const end = intent.end
      ? parseInstant(intent.end, timeZone)
      : start + Date.parse(block.end_at) - Date.parse(block.start_at);
    const times = blockTimes(start, end, timeZone);
    if (block.task_uuid) this.draft.read("tasks", block.task_uuid);
    if (block.habit_uuid) this.draft.read("habits", block.habit_uuid);
    this.draft.readAll({ table: "time_blocks", window: { start, end } });
    const { title, label } = this.blockTitle(block);
    this.draft.update(
      "time_blocks",
      block.uuid,
      {
        ...times,
        // Moved on request, so the scheduler leaves it alone, as when the user drags it.
        pinned_at: this.ctx.now.getTime(),
      },
      `Move "${title}" from ${label} to ${spanLabel({ start, end }, timeZone)}`,
    );
  }

  private deleteBlock({ blockUuid }: Of<"delete_block">) {
    this.removeBlock(this.find("time_blocks", blockUuid));
  }

  private removeBlock(block: SyncedRow<"time_blocks">) {
    const { title, label } = this.blockTitle(block);
    this.draft.remove("time_blocks", block.uuid, `Remove the "${title}" block ${label}`);
  }

  private logHabit({ habitUuid, date, value = 1 }: Of<"log_habit">) {
    const habit = this.find("habits", habitUuid);
    // Another device's check-off for the day would make this a second one.
    this.draft.readAll({ table: "habit_entries", where: { habit_uuid: habit.uuid, date } });
    const entries = this.draft
      .list("habit_entries")
      .filter((entry) => entry.habit_uuid === habit.uuid && entry.date === date);
    if (entries.length === 1 && entries[0]?.value === value) return;
    for (const entry of entries) {
      const summary = `Clear "${habit.title}" on ${date} (was ${entry.value})`;
      this.draft.remove("habit_entries", entry.uuid, summary);
    }
    if (!value) return;
    this.draft.insert(
      "habit_entries",
      { habit_uuid: habit.uuid, date, value, source: "manual" },
      `Log "${habit.title}" on ${date}${habit.kind === "measure" || value !== 1 ? `: ${value}` : ""}`,
    );
  }

  private pauseHabit({ habitUuids, start, end, label }: Of<"pause_habit">) {
    if (start > end) throw new IntentError(`The pause ends (${end}) before it starts (${start}).`);
    // Every id is checked before any row is added. None at all pauses every habit.
    const habits = habitUuids?.length
      ? new Set(habitUuids.map((id) => this.find("habits", id)))
      : [undefined];
    const reason = label?.trim() || undefined;
    for (const habit of habits) {
      this.draft.insert(
        "habit_pauses",
        { habit_uuid: habit?.uuid, start_date: start, end_date: end, label: reason },
        `Pause ${habit ? `"${habit.title}"` : "all habits"} from ${start} through ${end}`,
      );
    }
  }

  // The same rules as the app's Resume: a pause that began earlier ends yesterday, one
  // that began today is deleted, and resuming one habit out of a pause on every habit
  // leaves the others paused, each with its own row.
  private resumeHabits({ today, habitUuid }: Of<"resume_habits">) {
    const { draft } = this;
    const selected = habitUuid === undefined ? undefined : this.find("habits", habitUuid);
    const others = draft
      .list("habits")
      .filter((habit) => habit.uuid !== selected?.uuid && habit.archived_at === undefined);
    // A pause added since might need ending too.
    draft.readAll({ table: "habit_pauses" });
    const summary = `Resume ${selected ? `"${selected.title}"` : "habits"} on ${today}`;
    for (const pause of draft.list("habit_pauses")) {
      if (pause.start_date > today || pause.end_date < today) continue;
      if (selected && pause.habit_uuid && pause.habit_uuid !== selected.uuid) continue;
      if (pause.start_date === today) draft.remove("habit_pauses", pause.uuid, summary);
      else draft.update("habit_pauses", pause.uuid, { end_date: addDays(today, -1) }, summary);
      if (!selected || pause.habit_uuid) continue;
      // A habit added or unarchived since would need a row of its own to stay paused.
      draft.readAll({ table: "habits" });
      for (const habit of others) {
        draft.read("habits", habit.uuid);
        draft.insert(
          "habit_pauses",
          {
            habit_uuid: habit.uuid,
            start_date: today,
            end_date: pause.end_date,
            label: pause.label,
          },
          `Keep "${habit.title}" paused through ${pause.end_date}`,
        );
      }
    }
  }

  private createProject(intent: Of<"create_project">) {
    const title = checkTitle(intent.title, "project");
    const uuid = this.draft.insert(
      "projects",
      {
        title,
        notes: intent.notes,
        area_uuid:
          intent.areaUuid === undefined ? undefined : this.find("areas", intent.areaUuid).uuid,
        deadline: intent.deadline,
        position: this.endOf("projects"),
      },
      `Add project "${title}"`,
    );
    this.name(intent.tempId, uuid);
  }

  private createArea(intent: Of<"create_area">) {
    const title = checkTitle(intent.title, "area");
    const fields = { title, position: this.endOf("areas") };
    this.name(intent.tempId, this.draft.insert("areas", fields, `Add area "${title}"`));
  }
}

/**
 * Turns requested changes into a proposal: the exact record changes they come to, for a
 * person to review and `applyProposal` to make. Pure apart from new ids, and reads
 * nothing from the machine's own clock or time zone. Throws `IntentError` when a request
 * is malformed (callers may pass unchecked JSON) or makes no sense; nothing is ever
 * half-compiled.
 *
 * Partial coverage: a block's time is only as good as the calendars it was checked
 * against. When `ctx.coverage` is anything but "full", a proposal that plans, adds, moves
 * or resizes time blocks still compiles, for review, but has `requiresLocalFinalization`
 * set, whoever asked for it. Changes that don't depend on free time (editing or finishing
 * a to-do, deleting a block, habits) never need it.
 */
export function compileIntents(
  snapshot: CalSnapshot,
  intents: readonly Intent[],
  ctx: CompileContext,
): Proposal {
  checkIntents(intents);
  checkZone(ctx.timeZone);
  const newId = ctx.newId ?? (() => crypto.randomUUID());
  const draft = new Draft(snapshot, ctx.now.getTime(), newId);
  const compiler = new Compiler(draft, ctx);
  for (const intent of intents) compiler.run(intent);

  const { changes, preconditions, collectionPreconditions } = draft.changes();
  const { unplaced, risks } = compiler.outcome();
  // A plan counts even when it changes nothing: seeing more events might change that.
  const choosesTimes =
    intents.some((intent) => intent.kind === "schedule_plan") ||
    changes.some(
      (change) =>
        change.table === "time_blocks" &&
        change.kind !== "remove" &&
        ("start_at" in change.after || "end_at" in change.after),
    );
  const requiresLocalFinalization = choosesTimes && ctx.coverage.level !== "full";
  const summary = [
    ...new Set(changes.map((change) => change.summary)),
    ...unplaced.map(({ id, remainingMin, reason }) => {
      const title = draft.get("tasks", id)?.title ?? "Untitled";
      return `Couldn't fit ${remainingMin}m of "${title}": ${reason}`;
    }),
    ...risks.map(
      ({ deadline, workMin, freeMin }) =>
        `At risk by ${deadline}: ${workMin}m of work, ${Math.floor(freeMin)}m free`,
    ),
  ];
  if (!summary.length) summary.push("Nothing to change");
  if (requiresLocalFinalization)
    summary.push("Some calendar events weren't visible, so these times may clash with them");

  const [first] = intents;
  const label = intents.length === 1 && first ? LABELS[first.kind] : "Apply Proposal";
  return {
    id: newId(),
    label: ctx.label ?? label,
    status: "pending",
    origin: ctx.origin,
    createdAt: ctx.now.getTime(),
    coverage: ctx.coverage,
    intents: [...intents],
    changes,
    preconditions,
    collectionPreconditions,
    requiredScopes: [
      ...new Set(
        changes.flatMap(({ table }) =>
          table === "settings" || table === "meeting_notes" ? [] : [WRITE_SCOPE[table]],
        ),
      ),
    ].sort(),
    requiresLocalFinalization,
    summary,
    unplaced,
    risks,
  };
}

/**
 * Compiles a proposal's request again, against current records and with new uuids. This is
 * the way to redo a proposal that was applied and undone, or went stale: its own uuids
 * can't be reused, since the server never brings a deleted record back. `ctx` can also
 * see more than the first time, such as a device finishing a remote plan.
 *
 * The request keeps the uuids it was made with. Undoing a deletion brings the record back
 * under a new uuid, since the server's deletes are final, so a request naming a record that
 * was deleted and restored fails here with "There is no ...". Whoever recompiles it must
 * first replace those uuids in `intents` with the current ones, from app-core's
 * `history.resolve(uuid)`. That mapping lasts only as long as the `History` it came from.
 */
export const recompileProposal = (
  snapshot: CalSnapshot,
  { intents, origin, label }: Pick<Proposal, "intents" | "origin" | "label">,
  ctx: Omit<CompileContext, "origin" | "label">,
) => compileIntents(snapshot, intents, { ...ctx, origin, label });
