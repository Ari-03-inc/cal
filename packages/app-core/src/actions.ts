import type { SyncedTable } from "@cal/backend/sync";
import {
  addDays,
  type DayKey,
  dropLengthMinutes,
  type HabitEntry,
  type Interval,
  localTimeZone,
  nextFreeSlot,
  type Task,
  type TimeBlock,
  toOffsetIso,
} from "@cal/domain";
import type { TaskEntry } from "@cal/nlp";
import type { NewRow, RowPatch } from "@cal/sync";
import type { DataSource } from "./data";
import type { ExternalChange, History, Writer } from "./history";
import {
  type ApplicableProposal,
  checkProposal,
  type ProposalOptions,
  type ProposalRecords,
  ProposalStaleError,
} from "./proposals";

/**
 * The to-do fields a Quick Entry parse names, for a new to-do or one being updated.
 * Fields the text didn't name are absent, so they keep the list's or the to-do's values.
 */
export function entryFields(entry: TaskEntry): Partial<NewRow<"tasks">> {
  return {
    ...(entry.when && { when: entry.when, when_date: entry.when_date }),
    ...(entry.deadline && { deadline: entry.deadline }),
    ...(entry.estimate_min !== undefined && { estimate_min: entry.estimate_min }),
    ...(entry.priority !== undefined && { priority: entry.priority }),
    ...(entry.project_uuid && { project_uuid: entry.project_uuid }),
    ...(entry.tags?.length && { tags: entry.tags.join(",") }),
    ...(entry.reminder_at && { reminder_at: entry.reminder_at }),
    ...(entry.rrule && {
      recurrence_rule: entry.rrule,
      recurrence_mode: entry.repeat === "after_completion" ? "after_completion" : "fixed",
    }),
  };
}

// Places the block a parse with a time asks for: `minutes` long (the to-do's estimate),
// else 30.
async function placeEntryBlock(
  tx: Writer,
  taskUuid: string,
  entry: TaskEntry,
  minutes: number | undefined,
) {
  if (!entry.start_at) return;
  const start = new Date(entry.start_at);
  const end = new Date(start.getTime() + (minutes ?? 30) * 60_000);
  await tx.insert("time_blocks", {
    task_uuid: taskUuid,
    start_at: toOffsetIso(start),
    end_at: toOffsetIso(end),
    time_zone: localTimeZone(),
    source: "manual",
  });
}

export interface PauseInput {
  habitUuids?: readonly string[];
  start: DayKey;
  end: DayKey;
  label?: string;
}

/**
 * The writes behind every action, each taking the transaction to write in, so several
 * can make up one undoable step. Cascades (a task's blocks) and completion rules live
 * here, in one place.
 */
