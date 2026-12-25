import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { type CalSnapshot, compileIntents, type Intent, recompileProposal } from "@cal/intents";
import { LocalStore, type SqlDatabase, type SqlRow } from "@cal/sync";
import {
  applyToStore,
  bindingFor,
  CommandRegistry,
  commandsUsing,
  createActions,
  createStepActions,
  type DataSource,
  History,
  HistoryStaleError,
  type KeyInput,
  keyLabels,
  matches,
  normalizeBinding,
  type ProposalLedger,
  ProposalRequiresLocalFinalizationError,
  ProposalReusedError,
  ProposalStaleError,
  pausePatch,
  RollbackError,
  sameKeys,
  searchCommands,
  searchShortcuts,
  storeSource,
  withKeys,
} from "../src";

function memoryStore(db = new Database(":memory:")) {
  const adapter: SqlDatabase = {
    run: (sql, params = []) => {
      db.query(sql).run(...params);
    },
    all: (sql, params = []) => db.query<SqlRow, SqlRow[keyof SqlRow][]>(sql).all(...params),
    transaction: (fn) => db.transaction(fn)(),
  };
  return new LocalStore(adapter);
}

const daily = { kind: "check", schedule: "fixed", display: "list" } as const;

function setup() {
  const store = memoryStore();
  const history = new History(storeSource(store));
  const actions = createActions(history, () => new Date(2026, 9, 28, 10, 40));
  return { store, history, actions };
}

const key = (key: string, mods: Partial<KeyInput> = {}): KeyInput => ({
  key,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
});

describe("History", () => {
  test("undo and redo an edit", async () => {
    const { store, history, actions } = setup();
    const uuid = await actions.createTask({ title: "Plan", position: 0, when: "inbox" });
    await actions.updateTask(uuid, { title: "Plan the week", notes: "Monday" });
    expect(history.nextUndo).toBe("Edit To-Do");

    await history.undo();
    expect(store.get("tasks", uuid)).toMatchObject({ title: "Plan" });
    expect(store.get("tasks", uuid)).not.toHaveProperty("notes");

    await history.redo();
    expect(store.get("tasks", uuid)).toMatchObject({ title: "Plan the week", notes: "Monday" });
  });

  test("settled waits for the writes queued so far", async () => {
    const { store, history, actions } = setup();
    const uuid = await actions.createTask({ title: "Plan", position: 0, when: "inbox" });
    // Not awaited, as when a field saves on blur just before the window closes.
    void actions.updateTask(uuid, { notes: "Monday" });
    expect(store.get("tasks", uuid)).not.toHaveProperty("notes");
    await history.settled();
    expect(store.get("tasks", uuid)).toMatchObject({ notes: "Monday" });
  });

  test("undoing a delete restores the task and its blocks, linked under new ids", async () => {
    const { store, history, actions } = setup();
    const uuid = await actions.createTask({ title: "Plan", position: 0, when: "inbox" });
    await actions.scheduleTask(uuid, new Date(2026, 9, 28, 9), new Date(2026, 9, 28, 10));
    await actions.deleteTask(uuid);
    expect(store.list("tasks")).toEqual([]);
    expect(store.list("time_blocks")).toEqual([]);

    await history.undo();
    const [task] = store.list("tasks");
    const [block] = store.list("time_blocks");
    expect(task?.title).toBe("Plan");
    expect(block?.task_uuid).toBe(task?.uuid);

    // Earlier steps still find the restored task through its new id.
    await actions.updateTask(uuid, { title: "Renamed via old id" });
    expect(store.get("tasks", task?.uuid ?? "")?.title).toBe("Renamed via old id");
  });

  test("ids from before an undo still reach the restored record", async () => {
    const { store, history, actions } = setup();
    const uuid = await actions.createTask({ title: "Plan", position: 0, when: "inbox" });
    await history.undo();
    await history.redo();
    const [task] = store.list("tasks");
    expect(task?.uuid).not.toBe(uuid);

    await actions.scheduleTask(uuid, new Date(2026, 9, 28, 9), new Date(2026, 9, 28, 10));
    expect(store.list("time_blocks")[0]?.task_uuid).toBe(task?.uuid);
    await actions.deleteTask(uuid);
    expect(store.list("tasks")).toEqual([]);
    expect(store.list("time_blocks")).toEqual([]);
  });

  test("changes outside Cal's tables undo and redo in the same step", async () => {
    const { history } = setup();
    let start = "10:00";
    const move = (to: string) => async () => {
      start = to;
    };
    await history.transact("Move Event", (tx) => tx.external(move("11:00"), move("10:00")));
    expect(start).toBe("11:00");
    await history.undo();
    expect(start).toBe("10:00");
    await history.redo();
    expect(start).toBe("11:00");
  });

  test("a step that throws midway is rolled back and leaves no undo step", async () => {
    const { store, history, actions } = setup();
    const kept = await actions.createTask({ title: "Kept", position: 0, when: "inbox" });
    const gone = await actions.createTask({ title: "Gone", position: 1, when: "inbox" });
    await actions.scheduleTask(gone, new Date(2026, 9, 28, 9), new Date(2026, 9, 28, 10));
    let outside = "10:00";
    const steps = createStepActions(history.source);
    const failed = history.transact("Fail", async (tx) => {
      await steps.createTask(tx, { title: "New", position: 2, when: "inbox" });
      await steps.updateTask(tx, kept, { title: "Changed", notes: "Added" });
      await tx.external(
        async () => {
          outside = "11:00";
        },
        async () => {
          outside = "10:00";
        },
      );
      await steps.deleteTask(tx, gone);
      throw new Error("Boom");
    });
    await expect(failed).rejects.toThrow("Boom");
    await history.settled();
    expect(store.list("tasks").map((task) => task.title)).toEqual(["Kept", "Gone"]);
    expect(store.get("tasks", kept)).not.toHaveProperty("notes");
    expect(outside).toBe("10:00");
    // The restored to-do has a new id, which its block and the old id both reach.
    const restored = store.list("tasks").find((task) => task.title === "Gone");
    expect(store.list("time_blocks").map((block) => block.task_uuid)).toEqual([restored?.uuid]);
    expect(history.nextUndo).toBe("Schedule To-Do");
    // Earlier steps still undo, and the queue still runs.
    await history.undo();
    expect(store.list("time_blocks")).toEqual([]);
  });

  test("a failed step keeps the redo steps", async () => {
    const { history, actions } = setup();
    await actions.createTask({ title: "Plan", position: 0, when: "inbox" });
    await history.undo();
    const failed = history.transact("Fail", async (tx) => {
      await tx.insert("tasks", { title: "New", position: 0, when: "inbox" });
      throw new Error("Boom");
    });
    await expect(failed).rejects.toThrow("Boom");
    await history.settled();
    expect(history.nextRedo).toBe("New To-Do");
  });

  test("a rollback that can't finish undoes the rest and says so", async () => {
    const { store, history } = setup();
    const failed = history.transact("Fail", async (tx) => {
      await tx.insert("tasks", { title: "New", position: 0, when: "inbox" });
      await tx.external(
        async () => {},
        async () => {
          throw new Error("Offline");
        },
      );
      throw new Error("Boom");
    });
    await expect(failed).rejects.toMatchObject({
      message: "Couldn't roll back 1 of the step's changes",
      cause: new Error("Boom"),
    });
    await history.settled();
    expect(store.list("tasks")).toEqual([]);
  });

  test("record adds a step for writes made elsewhere, up to the limit", async () => {
    const store = memoryStore();
    const history = new History(storeSource(store), 2);
    const actions = createActions(history);
    await actions.createTask({ title: "First", position: 0, when: "inbox" });
    await history.undo();
    let emitted = 0;
    history.subscribe(() => emitted++);

    const uuid = store.insert("tasks", { title: "Outside", position: 0, when: "inbox" });
    store.update("tasks", uuid, { title: "Renamed" });
    history.record({ label: "Nothing", ops: [] });
    history.record({
      label: "Edit Outside",
      ops: [
        { kind: "remove", table: "tasks", uuid },
        { kind: "update", table: "tasks", uuid, patch: { title: "Outside" } },
      ],
    });
    await history.settled();
    expect(emitted).toBe(1);
    expect(history.nextUndo).toBe("Edit Outside");
    expect(history.nextRedo).toBeUndefined();
    await history.undo();
    expect(store.list("tasks")).toEqual([]);
    await history.redo();
    expect(store.list("tasks").map((task) => task.title)).toEqual(["Renamed"]);

    for (const label of ["One", "Two"]) {
      const made = store.insert("tasks", { title: label, position: 0, when: "inbox" });
      history.record({ label, ops: [{ kind: "remove", table: "tasks", uuid: made }] });
    }
    expect([await history.undo(), await history.undo(), await history.undo()]).toEqual([
      "Two",
      "One",
      undefined,
    ]);
  });

  // A source whose removes start failing on demand: by throwing, or by finding nothing.
  function flaky() {
    const store = memoryStore();
    const real = storeSource(store);
    const fail: { remove?: "throw" | "false" } = {};
    const source: DataSource = {
      ...real,
      remove: async (table, uuid) => {
        const mode = fail.remove;
        if (mode === "throw") throw new Error("Disk full");
        return mode === "false" ? false : real.remove(table, uuid);
      },
    };
    const history = new History(source);
    return { store, history, fail };
  }
  const titles = (store: LocalStore) =>
    store
      .list("tasks")
      .map(({ title, notes }) => [title, notes])
      .sort();

  for (const mode of ["throw", "false"] as const) {
    test(`an undo that fails midway (${mode}) changes nothing and can be tried again`, async () => {
      const { store, history, fail } = flaky();
      const kept = store.insert("tasks", { title: "Kept", position: 0, when: "inbox" });
      const gone = store.insert("tasks", { title: "Gone", position: 1, when: "inbox" });
      await history.transact("Three Edits", async (tx) => {
        await tx.insert("tasks", { title: "New", position: 2, when: "inbox" });
        await tx.update("tasks", kept, { notes: "Added" });
        await tx.remove("tasks", gone);
      });
      const after = titles(store);

      // Undo restores "Gone" and the notes, then can't remove "New". Taking "Gone" out
      // again needs a remove too, so let only the first one fail.
      let failures = 1;
      Object.defineProperty(fail, "remove", {
        configurable: true,
        get: () => (failures-- > 0 ? mode : undefined),
      });
      await expect(history.undo()).rejects.toThrow(mode === "throw" ? "Disk full" : "no longer");
      expect(titles(store)).toEqual(after);
      expect([history.nextUndo, history.nextRedo]).toEqual(["Three Edits", undefined]);

      expect(await history.undo()).toBe("Three Edits");
      expect(titles(store)).toEqual([
        ["Gone", undefined],
        ["Kept", undefined],
      ]);

      // Redo adds "New" and the notes, then fails to remove "Gone".
      const undone = titles(store);
      failures = 1;
      await expect(history.redo()).rejects.toThrow();
      expect(titles(store)).toEqual(undone);
      expect([history.nextUndo, history.nextRedo]).toEqual([undefined, "Three Edits"]);
      await history.redo();
      expect(titles(store)).toEqual(after);
    });
  }

  test("a rollback write that finds nothing is reported, not ignored", async () => {
    const { history, fail } = flaky();
    const error = await history
      .transact("Fail", async (tx) => {
        await tx.insert("tasks", { title: "New", position: 0, when: "inbox" });
        fail.remove = "false";
        throw new Error("Boom");
      })
      .catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(RollbackError);
    expect(error).toMatchObject({
      cause: new Error("Boom"),
      failures: [expect.objectContaining({ message: expect.stringContaining("no longer") })],
    });
  });

  test("when undo and its rollback both fail, the step stays and both errors are kept", async () => {
    const { store, history, fail } = flaky();
    const gone = store.insert("tasks", { title: "Gone", position: 0, when: "inbox" });
    await history.transact("Swap", async (tx) => {
      await tx.insert("tasks", { title: "New", position: 1, when: "inbox" });
      await tx.remove("tasks", gone);
    });
    fail.remove = "throw";
    const error = await history.undo().catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(RollbackError);
    expect(error).toMatchObject({
      failures: [new Error("Disk full")],
      cause: new Error("Disk full"),
    });
    expect(history.nextUndo).toBe("Swap");
  });

  test("a step whose record is gone is stale, and can be skipped to reach older ones", async () => {
    const { store, history, actions } = setup();
    const kept = await actions.createTask({ title: "Kept", position: 0, when: "inbox" });
    await actions.updateTask(kept, { title: "Renamed" });
    const gone = await actions.createTask({ title: "Gone", position: 1, when: "inbox" });
    await history.transact("Edit Both", async (tx) => {
      await tx.update("tasks", gone, { notes: "New" });
      await tx.update("tasks", kept, { notes: "New" });
    });
    // As a sync would, behind the history's back.
    store.remove("tasks", gone);

    let changes = 0;
    history.subscribe(() => changes++);
    for (let attempt = 0; attempt < 2; attempt++) {
      const error = await history.undo().catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(HistoryStaleError);
      expect(error).toMatchObject({
        label: "Edit Both",
        reason: expect.stringContaining("no longer exists"),
      });
      // The half it had undone is back.
      expect(store.get("tasks", kept)?.notes).toBe("New");
      expect(history.nextUndo).toBe("Edit Both");
    }
    expect(changes).toBe(0);

    expect(await history.discardNextUndo()).toBe("Edit Both");
    expect(changes).toBe(1);
    expect(history.nextRedo).toBeUndefined();
    await expect(history.undo()).rejects.toBeInstanceOf(HistoryStaleError);
    expect(await history.discardNextUndo()).toBe("New To-Do");
    await history.undo();
    expect(store.get("tasks", kept)?.title).toBe("Kept");
  });

  test("a stale redo can be skipped too, and discarding nothing does nothing", async () => {
    const { store, history, actions } = setup();
    const kept = await actions.createTask({ title: "Kept", position: 0, when: "inbox" });
    const gone = await actions.createTask({ title: "Gone", position: 1, when: "inbox" });
    await history.transact("Edit Gone", (tx) => tx.update("tasks", gone, { notes: "New" }));
    await history.transact("Edit Kept", (tx) => tx.update("tasks", kept, { notes: "New" }));
    await history.undo();
    await history.undo();
    store.remove("tasks", gone);
    await expect(history.redo()).rejects.toMatchObject({
      name: "HistoryStaleError",
      label: "Edit Gone",
    });
    expect(history.nextRedo).toBe("Edit Gone");
    expect(await history.discardNextRedo()).toBe("Edit Gone");
    expect(await history.redo()).toBe("Edit Kept");
    expect(store.get("tasks", kept)?.notes).toBe("New");
    expect(await history.discardNextRedo()).toBeUndefined();
    await history.clear();
    expect(await history.discardNextUndo()).toBeUndefined();
  });

  test("an error that may pass is rethrown as it was, and the step kept", async () => {
    const { store, history, fail } = flaky();
    await history.transact("Add", (tx) =>
      tx.insert("tasks", { title: "New", position: 0, when: "inbox" }),
    );
    fail.remove = "throw";
    const error = await history.undo().catch((thrown: unknown) => thrown);
    expect(error).toEqual(new Error("Disk full"));
    expect(error).not.toBeInstanceOf(HistoryStaleError);
    fail.remove = undefined;
    expect(await history.undo()).toBe("Add");
    expect(store.list("tasks")).toEqual([]);
  });

  test("a to-do whose project was already gone can still be deleted and restored", async () => {
    const { store, history, actions } = setup();
    const uuid = await actions.createTask({
      title: "Left behind",
      position: 0,
      when: "anytime",
      project_uuid: "deleted-elsewhere",
    });
    await actions.deleteTask(uuid);
    await history.undo();
    expect(store.list("tasks").map((task) => task.title)).toEqual(["Left behind"]);
  });

  test("a to-do isn't restored into a project deleted since", async () => {
    const { store, history, actions } = setup();
    const project = await actions.createProject({ title: "Launch" });
    const uuid = await actions.createTask({
      title: "Spec",
      position: 0,
      when: "anytime",
      project_uuid: project,
    });
    await actions.deleteTask(uuid);
    store.remove("projects", project);
    await expect(history.undo()).rejects.toBeInstanceOf(HistoryStaleError);
    expect(store.list("tasks")).toEqual([]);
  });

  test("clear forgets every step", async () => {
    const { store, history, actions } = setup();
    await actions.createTask({ title: "Plan", position: 0, when: "inbox" });
    await history.clear();
    expect(history.nextUndo).toBeUndefined();
    await history.undo();
    expect(store.list("tasks")).toHaveLength(1);
  });

  test("undoing a create removes it; redo brings it back", async () => {
    const { store, history, actions } = setup();
    await actions.createTask({ title: "Plan", position: 0, when: "inbox" });
    await history.undo();
    expect(store.list("tasks")).toEqual([]);
    await history.redo();
    expect(store.list("tasks").map((task) => task.title)).toEqual(["Plan"]);
  });

  test("scheduling twice at once picks two slots, around blocks from yesterday", async () => {
    const { store, actions } = setup();
    const task = await actions.createTask({
      title: "Plan",
      position: 0,
      when: "inbox",
      estimate_min: 60,
    });
    // A block from 23:00 yesterday to 11:00 today; the clock reads 10:40.
    const overnight = [new Date(2026, 9, 27, 23), new Date(2026, 9, 28, 11)] as const;
    await actions.scheduleTask(task, ...overnight);
    await Promise.all([actions.scheduleNext(task, []), actions.scheduleNext(task, [])]);
    const placed = store
      .list("time_blocks")
      .map((block) => [new Date(block.start_at).getTime(), new Date(block.end_at).getTime()])
      .filter(([start]) => start !== overnight[0].getTime())
      .sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
    // The overnight block already covers the estimate, so each gets the 30 min default,
    // one after the other rather than both at 11:00.
    expect(placed).toEqual([
      [new Date(2026, 9, 28, 11).getTime(), new Date(2026, 9, 28, 11, 30).getTime()],
      [new Date(2026, 9, 28, 11, 30).getTime(), new Date(2026, 9, 28, 12).getTime()],
    ]);
  });

  test("a parsed to-do keeps its tags and reminder", async () => {
    const { store, actions } = setup();
    const uuid = await actions.createFromEntry({
      kind: "task",
      title: "File taxes",
      tokens: [],
      tags: ["admin", "money"],
      reminder_at: "2026-10-29T09:00:00-07:00",
    });
    expect(store.get("tasks", uuid)).toMatchObject({
      tags: "admin,money",
      reminder_at: "2026-10-29T09:00:00-07:00",
    });
  });

  test("a parse applied to an open to-do writes what it names, in one step", async () => {
    const { store, history, actions } = setup();
    const uuid = await actions.createTask({
      title: "",
      position: -1,
      when: "date",
      when_date: "2026-10-28",
      area_uuid: "home",
      tags: "errand",
    });
    await actions.applyEntry(
      uuid,
      {
        kind: "task",
        title: "Call the movers",
        tokens: [],
        when: "date",
        when_date: "2026-10-29",
        start_at: "2026-10-29T15:00:00-07:00",
        deadline: "2026-10-30",
        estimate_min: 45,
        priority: 2,
        project_uuid: "launch",
        tags: ["phone"],
        reminder_at: "2026-10-29T14:45:00-07:00",
        rrule: "FREQ=WEEKLY;BYDAY=TH",
        repeat: "after_completion",
      },
      { notes: "Ask about Saturday" },
    );
    expect(store.get("tasks", uuid)).toMatchObject({
      title: "Call the movers",
      notes: "Ask about Saturday",
      when: "date",
      when_date: "2026-10-29",
      deadline: "2026-10-30",
      estimate_min: 45,
      priority: 2,
      project_uuid: "launch",
      // The text's tags replace the ones set by hand.
      tags: "phone",
      reminder_at: "2026-10-29T14:45:00-07:00",
      recurrence_rule: "FREQ=WEEKLY;BYDAY=TH",
      recurrence_mode: "after_completion",
    });
    // A typed project takes the to-do out of the area it was made in.
    expect(store.get("tasks", uuid)).not.toHaveProperty("area_uuid");
    const [block] = store.list("time_blocks");
    expect(block?.task_uuid).toBe(uuid);
    expect(
      new Date(block?.end_at ?? "").getTime() - new Date(block?.start_at ?? "").getTime(),
    ).toBe(45 * 60_000);
    expect(history.nextUndo).toBe("Edit To-Do");
    await history.undo();
    expect(store.get("tasks", uuid)).toMatchObject({ title: "", when_date: "2026-10-28" });
    expect(store.list("time_blocks")).toEqual([]);
  });

  test("a parse leaves fields it doesn't name as the list and chips set them", async () => {
    const { store, actions } = setup();
    const uuid = await actions.createTask({
      title: "",
      position: -1,
      when: "date",
      when_date: "2026-10-28",
      estimate_min: 20,
      deadline: "2026-11-02",
    });
    await actions.applyEntry(uuid, {
      kind: "task",
      title: "Water plants",
      tokens: [],
      start_at: "2026-10-28T16:00:00-07:00",
    });
    expect(store.get("tasks", uuid)).toMatchObject({
      title: "Water plants",
      when: "date",
      when_date: "2026-10-28",
      estimate_min: 20,
      deadline: "2026-11-02",
    });
    // The block lasts the estimate set by hand.
    const [block] = store.list("time_blocks");
    expect(
      new Date(block?.end_at ?? "").getTime() - new Date(block?.start_at ?? "").getTime(),
    ).toBe(20 * 60_000);
  });

  test("an undated When in the text clears the list's day", async () => {
    const { store, actions } = setup();
    const uuid = await actions.createTask({
      title: "",
      position: -1,
      when: "date",
      when_date: "2026-10-28",
    });
    await actions.applyEntry(uuid, {
      kind: "task",
      title: "Learn Italian",
      tokens: [],
      when: "someday",
    });
    expect(store.get("tasks", uuid)).toMatchObject({ title: "Learn Italian", when: "someday" });
    expect(store.get("tasks", uuid)).not.toHaveProperty("when_date");
  });

  test("logging a habit replaces the day's entry and 0 unchecks it", async () => {
    const { store, actions } = setup();
    await actions.logHabit("h", "2026-10-28", 1);
    await actions.logHabit("h", "2026-10-28", 3);
    expect(store.list("habit_entries").map((entry) => entry.value)).toEqual([3]);
    await actions.logHabit("h", "2026-10-28", 0);
    expect(store.list("habit_entries")).toEqual([]);
  });
});