export function createStepActions(source: DataSource, now: () => Date = () => new Date()) {
  const stamp = () => now().getTime();
  // What `checkProposal` looks at, read ahead because it can't wait for reads itself.
  const recordsFor = async (tx: Writer, proposal: ApplicableProposal): Promise<ProposalRecords> => {
    const { id, preconditions, collectionPreconditions, changes } = proposal;
    const rows = new Map<SyncedTable, readonly { uuid: string; updated_at: number }[]>();
    for (const { table } of [...preconditions, ...collectionPreconditions, ...changes])
      if (!rows.has(table)) rows.set(table, await source.list(table));
    const deleted = new Set<string>();
    for (const { table, uuid } of changes)
      if (await tx.isDeleted(table, uuid)) deleted.add(`${table}/${uuid}`);
    const applied = await tx.isApplied(id);
    return {
      isApplied: () => applied,
      isDeleted: (table, uuid) => deleted.has(`${table}/${uuid}`),
      list: (table) => rows.get(table) ?? [],
      get: (table, uuid) => rows.get(table)?.find((row) => row.uuid === tx.resolve(uuid)),
    };
  };
  const blocksOf = async (taskUuid: string) =>
    (await source.list("time_blocks")).filter((block) => block.task_uuid === taskUuid);
  // One past the highest position in `table`, so a new row lands at the end of its list.
  const endOf = async (table: "projects" | "areas" | "habits") =>
    (await source.list(table)).reduce((last, row) => Math.max(last, row.position + 1), 0);

  return {
    createTask: (tx: Writer, task: NewRow<"tasks">) => tx.insert("tasks", task),

    /**
     * Adds a to-do from a Quick Entry parse, over the defaults of the list it was typed
     * in (a typed When replaces the list's day), plus a block when a time was given.
     */
    createFromEntry: async (
      tx: Writer,
      entry: TaskEntry,
      defaults: Partial<NewRow<"tasks">> = {},
    ) => {
      const uuid = await tx.insert("tasks", {
        position: -1,
        when: "inbox",
        ...defaults,
        ...entryFields(entry),
        title: entry.title,
      });
      await placeEntryBlock(tx, uuid, entry, entry.estimate_min ?? defaults.estimate_min);
      return uuid;
    },

    /**
     * Applies a parse to an existing to-do (a new to-do's card, as it closes): the clean
     * title and the fields the text names, plus a block when a time was given, as one
     * step. Fields the text didn't name keep their values; `extra` rides along (notes).
     * Where the text and a chip set by hand name the same field, the text wins: it was
     * typed in the same card, so it is the latest word on it.
     */
    applyEntry: async (
      tx: Writer,
      uuid: string,
      entry: TaskEntry,
      extra: RowPatch<"tasks"> = {},
    ) => {
      const id = tx.resolve(uuid);
      const task = await source.get("tasks", id);
      if (!task) return false;
      await tx.update("tasks", id, {
        ...extra,
        ...entryFields(entry),
        // An undated When (someday, anytime) clears the day the list gave it, and a
        // typed project takes the to-do out of its area, as the Project chip does.
        ...(entry.when && { when_date: entry.when_date ?? null }),
        ...(entry.project_uuid && { area_uuid: null }),
        title: entry.title,
      });
      await placeEntryBlock(tx, id, entry, entry.estimate_min ?? task.estimate_min);
      return true;
    },

    updateTask: (tx: Writer, uuid: string, patch: RowPatch<"tasks">) =>
      tx.update("tasks", uuid, patch),

    // Checks a task off (or back on). Its blocks stay on the calendar as history.
    setTaskDone: (tx: Writer, uuid: string, done: boolean) =>
      tx.update("tasks", uuid, { completed_at: done ? stamp() : null, canceled_at: null }),

    // Deletes a task and its time blocks. Deleting a block never deletes its task.
    deleteTask: async (tx: Writer, uuid: string) => {
      const id = tx.resolve(uuid);
      for (const block of await blocksOf(id)) await tx.remove("time_blocks", block.uuid);
      return tx.remove("tasks", id);
    },

    // Sets When: a day (optionally this evening), or one of the undated lists.
    setWhen: (tx: Writer, uuid: string, when: Task["when"], day?: DayKey) =>
      tx.update("tasks", uuid, {
        when,
        when_date: when === "date" || when === "evening" ? day : null,
      }),

    // Places a block for a task (dragged from the sidebar, or `X`).
    scheduleTask: (tx: Writer, taskUuid: string, start: Date, end: Date) =>
      tx.insert("time_blocks", {
        task_uuid: taskUuid,
        start_at: toOffsetIso(start),
        end_at: toOffsetIso(end),
        time_zone: localTimeZone(),
        source: "manual",
      }),

    /**
     * Places a task in the next free slot today (`X`, or Schedule on iOS), around `busy`
     * (the device's events) and every block, including ones running in from yesterday.
     * The slot is chosen inside the history queue, so quick repeats see each other's
     * blocks. Resolves false when the working day is full.
     */
    scheduleNext: async (tx: Writer, taskUuid: string, busy: readonly Interval[]) => {
      const task = await source.get("tasks", tx.resolve(taskUuid));
      if (!task) return false;
      const at = now();
      const blocks = await source.list("time_blocks");
      const taken = [
        ...busy,
        ...blocks.map((block) => ({
          start: new Date(block.start_at),
          end: new Date(block.end_at),
        })),
      ];
      const slot = nextFreeSlot(taken, at, dropLengthMinutes(task, blocks, at));
      if (!slot) return false;
      await tx.insert("time_blocks", {
        task_uuid: task.uuid,
        start_at: toOffsetIso(slot.start),
        end_at: toOffsetIso(slot.end),
        time_zone: localTimeZone(),
        source: "manual",
      });
      return true;
    },

    // Moves or resizes a block. A block the user moved is pinned against the scheduler.
    moveBlock: (tx: Writer, uuid: string, start: Date, end: Date) =>
      tx.update("time_blocks", uuid, {
        start_at: toOffsetIso(start),
        end_at: toOffsetIso(end),
        time_zone: localTimeZone(),
        pinned_at: stamp(),
      }),

    deleteBlock: (tx: Writer, uuid: string) => tx.remove("time_blocks", uuid),

    /**
     * Checks a block's box. With `session` only that block is marked done ("Done for
     * this session"); otherwise the task is completed too, along with the block.
     */
    setBlockDone: async (tx: Writer, block: TimeBlock, done: boolean, session = false) => {
      await tx.update("time_blocks", block.uuid, { done_at: done ? stamp() : null });
      if (!session && block.task_uuid) {
        await tx.update("tasks", block.task_uuid, { completed_at: done ? stamp() : null });
      }
    },

    // Adds a project at the end of the list, inside `area_uuid` when given.
    createProject: async (tx: Writer, project: Omit<NewRow<"projects">, "position">) =>
      tx.insert("projects", { ...project, position: await endOf("projects") }),

    updateProject: (tx: Writer, uuid: string, patch: RowPatch<"projects">) =>
      tx.update("projects", uuid, patch),

    // Deletes a project. Its to-dos stay: they move out of it, into its area if it had one.
    deleteProject: async (tx: Writer, uuid: string) => {
      const id = tx.resolve(uuid);
      const project = await source.get("projects", id);
      if (!project) return false;
      for (const task of await source.list("tasks")) {
        if (task.project_uuid !== id) continue;
        await tx.update("tasks", task.uuid, {
          project_uuid: null,
          area_uuid: task.area_uuid ?? project.area_uuid ?? null,
        });
      }
      return tx.remove("projects", id);
    },

    // Adds an area at the end of the list.
    createArea: async (tx: Writer, area: Omit<NewRow<"areas">, "position">) =>
      tx.insert("areas", { ...area, position: await endOf("areas") }),

    updateArea: (tx: Writer, uuid: string, patch: RowPatch<"areas">) =>
      tx.update("areas", uuid, patch),

    // Deletes an area. Its projects and to-dos stay, outside any area.
    deleteArea: async (tx: Writer, uuid: string) => {
      const id = tx.resolve(uuid);
      for (const project of await source.list("projects")) {
        if (project.area_uuid === id)
          await tx.update("projects", project.uuid, { area_uuid: null });
      }
      for (const task of await source.list("tasks")) {
        if (task.area_uuid === id) await tx.update("tasks", task.uuid, { area_uuid: null });
      }
      return tx.remove("areas", id);
    },

    // Adds a habit at the end of the list.
    createHabit: async (tx: Writer, habit: Omit<NewRow<"habits">, "position">) =>
      tx.insert("habits", { ...habit, position: await endOf("habits") }),

    updateHabit: (tx: Writer, uuid: string, patch: RowPatch<"habits">) =>
      tx.update("habits", uuid, patch),

    // Pauses the habits given, or every habit when none are. Inverted dates do nothing.
    pauseHabits: async (tx: Writer, { habitUuids, start, end, label }: PauseInput) => {
      const uuids: string[] = [];
      if (start > end) return uuids;
      const selected = habitUuids?.length ? new Set(habitUuids) : [undefined];
      for (const habit_uuid of selected) {
        const uuid = await tx.insert("habit_pauses", {
          habit_uuid,
          start_date: start,
          end_date: end,
          label,
        });
        uuids.push(uuid);
      }
      return uuids;
    },

    skipHabit: (tx: Writer, habitUuid: string, day: DayKey) =>
      tx.insert("habit_pauses", { habit_uuid: habitUuid, start_date: day, end_date: day }),

    updatePause: async (
      tx: Writer,
      uuid: string,
      patch: { start_date?: DayKey; end_date?: DayKey; label?: string | null },
    ) => {
      const id = tx.resolve(uuid);
      const current = await source.get("habit_pauses", id);
      if (!current) return;
      if ((patch.start_date ?? current.start_date) > (patch.end_date ?? current.end_date)) return;
      return tx.update("habit_pauses", id, patch);
    },

    removePause: (tx: Writer, uuid: string) => tx.remove("habit_pauses", uuid),

    resumeHabits: async (tx: Writer, today: DayKey, habitUuid?: string) => {
      const selected = habitUuid && tx.resolve(habitUuid);
      const yesterday = addDays(today, -1);
      for (const pause of await source.list("habit_pauses")) {
        if (pause.start_date > today || pause.end_date < today) continue;
        if (selected && pause.habit_uuid && pause.habit_uuid !== selected) continue;
        if (pause.start_date === today) await tx.remove("habit_pauses", pause.uuid);
        else await tx.update("habit_pauses", pause.uuid, { end_date: yesterday });

        // Keep the history global. Only the remainder needs individual pauses.
        if (selected && !pause.habit_uuid) {
          for (const habit of await source.list("habits")) {
            if (habit.uuid === selected || habit.archived_at !== undefined) continue;
            await tx.insert("habit_pauses", {
              habit_uuid: habit.uuid,
              start_date: today,
              end_date: pause.end_date,
              label: pause.label,
            });
          }
        }
      }
    },

    // Logs a habit for a day, replacing that day's value; a value of 0 unchecks it.
    logHabit: async (
      tx: Writer,
      habitUuid: string,
      date: DayKey,
      value: number,
      entrySource: HabitEntry["source"] = "manual",
    ) => {
      const habit = tx.resolve(habitUuid);
      const entries = (await source.list("habit_entries")).filter(
        (entry) => entry.habit_uuid === habit && entry.date === date,
      );
      for (const entry of entries) await tx.remove("habit_entries", entry.uuid);
      if (value) {
        await tx.insert("habit_entries", {
          habit_uuid: habitUuid,
          date,
          value,
          source: entrySource,
        });
      }
    },

    /**
     * Makes a proposal's changes, once. Everything is checked before the first write:
     * - its times were chosen with every calendar in view, unless `allowPartialCoverage`;
     * - neither it nor any uuid it inserts was used before (even if undone since): the
     *   server keeps deletes for good, so a reused uuid would vanish again on sync;
     * - every record and set of rows it was based on is as it was then.
     *
     * The history queue keeps this process's own writes from landing between the checks
     * and the writes, but not a sync or another process. A `DataSource` with its own
     * `applyProposal` closes that gap by doing both in one store transaction.
     */
    applyProposal: async (
      tx: Writer,
      proposal: ApplicableProposal,
      options: ProposalOptions = {},
    ) => {
      const { id, changes } = proposal;
      checkProposal(proposal, options, await recordsFor(tx, proposal));
      for (const change of changes) {
        const { table, uuid } = change;
        if (change.kind === "insert") {
          // A proposal's fields are plain data; the store checks their types on insert.
          await tx.insert(table, { ...change.after, uuid } as NewRow<SyncedTable>);
          continue;
        }
        const done =
          change.kind === "update"
            ? await tx.update(table, uuid, change.after)
            : await tx.remove(table, uuid);
        // Gone since the check above: a synced delete landed between the two.
        if (!done) throw new ProposalStaleError([{ table, uuid }]);
      }
      tx.proposals.add(id);
    },
  };
}