describe("proposals", () => {
  const snapshot = (store: LocalStore): CalSnapshot => ({
    areas: store.list("areas"),
    projects: store.list("projects"),
    tasks: store.list("tasks"),
    time_blocks: store.list("time_blocks"),
    habits: store.list("habits"),
    habit_entries: store.list("habit_entries"),
    habit_pauses: store.list("habit_pauses"),
  });
  const context = {
    now: new Date("2026-10-28T15:00:00Z"),
    timeZone: "America/Los_Angeles",
    coverage: { level: "full" },
  } as const;
  const compile = (store: LocalStore, intents: Intent[], level: "full" | "cal_only" = "full") =>
    compileIntents(snapshot(store), intents, {
      ...context,
      origin: "app",
      coverage: { level },
      label: "Plan My Day",
    });

  async function proposed() {
    const { store, history, actions } = setup();
    const old = await actions.createTask({ title: "Old", position: 0, when: "inbox" });
    await actions.scheduleTask(old, new Date(2026, 9, 28, 9), new Date(2026, 9, 28, 10));
    const edited = await actions.createTask({ title: "Draft", position: 1, when: "inbox" });
    const proposal = compile(store, [
      { kind: "create_project", tempId: "p", title: "Launch" },
      { kind: "create_task", tempId: "t", title: "Spec", estimateMin: 60, projectUuid: "p" },
      { kind: "update_task", taskUuid: edited, title: "Final", projectUuid: "p" },
      { kind: "delete_task", taskUuid: old },
      { kind: "schedule_plan", taskUuids: ["t"] },
    ]);
    const contents = () => ({
      projects: store.list("projects").map((each) => each.title),
      tasks: store.list("tasks").map((each) => each.title),
      blocks: store
        .list("time_blocks")
        .map((block) => block.task_uuid && store.get("tasks", block.task_uuid)?.title),
    });
    return { store, history, actions, edited, proposal, contents };
  }

  test("a proposal applies as one step that undoes and redoes whole", async () => {
    const { store, history, actions, edited, proposal, contents } = await proposed();
    const before = contents();
    await actions.applyProposal(proposal);
    const after = { projects: ["Launch"], tasks: ["Final", "Spec"], blocks: ["Spec"] };
    expect({ ...contents(), tasks: contents().tasks.sort() }).toEqual(after);
    expect(history.nextUndo).toBe("Plan My Day");

    await history.undo();
    expect({ ...contents(), tasks: contents().tasks.sort() }).toEqual({
      ...before,
      tasks: before.tasks.sort(),
    });
    expect(store.get("tasks", edited)).not.toHaveProperty("project_uuid");

    await history.redo();
    expect({ ...contents(), tasks: contents().tasks.sort() }).toEqual(after);
    const project = store.list("projects")[0]?.uuid;
    expect(store.list("tasks").map((task) => task.project_uuid)).toEqual([project, project]);
  });

  test("applied by the store in one transaction, it undoes and redoes the same", async () => {
    const { store, edited, proposal, contents } = await proposed();
    // Without the older steps, so undo reaches only this one.
    const source: DataSource = {
      ...storeSource(store),
      applyProposal: async (...args) => structuredClone(applyToStore(store, ...args)),
    };
    const history = new History(source);
    const actions = createActions(history);
    const sorted = () => ({ ...contents(), tasks: contents().tasks.sort() });
    const before = sorted();
    let changes = 0;
    store.subscribe(() => changes++);
    await actions.applyProposal(proposal);
    const after = { projects: ["Launch"], tasks: ["Final", "Spec"], blocks: ["Spec"] };
    expect(sorted()).toEqual(after);
    expect([changes, history.nextUndo]).toEqual([1, "Plan My Day"]);
    await expect(actions.applyProposal(proposal)).rejects.toBeInstanceOf(ProposalReusedError);

    await history.undo();
    expect(sorted()).toEqual(before);
    expect(store.get("tasks", edited)).not.toHaveProperty("project_uuid");
    await history.redo();
    expect(sorted()).toEqual(after);
  });

  test("applied by the store, a failure partway leaves nothing behind", async () => {
    const { store, proposal, contents } = await proposed();
    const before = [contents(), store.pendingCount()];
    const gone = { table: "tasks", uuid: "gone", summary: "", before: {}, after: {} } as const;
    const broken = {
      ...proposal,
      changes: [...proposal.changes, { ...gone, kind: "update" as const }],
    };
    expect(() => applyToStore(store, broken)).toThrow(ProposalStaleError);
    expect([contents(), store.pendingCount()]).toEqual(before);
    // Not used up either.
    applyToStore(store, proposal);
    expect(contents().projects).toEqual(["Launch"]);
  });

  test("a record edited since makes the whole proposal stale, with nothing written", async () => {
    const { history, actions, edited, proposal, contents } = await proposed();
    await actions.updateTask(edited, { notes: "Changed meanwhile" });
    const before = contents();
    const error = await actions.applyProposal(proposal).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(ProposalStaleError);
    expect(error).toMatchObject({ records: [{ table: "tasks", uuid: edited }] });
    expect(contents()).toEqual(before);
    expect(history.nextUndo).toBe("Edit To-Do");
  });

  test("a failure partway through applying rolls back what was written", async () => {
    const { history, actions, proposal, contents } = await proposed();
    const before = contents();
    const failed = actions.applyProposal({
      ...proposal,
      changes: [
        ...proposal.changes,
        { kind: "update", table: "tasks", uuid: "gone", summary: "", before: {}, after: {} },
      ],
    });
    await expect(failed).rejects.toBeInstanceOf(ProposalStaleError);
    await history.settled();
    expect({ ...contents(), tasks: contents().tasks.sort() }).toEqual({
      ...before,
      tasks: before.tasks.sort(),
    });
    expect(history.nextUndo).toBe("New To-Do");
  });

  // One to-do with an hour to place, and the plan that places it at 9:30 or later.
  async function planned() {
    const { store, history, actions } = setup();
    const uuid = await actions.createTask({
      title: "Spec",
      position: 0,
      when: "anytime",
      estimate_min: 60,
    });
    const proposal = compile(store, [{ kind: "schedule_plan", taskUuids: [uuid] }]);
    const refused = async () => {
      const before = store.pendingCount();
      const error = await actions.applyProposal(proposal).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(ProposalStaleError);
      expect(store.pendingCount()).toBe(before);
      return error;
    };
    return { store, history, actions, uuid, proposal, refused };
  }
  const oct28 = (time: string) => new Date(`2026-10-28T${time}:00-07:00`);

  test("a plan is stale once its to-do is deleted", async () => {
    const { actions, uuid, refused, store } = await planned();
    await actions.deleteTask(uuid);
    expect(await refused()).toMatchObject({ records: [{ table: "tasks", uuid }] });
    expect(store.list("time_blocks")).toEqual([]);
  });

  test("a plan is stale once another block lands in the days planned, or leaves them", async () => {
    const { actions, history, refused } = await planned();
    const other = await actions.createTask({ title: "Other", position: 1, when: "anytime" });
    const block = await actions.scheduleTask(other, oct28("09:30"), oct28("10:30"));
    expect(await refused()).toMatchObject({ records: [{ table: "time_blocks", uuid: block }] });
    await history.undo();

    const fresh = await planned();
    const own = await fresh.actions.scheduleTask(fresh.uuid, oct28("13:00"), oct28("13:30"));
    const again = compile(fresh.store, [{ kind: "schedule_plan", taskUuids: [fresh.uuid] }]);
    await fresh.actions.deleteBlock(own);
    await expect(fresh.actions.applyProposal(again)).rejects.toBeInstanceOf(ProposalStaleError);
  });

  test("a block before the days planned doesn't matter", async () => {
    const { actions, store, proposal } = await planned();
    const other = await actions.createTask({ title: "Other", position: 1, when: "anytime" });
    await actions.scheduleTask(other, oct28("06:00"), oct28("07:00"));
    await actions.applyProposal(proposal);
    expect(store.list("time_blocks")).toHaveLength(2);
  });

  test("a delete is stale once the to-do gets another block", async () => {
    const { store, actions, uuid } = await planned();
    const proposal = compile(store, [{ kind: "delete_task", taskUuid: uuid }]);
    const block = await actions.scheduleTask(uuid, oct28("06:00"), oct28("07:00"));
    await expect(actions.applyProposal(proposal)).rejects.toMatchObject({
      name: "ProposalStaleError",
      records: [{ table: "time_blocks", uuid: block }],
    });
  });

  test("a proposal works once; after undo, compiling it again makes a new one", async () => {
    const { store, history, actions } = setup();
    const proposal = compile(store, [
      { kind: "create_task", tempId: "t", title: "Spec", estimateMin: 60 },
      { kind: "schedule_plan", taskUuids: ["t"] },
    ]);
    const twice = [actions.applyProposal(proposal), actions.applyProposal(proposal)] as const;
    await twice[0];
    await expect(twice[1]).rejects.toBeInstanceOf(ProposalReusedError);
    await history.undo();
    const pending = store.pendingCount();
    await expect(actions.applyProposal(proposal)).rejects.toThrow("already applied");
    // Under another id, its records' uuids still give it away.
    await expect(actions.applyProposal({ ...proposal, id: "copy" })).rejects.toThrow(
      "already deleted once",
    );
    expect(store.pendingCount()).toBe(pending);

    await actions.applyProposal(recompileProposal(snapshot(store), proposal, context));
    const [task] = store.list("tasks");
    expect(store.list("time_blocks").map((block) => block.task_uuid)).toEqual([task?.uuid]);
    // The outbox never writes to a uuid after deleting it.
    const deleted = new Set<string>();
    for (const { op, uuid } of store.pending(100)) {
      expect(deleted.has(uuid)).toBe(false);
      if (op === "DELETE") deleted.add(uuid);
    }
  });

  test("a record changed under the same updated_at makes a proposal stale", async () => {
    const db = new Database(":memory:");
    const store = memoryStore(db);
    const actions = createActions(new History(storeSource(store)));
    const row = { title: "Draft", position: 0, when: "anytime", created_at: 1, updated_at: 30 };
    store.applyServer([
      { table: "tasks", uuid: "t", seq: 1, row: { uuid: "t", ...row } },
      { table: "tasks", uuid: "owner", seq: 2, row: { uuid: "owner", ...row } },
      {
        table: "time_blocks",
        uuid: "b",
        seq: 3,
        row: {
          uuid: "b",
          created_at: 1,
          updated_at: 30,
          task_uuid: "owner",
          start_at: oct28("13:00").toISOString(),
          end_at: oct28("14:00").toISOString(),
          time_zone: "America/Los_Angeles",
          source: "manual",
        },
      },
    ]);
    const rename = compile(store, [{ kind: "update_task", taskUuid: "t", title: "Final" }]);
    const plan = compile(store, [{ kind: "schedule_plan", taskUuids: ["t"], horizonDays: 1 }]);
    expect(plan.changes).toHaveLength(1);

    // A member of a set the plan was based on.
    db.run("UPDATE time_blocks SET done_at = 5 WHERE uuid = 'b'");
    await expect(actions.applyProposal(plan)).rejects.toMatchObject({
      name: "ProposalStaleError",
      records: [{ table: "time_blocks", uuid: "b" }],
    });

    db.run("UPDATE tasks SET title = 'Theirs' WHERE uuid = 't'");
    expect(store.get("tasks", "t")).toMatchObject({ title: "Theirs", updated_at: 30 });
    await expect(actions.applyProposal(rename)).rejects.toBeInstanceOf(ProposalStaleError);
    expect(store.get("tasks", "t")?.title).toBe("Theirs");
    expect(store.pendingCount()).toBe(0);
  });

  test("resuming is stale once a habit or a pause is added", async () => {
    const start = "2026-10-25";
    const end = "2026-11-01";
    for (const added of ["habit", "pause", "unarchived"] as const) {
      const { store, actions } = setup();
      const habit = await actions.createHabit({ title: "Stretch", ...daily });
      const old = await actions.createHabit({ title: "Old", ...daily, archived_at: 1 });
      await actions.pauseHabits({ start, end });
      const resume = compile(store, [
        { kind: "resume_habits", today: "2026-10-28", habitUuid: habit },
      ]);
      expect(resume.changes.length).toBeGreaterThan(0);
      if (added === "habit") await actions.createHabit({ title: "Read", ...daily });
      else if (added === "pause") await actions.pauseHabits({ start, end });
      else await actions.updateHabit(old, { archived_at: null });
      const before = store.pendingCount();
      await expect(actions.applyProposal(resume)).rejects.toBeInstanceOf(ProposalStaleError);
      expect(store.pendingCount()).toBe(before);
    }
  });

  test("a restored block needs its to-do: redo is stale once that is deleted", async () => {
    const { store, history, actions, uuid, proposal } = await planned();
    await actions.applyProposal(proposal);
    expect(store.list("time_blocks")).toHaveLength(1);
    await history.undo();
    store.remove("tasks", uuid);
    await expect(history.redo()).rejects.toBeInstanceOf(HistoryStaleError);
    expect(store.list("time_blocks")).toEqual([]);
    expect(history.nextRedo).toBe("Plan My Day");
  });

  test("a record deleted and restored is recompiled under its new uuid", async () => {
    const { store, history, actions, uuid } = await planned();
    const rename = compile(store, [{ kind: "update_task", taskUuid: uuid, title: "Final" }]);
    await actions.deleteTask(uuid);
    await history.undo();
    expect(() => recompileProposal(snapshot(store), rename, context)).toThrow("There is no to-do");
    const intents = rename.intents.map((intent) =>
      intent.kind === "update_task"
        ? { ...intent, taskUuid: history.resolve(intent.taskUuid) }
        : intent,
    );
    await actions.applyProposal(
      recompileProposal(snapshot(store), { ...rename, intents }, context),
    );
    expect(store.list("tasks").map((task) => task.title)).toEqual(["Final"]);
  });

  test("a stale or failed proposal isn't used up", async () => {
    const { store, history, actions, uuid } = await planned();
    const rename = compile(store, [{ kind: "update_task", taskUuid: uuid, title: "Renamed" }]);
    const failed = history.transact("Fail", async (tx) => {
      await createStepActions(history.source).applyProposal(tx, rename);
      throw new Error("Boom");
    });
    await expect(failed).rejects.toThrow("Boom");
    // Rolling back edited the to-do, so it's stale now rather than used.
    await expect(actions.applyProposal(rename)).rejects.toBeInstanceOf(ProposalStaleError);
  });

  test("an insert over an existing record is refused", async () => {
    const { store, actions, uuid } = await planned();
    const proposal = compile(store, [{ kind: "create_task", title: "New" }]);
    const clash = {
      ...proposal,
      preconditions: [],
      changes: proposal.changes.map((change) => ({ ...change, uuid })),
    };
    await expect(actions.applyProposal(clash)).rejects.toThrow("already exists");
    expect(store.get("tasks", uuid)?.title).toBe("Spec");
  });

  test("a ledger carries used proposals and deleted uuids across restarts", async () => {
    const store = memoryStore();
    const applied = new Set<string>();
    const deleted = new Set<string>();
    const ledger: ProposalLedger = {
      isApplied: async (id) => applied.has(id),
      markApplied: async (ids) => {
        for (const id of ids) applied.add(id);
      },
      isDeleted: async (_table, uuid) => deleted.has(uuid),
    };
    const restart = () => createActions(new History(storeSource(store), 200, ledger));
    const proposal = compile(store, [{ kind: "create_task", title: "New" }]);
    await restart().applyProposal(proposal);
    await expect(restart().applyProposal(proposal)).rejects.toThrow("already applied");

    const next = compile(store, [{ kind: "create_task", title: "Next" }]);
    deleted.add(next.changes[0]?.uuid ?? "");
    await expect(restart().applyProposal(next)).rejects.toThrow("already deleted once");

    // If the ledger can't be written, nothing else is either.
    ledger.markApplied = async () => {
      throw new Error("Disk full");
    };
    const last = compile(store, [{ kind: "create_task", title: "Last" }]);
    await expect(restart().applyProposal(last)).rejects.toThrow("Disk full");
    expect(store.list("tasks").map((task) => task.title)).toEqual(["New"]);
  });

  test("a used proposal stays used after a restart over the same store", async () => {
    const store = memoryStore();
    const history = new History(storeSource(store));
    const proposal = compile(store, [{ kind: "create_task", title: "New" }]);
    await createActions(history).applyProposal(proposal);
    await history.undo();

    const restarted = createActions(new History(storeSource(store)));
    await expect(restarted.applyProposal(proposal)).rejects.toBeInstanceOf(ProposalReusedError);
    // The deleted uuid gives it away even under another id.
    await expect(restarted.applyProposal({ ...proposal, id: "copy" })).rejects.toThrow(
      "already deleted once",
    );
    // What was never sent isn't, now that it is deleted.
    expect(store.pending(10).map(({ op }) => op)).toEqual(["DELETE"]);
  });

  test("two histories sharing one store cannot concurrently apply the same proposal", async () => {
    const store = memoryStore();
    const firstHistory = new History(storeSource(store));
    const secondHistory = new History(storeSource(store));
    const first = createActions(firstHistory);
    const second = createActions(secondHistory);
    const proposal = compile(store, [{ kind: "create_task", title: "Once" }]);

    const results = await Promise.allSettled([
      first.applyProposal(proposal),
      second.applyProposal(proposal),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.status === "rejected" ? rejected.reason : undefined).toBeInstanceOf(
      ProposalReusedError,
    );
    expect(store.pending(10).map(({ op }) => op)).toEqual(["PUT"]);
    expect([firstHistory.nextUndo, secondHistory.nextUndo].filter(Boolean)).toHaveLength(1);
  });

  test("proposals applied together are marked together, or not at all", async () => {
    const db = new Database(":memory:");
    const store = memoryStore(db);
    const history = new History(storeSource(store));
    const steps = createStepActions(history.source);
    const both = ["One", "Two"].map((title) => compile(store, [{ kind: "create_task", title }]));
    const apply = () =>
      history.transact("Both", async (tx) => {
        for (const proposal of both) await steps.applyProposal(tx, proposal);
      });
    // The second write of the batch fails.
    db.run(
      "CREATE TRIGGER full BEFORE INSERT ON _applied_proposals WHEN (SELECT count(*) FROM _applied_proposals) = 1 BEGIN SELECT RAISE(ABORT, 'Disk full'); END",
    );
    await expect(apply()).rejects.toThrow("Disk full");
    expect(store.list("tasks")).toEqual([]);
    expect(both.map(({ id }) => store.isProposalApplied(id))).toEqual([false, false]);
    expect(history.nextUndo).toBeUndefined();

    db.run("DROP TRIGGER full");
    for (const [at, title] of ["Three", "Four"].entries())
      both[at] = compile(store, [{ kind: "create_task", title }]);
    await apply();
    expect(both.map(({ id }) => store.isProposalApplied(id))).toEqual([true, true]);
  });

  test("times chosen without every calendar apply only when that's accepted", async () => {
    const { store, actions, uuid } = await planned();
    const intents: Intent[] = [{ kind: "schedule_plan", taskUuids: [uuid] }];
    const proposal = compile(store, intents, "cal_only");
    await expect(actions.applyProposal(proposal)).rejects.toBeInstanceOf(
      ProposalRequiresLocalFinalizationError,
    );
    expect(store.list("time_blocks")).toEqual([]);
    await actions.applyProposal(proposal, { allowPartialCoverage: true });
    expect(store.list("time_blocks")).toHaveLength(1);
  });
});

describe("lists and habits", () => {
  test("new projects, areas and habits land at the end of their lists", async () => {
    const { store, history, actions } = setup();
    const work = await actions.createArea({ title: "Work" });
    const home = await actions.createArea({ title: "Home" });
    const launch = await actions.createProject({ title: "Launch", area_uuid: work });
    const loose = await actions.createProject({ title: "" });
    expect(store.get("areas", home)?.position).toBe(1);
    expect(store.get("projects", launch)).toMatchObject({ area_uuid: work, position: 0 });
    expect(store.get("projects", loose)).toMatchObject({ title: "", position: 1 });
    expect(store.get("projects", loose)).not.toHaveProperty("area_uuid");

    await actions.updateProject(loose, { title: "Garden" }, "Rename Project");
    expect(history.nextUndo).toBe("Rename Project");
    await history.undo();
    expect(store.get("projects", loose)?.title).toBe("");

    const habit = await actions.createHabit({
      title: "Stretch",
      kind: "check",
      schedule: "interval",
      interval_days: 2,
      display: "strip",
    });
    expect(store.get("habits", habit)?.position).toBe(0);
  });

  test("deleting a project keeps its to-dos, in its area; undo puts them back", async () => {
    const { store, history, actions } = setup();
    const work = await actions.createArea({ title: "Work" });
    const project = await actions.createProject({ title: "Launch", area_uuid: work });
    const task = await actions.createTask({
      title: "Spec",
      position: 0,
      when: "anytime",
      project_uuid: project,
    });
    await actions.deleteProject(project);
    expect(store.list("projects")).toEqual([]);
    expect(store.get("tasks", task)).toMatchObject({ area_uuid: work });
    expect(store.get("tasks", task)).not.toHaveProperty("project_uuid");

    await history.undo();
    const [restored] = store.list("projects");
    expect(store.get("tasks", task)?.project_uuid).toBe(restored?.uuid);
    expect(store.get("tasks", task)).not.toHaveProperty("area_uuid");
  });

  test("deleting an area keeps its projects and to-dos", async () => {
    const { store, actions } = setup();
    const area = await actions.createArea({ title: "Home" });
    const project = await actions.createProject({ title: "Move", area_uuid: area });
    const task = await actions.createTask({
      title: "Rent",
      position: 0,
      when: "anytime",
      area_uuid: area,
    });
    await actions.deleteArea(area);
    expect(store.list("areas")).toEqual([]);
    expect(store.get("projects", project)).not.toHaveProperty("area_uuid");
    expect(store.get("tasks", task)).not.toHaveProperty("area_uuid");
  });
});

describe("commands", () => {
  test("bindings match the right modifiers", () => {
    expect(matches("mod+k", key("k", { metaKey: true }), true)).toBe(true);
    expect(matches("mod+k", key("k", { ctrlKey: true }), false)).toBe(true);
    expect(matches("mod+k", key("k"), true)).toBe(false);
    expect(matches("t", key("T", { shiftKey: true }), true)).toBe(false);
    expect(matches("?", key("?", { shiftKey: true }), true)).toBe(true);
    expect(matches("mod+,", key(",", { metaKey: true, shiftKey: true }), true)).toBe(false);
    expect(matches("mod+shift+,", key(",", { metaKey: true, shiftKey: true }), true)).toBe(true);
    expect(matches("shift+right", key("ArrowRight", { shiftKey: true }), true)).toBe(true);
  });

  test("keycap labels", () => {
    expect(keyLabels("mod+shift+k", true)).toEqual(["⇧", "⌘", "K"]);
    expect(keyLabels("left", true)).toEqual(["←"]);
  });

  test("later registrations win and unregistering restores the earlier one", () => {
    const registry = new CommandRegistry();
    const ran: string[] = [];
    registry.register([
      { id: "today", title: "Today", keys: ["t"], run: () => ran.push("global") },
    ]);
    const off = registry.register([
      { id: "today", title: "Today", keys: ["t"], run: () => ran.push("view") },
    ]);
    registry.handle(key("t"), true);
    off();
    registry.handle(key("t"), true);
    expect(ran).toEqual(["view", "global"]);
  });

  test("disabled commands are inert and hidden unless asked for", () => {
    const registry = new CommandRegistry();
    let enabled = false;
    const ran: string[] = [];
    registry.register([
      {
        id: "delete",
        title: "Delete",
        keys: ["backspace"],
        enabled: () => enabled,
        run: () => ran.push("delete"),
      },
    ]);
    expect(registry.handle(key("Backspace"), true)).toBe(false);
    expect(registry.list()).toHaveLength(0);
    expect(registry.list(true).map((command) => command.id)).toEqual(["delete"]);
    enabled = true;
    expect(registry.handle(key("Backspace"), true)).toBe(true);
    expect(ran).toEqual(["delete"]);
  });

  test("palette search matches word starts and ranks title prefixes first", () => {
    const run = () => {};
    const commands = [
      { id: "a", title: "Show 7 Days", group: "View", run },
      { id: "b", title: "Go to Today", group: "Navigate", run },
      { id: "c", title: "Today View", aliases: ["home"], run },
    ];
    expect(searchCommands(commands, "tod").map((command) => command.id)).toEqual(["c", "b"]);
    expect(searchCommands(commands, "home").map((command) => command.id)).toEqual(["c"]);
    expect(searchCommands(commands, "view").map((command) => command.id)).toEqual(["a", "c"]);
  });
});

describe("keybindings", () => {
  const run = () => {};

  test("overrides replace a command's keys; an empty list unbinds it", () => {
    const registry = new CommandRegistry();
    const ran: string[] = [];
    registry.register([
      { id: "new", title: "New", keys: ["mod+n"], run: () => ran.push("new") },
      { id: "today", title: "Today", keys: ["t"], run: () => ran.push("today") },
    ]);
    let emitted = 0;
    registry.subscribe(() => emitted++);
    registry.setBindings({ new: ["mod+shift+j"], today: [] });
    expect(emitted).toBe(1);
    // The same overrides again don't re-list.
    registry.setBindings({ new: ["mod+shift+j"], today: [] });
    expect(emitted).toBe(1);
    expect(registry.handle(key("n", { metaKey: true }), true)).toBe(false);
    expect(registry.handle(key("t"), true)).toBe(false);
    expect(registry.handle(key("J", { metaKey: true, shiftKey: true }), true)).toBe(true);
    expect(ran).toEqual(["new"]);
    const listed = registry.list();
    expect(listed.map(({ id, keys, defaultKeys }) => ({ id, keys, defaultKeys }))).toEqual([
      { id: "new", keys: ["mod+shift+j"], defaultKeys: ["mod+n"] },
      { id: "today", keys: [], defaultKeys: ["t"] },
    ]);
    expect(registry.keysFor("today")).toEqual([]);
    expect(registry.keysFor("missing")).toBeUndefined();
    registry.setBindings({});
    expect(registry.keysFor("new")).toEqual(["mod+n"]);
  });

  test("an override applies to a command registered later, and outlives it", () => {
    const registry = new CommandRegistry();
    registry.setBindings({ zoom: ["mod+="] });
    expect(registry.keysFor("zoom")).toEqual(["mod+="]);
    const off = registry.register([{ id: "zoom", title: "Zoom", keys: ["mod+shift+."], run }]);
    expect(registry.list()[0]?.keys).toEqual(["mod+="]);
    off();
    expect(registry.keysFor("zoom")).toEqual(["mod+="]);
  });

  test("bindingFor names a key press, and round-trips with matches", () => {
    expect(bindingFor(key("K", { metaKey: true, shiftKey: true }), true)).toBe("mod+shift+k");
    expect(bindingFor(key("k", { ctrlKey: true, altKey: true }), true)).toBe("ctrl+alt+k");
    expect(bindingFor(key("k", { ctrlKey: true }), false)).toBe("mod+k");
    expect(bindingFor(key("?", { shiftKey: true }), true)).toBe("?");
    expect(bindingFor(key(" "), true)).toBe("space");
    expect(bindingFor(key("+", { metaKey: true, shiftKey: true }), true)).toBe("mod+plus");
    expect(bindingFor(key("ArrowUp", { shiftKey: true }), true)).toBe("shift+arrowup");
    expect(bindingFor(key(",", { metaKey: true, shiftKey: true }), true)).toBe("mod+shift+,");
    expect(bindingFor(key("Shift", { shiftKey: true }), true)).toBeNull();
    expect(bindingFor(key("Meta", { metaKey: true }), true)).toBeNull();
    const presses = [
      key("K", { metaKey: true, shiftKey: true }),
      key("?", { shiftKey: true }),
      key("t", { altKey: true }),
      key(" "),
      key("+", { metaKey: true }),
      key("Enter", { ctrlKey: true }),
      key("Backspace", { metaKey: true }),
      key(".", { metaKey: true, shiftKey: true }),
      key("!", { shiftKey: true }),
    ];
    for (const press of presses) {
      const binding = bindingFor(press, true);
      expect(binding).not.toBeNull();
      expect(matches(binding ?? "", press, true)).toBe(true);
    }
  });

  test("two spellings of one binding normalize to the same string", () => {
    expect(normalizeBinding("Shift+Mod+K")).toBe("mod+shift+k");
    expect(normalizeBinding("shift+?")).toBe("?");
    expect(normalizeBinding("left")).toBe("arrowleft");
    expect(normalizeBinding(" ")).toBe("space");
    expect(normalizeBinding("esc")).toBe("escape");
    expect(sameKeys(["mod+K", "esc"], ["mod+k", "escape"])).toBe(true);
    expect(sameKeys(["esc", "mod+k"], ["mod+k", "escape"])).toBe(false);
  });

  test("withKeys stores only real changes", () => {
    expect(withKeys({}, "new", ["Mod+N"], ["mod+n"])).toEqual({});
    expect(withKeys({ new: ["mod+j"] }, "new", ["mod+n"], ["mod+n"])).toEqual({});
    expect(withKeys({ other: [] }, "new", ["Shift+Mod+J"], ["mod+n"])).toEqual({
      other: [],
      new: ["mod+shift+j"],
    });
    expect(withKeys({}, "new", [], ["mod+n"])).toEqual({ new: [] });
  });

  test("commandsUsing finds the other commands bound to a key", () => {
    const commands = [
      { id: "a", keys: ["mod+k"] },
      { id: "b", keys: ["enter", "Mod+K"] },
      { id: "c", keys: ["t"] },
      { id: "d" },
    ];
    expect(commandsUsing(commands, "mod+k", "a").map((command) => command.id)).toEqual(["b"]);
    expect(commandsUsing(commands, "x")).toEqual([]);
  });

  test("shortcut search matches names, and keys typed as symbols or words", () => {
    const commands = [
      { id: "new", title: "New To-Do", group: "To-Do", keys: ["mod+n"], run },
      { id: "quick", title: "Quick Entry", group: "To-Do", keys: ["mod+shift+n"], run },
      { id: "next", title: "Next", group: "Navigate", keys: ["arrowright"], run },
      { id: "left", title: "Today, Left-Aligned", group: "Navigate", keys: ["alt+t"], run },
    ];
    const ids = (text: string) => searchShortcuts(commands, text, true).map(({ id }) => id);
    expect(ids("new")).toEqual(["new"]);
    expect(ids("navigate")).toEqual(["next", "left"]);
    expect(ids("⌘N")).toEqual(["new", "quick"]);
    expect(ids("cmd n")).toEqual(["new", "quick"]);
    expect(ids("⇧⌘N")).toEqual(["quick"]);
    expect(ids("opt t")).toEqual(["left"]);
    expect(ids("→")).toEqual(["next"]);
    expect(ids("")).toEqual(["new", "quick", "next", "left"]);
  });
});

describe("habit pauses", () => {
  const start = "2026-10-25";
  const today = "2026-10-28";
  const end = "2026-11-01";

  test("an inverted pause creates no rows or undo step", async () => {
    const { actions, store, history } = setup();
    expect(await actions.pauseHabits({ start: end, end: start })).toEqual([]);
    expect(store.list("habit_pauses")).toEqual([]);
    expect(history.nextUndo).toBeUndefined();
  });

  test("editing either boundary cannot invert a pause or add an undo step", async () => {
    const { actions, store, history } = setup();
    const uuid = await actions.skipHabit("a", today);
    const original = store.get("habit_pauses", uuid);
    await actions.updatePause(uuid, { start_date: end });
    await actions.updatePause(uuid, { end_date: start });
    expect(store.get("habit_pauses", uuid)).toEqual(original);
    expect(history.nextUndo).toBe("Skip Habit");
  });

  test("pausing a selection is one undoable step, and an empty selection pauses all", async () => {
    const { actions, store, history } = setup();
    const ids = await actions.pauseHabits({
      habitUuids: ["a", "b", "a"],
      start,
      end,
      label: "Trip",
    });
    expect(ids.map((id) => store.get("habit_pauses", id)?.habit_uuid)).toEqual(["a", "b"]);
    expect(
      store
        .list("habit_pauses")
        .map((row) => row.habit_uuid)
        .sort(),
    ).toEqual(["a", "b"]);
    await history.undo();
    expect(store.list("habit_pauses")).toEqual([]);
    const globalIds = await actions.pauseHabits({ habitUuids: [], start, end });
    expect(globalIds).toEqual(store.list("habit_pauses").map((row) => row.uuid));
    expect(store.list("habit_pauses")).toHaveLength(1);
    expect(store.list("habit_pauses")[0]?.habit_uuid).toBeUndefined();
  });

  test("a skip is an editable one-day pause and never changes the log", async () => {
    const { actions, store, history } = setup();
    store.insert("habits", { uuid: "a", title: "A", position: 0, ...daily });
    await actions.logHabit("a", today, 1);
    const uuid = await actions.skipHabit("a", today);
    expect(store.get("habit_pauses", uuid)).toMatchObject({
      habit_uuid: "a",
      start_date: today,
      end_date: today,
    });
    await actions.updatePause(uuid, { start_date: start, end_date: end, label: "Away" });
    await actions.removePause(uuid);
    expect(store.list("habit_pauses")).toEqual([]);
    await history.undo();
    expect(store.list("habit_pauses")[0]).toMatchObject({
      start_date: start,
      end_date: end,
      label: "Away",
    });
    await history.undo();
    expect(store.list("habit_pauses")[0]).toMatchObject({ start_date: today, end_date: today });
    await history.undo();
    expect(store.list("habit_pauses")).toEqual([]);
    expect(store.list("habit_entries")[0]?.value).toBe(1);
  });

  test("editing a pause sends only what changed, so a new reason can't undo a resume", async () => {
    const { actions, store } = setup();
    const [uuid = ""] = await actions.pauseHabits({ start, end, label: "Away" });
    const initial = store.get("habit_pauses", uuid);
    if (!initial) throw new Error("The pause wasn't created");
    expect(pausePatch({ start, end, label: "Away" }, initial)).toEqual({});
    expect(pausePatch({ start, end, label: "" }, initial)).toEqual({ label: null });
    expect(pausePatch({ start, end: today, label: "Away" }, initial)).toEqual({ end_date: today });

    // Resumed elsewhere while the form was open.
    await actions.resumeHabits(today);
    const patch = pausePatch({ start, end, label: "Sick" }, initial);
    expect(patch).toEqual({ label: "Sick" });
    await actions.updatePause(uuid, patch);
    expect(store.get("habit_pauses", uuid)).toMatchObject({
      start_date: start,
      end_date: "2026-10-27",
      label: "Sick",
    });
  });

  test("resume all trims earlier pauses, deletes today's, and leaves future ones alone", async () => {
    const { actions, store, history } = setup();
    await actions.pauseHabits({ habitUuids: ["a"], start, end: today });
    await actions.pauseHabits({ start: today, end });
    const future = await actions.skipHabit("b", end);
    await actions.resumeHabits(today);
    expect(store.list("habit_pauses")).toHaveLength(2);
    expect(store.list("habit_pauses").find((p) => p.habit_uuid === "a")?.end_date).toBe(
      "2026-10-27",
    );
    expect(store.get("habit_pauses", future)?.start_date).toBe(end);
    await history.undo();
    expect(store.list("habit_pauses")).toHaveLength(3);
    expect(store.list("habit_pauses").find((p) => p.habit_uuid === "a")?.end_date).toBe(today);
  });

  test("resuming one habit splits a global pause and handles overlapping skips in one undo", async () => {
    const { actions, store, history } = setup();
    for (const uuid of ["a", "b", "c", "archived"]) {
      await actions.createHabit({
        uuid,
        title: uuid,
        kind: "check",
        schedule: "fixed",
        display: "strip",
        archived_at: uuid === "archived" ? 1 : undefined,
      });
    }
    await actions.pauseHabits({ start, end, label: "Trip" });
    await actions.skipHabit("a", today);
    const other = await actions.skipHabit("b", today);
    await actions.resumeHabits(today, "a");
    const pauses = store.list("habit_pauses");
    expect(pauses).toHaveLength(4);
    expect(pauses.find((p) => !p.habit_uuid)).toMatchObject({
      start_date: start,
      end_date: "2026-10-27",
    });
    expect(store.get("habit_pauses", other)?.end_date).toBe(today);
    for (const id of ["b", "c"]) {
      expect(pauses.find((p) => p.habit_uuid === id && p.label === "Trip")).toMatchObject({
        start_date: today,
        end_date: end,
      });
    }
    await history.undo();
    const restored = store.list("habit_pauses");
    expect(restored).toHaveLength(3);
    expect(restored.find((p) => !p.habit_uuid)).toMatchObject({
      start_date: start,
      end_date: end,
      label: "Trip",
    });
    expect(restored.find((p) => p.habit_uuid === "a")?.start_date).toBe(today);
  });
});