/**
 * Everything the UI can change, each as one undoable step. Views call these rather than
 * writing tables; the writes themselves are in `createStepActions`.
 */
export function createActions(history: History, now: () => Date = () => new Date()) {
  const steps = createStepActions(history.source, now);

  return {
    createTask: (task: NewRow<"tasks">) =>
      history.transact("New To-Do", (tx) => steps.createTask(tx, task)),

    createFromEntry: (entry: TaskEntry, defaults: Partial<NewRow<"tasks">> = {}) =>
      history.transact("New To-Do", (tx) => steps.createFromEntry(tx, entry, defaults)),

    applyEntry: (uuid: string, entry: TaskEntry, extra: RowPatch<"tasks"> = {}) =>
      history.transact("Edit To-Do", (tx) => steps.applyEntry(tx, uuid, entry, extra)),

    updateTask: (uuid: string, patch: RowPatch<"tasks">, label = "Edit To-Do") =>
      history.transact(label, (tx) => steps.updateTask(tx, uuid, patch)),

    setTaskDone: (uuid: string, done: boolean) =>
      history.transact(done ? "Complete To-Do" : "Reopen To-Do", (tx) =>
        steps.setTaskDone(tx, uuid, done),
      ),

    deleteTask: (uuid: string) =>
      history.transact("Delete To-Do", (tx) => steps.deleteTask(tx, uuid)),

    setWhen: (uuid: string, when: Task["when"], day?: DayKey) =>
      history.transact("Set When", (tx) => steps.setWhen(tx, uuid, when, day)),

    scheduleTask: (taskUuid: string, start: Date, end: Date) =>
      history.transact("Schedule To-Do", (tx) => steps.scheduleTask(tx, taskUuid, start, end)),

    scheduleNext: (taskUuid: string, busy: readonly Interval[]) =>
      history.transact("Schedule To-Do", (tx) => steps.scheduleNext(tx, taskUuid, busy)),

    moveBlock: (uuid: string, start: Date, end: Date) =>
      history.transact("Move Block", (tx) => steps.moveBlock(tx, uuid, start, end)),

    deleteBlock: (uuid: string) =>
      history.transact("Remove Block", (tx) => steps.deleteBlock(tx, uuid)),

    setBlockDone: (block: TimeBlock, done: boolean, session = false) =>
      history.transact(done ? "Complete Block" : "Reopen Block", (tx) =>
        steps.setBlockDone(tx, block, done, session),
      ),

    createProject: (project: Omit<NewRow<"projects">, "position">) =>
      history.transact("New Project", (tx) => steps.createProject(tx, project)),

    updateProject: (uuid: string, patch: RowPatch<"projects">, label = "Edit Project") =>
      history.transact(label, (tx) => steps.updateProject(tx, uuid, patch)),

    deleteProject: (uuid: string) =>
      history.transact("Delete Project", (tx) => steps.deleteProject(tx, uuid)),

    createArea: (area: Omit<NewRow<"areas">, "position">) =>
      history.transact("New Area", (tx) => steps.createArea(tx, area)),

    updateArea: (uuid: string, patch: RowPatch<"areas">, label = "Edit Area") =>
      history.transact(label, (tx) => steps.updateArea(tx, uuid, patch)),

    deleteArea: (uuid: string) =>
      history.transact("Delete Area", (tx) => steps.deleteArea(tx, uuid)),

    createHabit: (habit: Omit<NewRow<"habits">, "position">) =>
      history.transact("New Habit", (tx) => steps.createHabit(tx, habit)),

    updateHabit: (uuid: string, patch: RowPatch<"habits">, label = "Edit Habit") =>
      history.transact(label, (tx) => steps.updateHabit(tx, uuid, patch)),

    pauseHabits: (pause: PauseInput) =>
      history.transact("Pause Habits", (tx) => steps.pauseHabits(tx, pause)),

    skipHabit: (habitUuid: string, day: DayKey) =>
      history.transact("Skip Habit", (tx) => steps.skipHabit(tx, habitUuid, day)),

    updatePause: (
      uuid: string,
      patch: { start_date?: DayKey; end_date?: DayKey; label?: string | null },
    ) => history.transact("Edit Pause", (tx) => steps.updatePause(tx, uuid, patch)),

    removePause: (uuid: string) =>
      history.transact("Remove Pause", (tx) => steps.removePause(tx, uuid)),

    resumeHabits: (today: DayKey, habitUuid?: string) =>
      history.transact("Resume Habits", (tx) => steps.resumeHabits(tx, today, habitUuid)),

    logHabit: (
      habitUuid: string,
      date: DayKey,
      value: number,
      entrySource: HabitEntry["source"] = "manual",
    ) =>
      history.transact(value ? "Log Habit" : "Uncheck Habit", (tx) =>
        steps.logHabit(tx, habitUuid, date, value, entrySource),
      ),

    // Applies a proposal all at once: one ⌘Z undoes it, and a failure changes nothing.
    // `external` is a change outside Cal's tables that belongs to the same step.
    applyProposal: (
      proposal: ApplicableProposal,
      options?: ProposalOptions,
      external?: ExternalChange,
    ) => {
      const { source } = history;
      const apply = source.applyProposal;
      if (apply) return history.adopt(() => apply(proposal, options), external);
      return history.transact(proposal.label, async (tx) => {
        if (external) await tx.external(external.run, external.inverse);
        await steps.applyProposal(tx, proposal, options);
      });
    },
  };
}

export type Actions = ReturnType<typeof createActions>;
export type StepActions = ReturnType<typeof createStepActions>;
