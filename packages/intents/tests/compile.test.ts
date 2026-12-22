import { describe, expect, test } from "bun:test";
import type { SyncedRow, SyncedTable } from "@cal/backend/sync";
import {
  type CalSnapshot,
  type CollectionPrecondition,
  type CompileContext,
  compileIntents,
  fingerprint,
  type Intent,
  IntentError,
  recompileProposal,
} from "../src";

// Wednesday 2026-10-28, 08:00 in Los Angeles. The tests themselves run in UTC.
const zone = "America/Los_Angeles";
const now = new Date("2026-10-28T08:00:00-07:00");
const la = (time: string, day = 28) => `2026-10-${day}T${time}:00-07:00`;
const ms = (time: string, day = 28) => Date.parse(la(time, day));

const task = (uuid: string, fields: Partial<SyncedRow<"tasks">> = {}): SyncedRow<"tasks"> => ({
  uuid,
  created_at: 1,
  updated_at: 10,
  title: uuid,
  position: 0,
  when: "anytime",
  ...fields,
});
const block = (
  uuid: string,
  task_uuid: string,
  start: string,
  end: string,
  fields: Partial<SyncedRow<"time_blocks">> = {},
): SyncedRow<"time_blocks"> => ({
  uuid,
  created_at: 1,
  updated_at: 20,
  task_uuid,
  start_at: la(start),
  end_at: la(end),
  time_zone: zone,
  source: "scheduler",
  ...fields,
});
const habit = (uuid: string, fields: Partial<SyncedRow<"habits">> = {}): SyncedRow<"habits"> => ({
  uuid,
  created_at: 1,
  updated_at: 30,
  title: uuid,
  kind: "check",
  schedule: "fixed",
  display: "strip",
  position: 0,
  ...fields,
});
const pause = (
  uuid: string,
  start_date: string,
  end_date: string,
  fields: Partial<SyncedRow<"habit_pauses">> = {},
): SyncedRow<"habit_pauses"> => ({
  uuid,
  created_at: 1,
  updated_at: 40,
  start_date,
  end_date,
  ...fields,
});

// What a proposal based on `row` expects of it, on its own and as one of a set.
const expects = (table: SyncedTable, row: { uuid: string; updated_at: number }) => ({
  table,
  uuid: row.uuid,
  expectedUpdatedAt: row.updated_at,
  expectedFingerprint: fingerprint(table, row),
});
const member = (table: SyncedTable, row: { uuid: string; updated_at: number }) => ({
  uuid: row.uuid,
  updatedAt: row.updated_at,
  fingerprint: fingerprint(table, row),
});

function compile(
  intents: Intent[],
  rows: Partial<CalSnapshot> = {},
  ctx: Partial<CompileContext> = {},
) {
  let id = 0;
  const snapshot: CalSnapshot = {
    areas: [],
    projects: [],
    tasks: [],
    time_blocks: [],
    habits: [],
    habit_entries: [],
    habit_pauses: [],
    ...rows,
  };
  return compileIntents(snapshot, intents, {
    now,
    timeZone: zone,
    origin: "app",
    coverage: { level: "full" },
    newId: () => `new-${++id}`,
    ...ctx,
  });
}

describe("to-dos", () => {
  test("natural text is parsed in the user's zone and places its block", () => {
    const { changes, label, summary } = compile(
      [{ kind: "create_task", naturalText: "Call Sam tomorrow 3pm ~45m p2 #phone /launch" }],
      { projects: [{ uuid: "p", created_at: 1, updated_at: 1, title: "Launch", position: 0 }] },
    );
    expect(label).toBe("New To-Do");
    expect(changes).toMatchObject([
      {
        kind: "insert",
        table: "tasks",
        uuid: "new-1",
        after: {
          title: "Call Sam",
          when: "date",
          when_date: "2026-10-29",
          estimate_min: 45,
          priority: 2,
          tags: "phone",
          project_uuid: "p",
        },
      },
      {
        kind: "insert",
        table: "time_blocks",
        after: {
          task_uuid: "new-1",
          start_at: la("15:00", 29),
          end_at: la("15:45", 29),
          time_zone: zone,
          source: "manual",
        },
      },
    ]);
    expect(summary).toEqual(['Add to-do "Call Sam"', 'Schedule "Call Sam" 2026-10-29 15:00-15:45']);
  });

  test("explicit fields win over the text, and move its block to their day", () => {
    const text = "Call Sam tomorrow 3pm ~45m p2";
    const { changes } = compile([
      {
        kind: "create_task",
        naturalText: text,
        title: "Ring Sam",
        estimateMin: 60,
        whenDate: "2026-10-30",
      },
    ]);
    expect(changes[0]).toMatchObject({
      after: { title: "Ring Sam", estimate_min: 60, priority: 2, when_date: "2026-10-30" },
    });
    expect(changes[1]).toMatchObject({
      after: { start_at: la("15:00", 30), end_at: la("16:00", 30) },
    });

    const someday = compile([{ kind: "create_task", naturalText: text, when: "someday" }]).changes;
    expect(someday).toHaveLength(1);
    expect(someday[0]).toMatchObject({ after: { when: "someday" } });
    expect(someday[0]).not.toHaveProperty("after.when_date");
  });

  test("edits to one record fold into one minimal change", () => {
    const original = task("a", { deadline: "2026-11-01", estimate_min: 30 });
    const { changes, preconditions } = compile(
      [
        { kind: "update_task", taskUuid: "a", title: "B", deadline: null, estimateMin: 30 },
        { kind: "complete_task", taskUuid: "a" },
      ],
      { tasks: [original] },
    );
    expect(changes).toEqual([
      {
        kind: "update",
        table: "tasks",
        uuid: "a",
        summary: 'Edit to-do "a"; Complete to-do "B"',
        before: { title: "a", deadline: "2026-11-01", completed_at: null },
        after: { title: "B", deadline: null, completed_at: now.getTime() },
      },
    ]);
    expect(preconditions).toEqual([expects("tasks", original)]);
  });

  test("a to-do made and deleted again comes to nothing", () => {
    const { changes, preconditions, requiredScopes, summary } = compile([
      { kind: "create_task", tempId: "t", title: "Oops" },
      { kind: "delete_task", taskUuid: "t" },
    ]);
    expect([changes, preconditions, requiredScopes]).toEqual([[], [], []]);
    expect(summary).toEqual(["Nothing to change"]);
  });

  test("deleting a to-do removes its blocks before it", () => {
    const { changes, preconditions, requiredScopes } = compile(
      [{ kind: "delete_task", taskUuid: "a" }],
      { tasks: [task("a")], time_blocks: [block("b", "a", "10:00", "11:00")] },
    );
    expect(changes.map(({ kind, uuid }) => [kind, uuid])).toEqual([
      ["remove", "b"],
      ["remove", "a"],
    ]);
    expect(preconditions).toContainEqual(expects("tasks", task("a")));
    expect(preconditions).toContainEqual(expects("time_blocks", block("b", "a", "10:00", "11:00")));
    expect(requiredScopes).toEqual(["schedule:write", "tasks:write"]);
  });

  test("new areas, projects and to-dos link up through temp ids", () => {
    const { changes, preconditions } = compile([
      { kind: "create_area", tempId: "home", title: "Home" },
      { kind: "create_project", tempId: "move", title: "Move", areaUuid: "home" },
      { kind: "create_task", title: "Pack", projectUuid: "move" },
    ]);
    expect(changes.map((change) => change.table)).toEqual(["areas", "projects", "tasks"]);
    expect(changes[1]).toMatchObject({ after: { area_uuid: "new-1", position: 0 } });
    expect(changes[2]).toMatchObject({ after: { project_uuid: "new-2" } });
    expect(preconditions.map((each) => each.expectedUpdatedAt)).toEqual([null, null, null]);
  });

  test("requests that make no sense say why", () => {
    const fails = (intent: Intent, message: string) => {
      const run = () => compile([intent], { tasks: [task("a")] });
      expect(run).toThrow(IntentError);
      expect(run).toThrow(message);
    };
    fails({ kind: "update_task", taskUuid: "nope" }, 'There is no to-do "nope"');
    fails({ kind: "create_task", title: " " }, "needs a title");
    fails({ kind: "create_task", title: "A", deadline: "2026-02-30" }, "must be a real date");
    fails({ kind: "update_task", taskUuid: "a", when: "date" }, "needs a whenDate");
    fails({ kind: "schedule_plan" }, "taskUuids or a scope");
    fails({ kind: "schedule_plan", scope: "today", timeZone: "Mars/Base" }, "time zone");
    fails({ kind: "schedule_plan", scope: "today", latestEnd: "5pm" }, "date and time");
    fails({ kind: "schedule_plan", scope: "today", latestEnd: "" }, "date and time");
    fails({ kind: "schedule_plan", scope: "today", earliestStart: "" }, "date and time");
    for (const frozenMin of [Number.POSITIVE_INFINITY, Number.NaN, -1])
      fails({ kind: "schedule_plan", scope: "today", frozenMin }, "frozenMin must be");
    for (const reminderAt of ["2026-10-28T10:00:99", "2026-10-28T10:00:60"])
      fails({ kind: "update_task", taskUuid: "a", reminderAt }, "date and time");
  });

  test("unchecked When and recurrence values are refused", () => {
    const fails = (fields: object, message: string) => {
      const rows = { tasks: [task("a", { when: "date", when_date: "2026-10-28" })] };
      for (const base of [
        { kind: "update_task", taskUuid: "a" },
        { kind: "create_task", title: "A" },
      ]) {
        const run = () => compile([{ ...base, ...fields } as Intent], rows);
        expect(run).toThrow(IntentError);
        expect(run).toThrow(message);
      }
    };
    fails({ when: "tomorrow" }, "when must be one of");
    fails({ recurrenceMode: "weekly" }, "recurrenceMode must be one of");
    fails({ when: "date", whenDate: null }, "needs a whenDate");
    fails({ when: "evening", whenDate: null }, "needs a whenDate");
  });

  test("a new recurrence rule keeps the to-do's mode, or starts out fixed", () => {
    const mode = (
      intent: Partial<Extract<Intent, { kind: "update_task" }>>,
      fields: Partial<SyncedRow<"tasks">> = {},
    ) =>
      compile([{ kind: "update_task", taskUuid: "a", ...intent }], {
        tasks: [task("a", fields)],
      }).changes[0];
    const repeats = {
      recurrence_rule: "FREQ=DAILY",
      recurrence_mode: "after_completion",
    } as const;
    const kept = mode({ recurrenceRule: "FREQ=WEEKLY" }, repeats);
    expect(kept).toMatchObject({ after: { recurrence_rule: "FREQ=WEEKLY" } });
    expect(kept).not.toHaveProperty("after.recurrence_mode");
    expect(mode({ recurrenceRule: "FREQ=WEEKLY" })).toMatchObject({
      after: { recurrence_mode: "fixed" },
    });
    expect(mode({ recurrenceRule: null }, repeats)).toMatchObject({
      after: { recurrence_rule: null, recurrence_mode: null },
    });
  });
});

describe("blocks", () => {
  test("a moved block keeps its length, reads bare times in the user's zone, and is pinned", () => {
    const { changes } = compile(
      [{ kind: "move_block", blockUuid: "b", start: "2026-10-28T14:00" }],
      { tasks: [task("a")], time_blocks: [block("b", "a", "10:00", "11:00")] },
    );
    expect(changes).toMatchObject([
      {
        kind: "update",
        after: { start_at: la("14:00"), end_at: la("15:00"), pinned_at: now.getTime() },
        summary: 'Move "a" from 2026-10-28 10:00-11:00 to 2026-10-28 14:00-15:00',
      },
    ]);
  });
});

test("bare times keep their seconds and fractions", () => {
  const start = (text: string) => {
    const { changes } = compile([{ kind: "move_block", blockUuid: "b", start: text }], {
      tasks: [task("a")],
      time_blocks: [block("b", "a", "10:00", "11:00")],
    });
    const [change] = changes;
    return change?.kind === "update" && "start_at" in change.after ? change.after.start_at : "";
  };
  expect(start("2026-10-28T14:00:45")).toBe("2026-10-28T14:00:45-07:00");
  expect(start("2026-10-28T14:00:45.25")).toBe(start("2026-10-28T14:00:45.250-07:00"));
  // Half a second is all that separates these, so dropping it would refuse the plan.
  expect(() =>
    compile([
      {
        kind: "schedule_plan",
        scope: "today",
        earliestStart: "2026-10-28T14:00:45",
        latestEnd: "2026-10-28T14:00:45.5",
      },
    ]),
  ).not.toThrow();
});

test("a block half a second long keeps its length, and one with none is refused", () => {
  const move = (start: string, end: string) =>
    compile([{ kind: "move_block", blockUuid: "b", start, end }], {
      tasks: [task("a")],
      time_blocks: [block("b", "a", "10:00", "11:00")],
    }).changes;
  expect(move("2026-10-28T15:00:00.200", "2026-10-28T15:00:00.500")).toMatchObject([
    {
      after: {
        start_at: "2026-10-28T15:00:00.200-07:00",
        end_at: "2026-10-28T15:00:00.500-07:00",
      },
    },
  ]);
  // Closer than a stored time can tell apart.
  expect(() => move("2026-10-28T15:00:00.2001", "2026-10-28T15:00:00.2009")).toThrow(
    "must end after it starts",
  );
  const tiny: Intent = { kind: "create_task", naturalText: "Call 3pm", estimateMin: 0.000001 };
  expect(() => compile([tiny])).toThrow("must end after it starts");
});

test("a reminder in the text is read in the user's zone, whatever zone the machine is in", () => {
  // Los Angeles clocks skip 02:30 on this day; run with TZ=America/Los_Angeles to check.
  const { changes } = compile(
    [{ kind: "create_task", naturalText: "Email Anna remind me at 3am" }],
    {},
    { now: new Date("2026-03-08T02:30:00Z"), timeZone: "UTC" },
  );
  expect(changes).toMatchObject([{ after: { reminder_at: "2026-03-08T03:00:00+00:00" } }]);
});

describe("unchecked JSON", () => {
  // As it would arrive from an assistant, with no types to stop it.
  const run = (...intents: unknown[]) =>
    compile(intents as Intent[], {
      tasks: [task("a")],
      time_blocks: [block("b", "a", "10:00", "11:00")],
      habits: [habit("h")],
    });

  test("wrong types, dates, numbers and choices are refused, by field", () => {
    const bad: [string, object][] = [
      ["deadline", { deadline: 20261028 }],
      ["deadline", { deadline: "2026-02-30" }],
      ["whenDate", { when: "date", whenDate: 5 }],
      ["when", { when: null }],
      ["estimateMin", { estimateMin: "60" }],
      ["estimateMin", { estimateMin: 0 }],
      ["estimateMin", { estimateMin: Number.NaN }],
      ["priority", { priority: "1" }],
      ["priority", { priority: 2.5 }],
      ["notes", { notes: { text: "x" } }],
      ["title", { title: 7 }],
      ["tags", { tags: "phone" }],
      ["tags", { tags: ["ok", 1] }],
      ["projectUuid", { projectUuid: 1 }],
      ["reminderAt", { reminderAt: 1_790_000_000 }],
      ["recurrenceRule", { recurrenceRule: "every day" }],
      ["recurrenceMode", { recurrenceMode: "weekly" }],
    ];
    for (const [field, fields] of bad) {
      for (const base of [
        { kind: "update_task", taskUuid: "a" },
        { kind: "create_task", title: "A" },
      ]) {
        const attempt = () => run({ ...base, ...fields });
        expect(attempt).toThrow(IntentError);
        expect(attempt).toThrow(`${field} must be`);
      }
    }
    const others: [string, object][] = [
      ["taskUuid", { kind: "update_task" }],
      ["done", { kind: "complete_task", taskUuid: "a", done: "false" }],
      ["taskUuids", { kind: "schedule_plan", taskUuids: "a" }],
      ["scope", { kind: "schedule_plan", scope: "week" }],
      ["horizonDays", { kind: "schedule_plan", scope: "today", horizonDays: "3" }],
      ["protectManualBlocks", { kind: "schedule_plan", scope: "today", protectManualBlocks: 0 }],
      ["start", { kind: "move_block", blockUuid: "b", start: 0 }],
      ["value", { kind: "log_habit", habitUuid: "h", date: "2026-10-28", value: "1" }],
      ["value", { kind: "log_habit", habitUuid: "h", date: "2026-10-28", value: -1 }],
      ["date", { kind: "log_habit", habitUuid: "h", date: "today" }],
      ["end", { kind: "pause_habit", start: "2026-10-28", end: null }],
      ["today", { kind: "resume_habits" }],
      ["title", { kind: "create_area" }],
      ["deadline", { kind: "create_project", title: "P", deadline: 1 }],
    ];
    for (const [field, intent] of others) {
      expect(() => run(intent)).toThrow(IntentError);
      expect(() => run(intent)).toThrow(`${field} must be`);
    }
    for (const intent of [null, "x", {}, { kind: "toString" }])
      expect(() => run(intent)).toThrow(IntentError);
    expect(() => compile({} as Intent[])).toThrow("intents must be a list");
  });

  test("only rules Cal can repeat by are accepted", () => {
    const set = (recurrenceRule: string) => () =>
      run({ kind: "update_task", taskUuid: "a", recurrenceRule });
    for (const rule of [
      "FREQ=BOGUS",
      "FREQ=HOURLY",
      "FREQ=DAILYISH",
      "INTERVAL=2",
      "RRULE:FREQ=DAILY",
      "FREQ=DAILY;",
      "FREQ=DAILY;FREQ=WEEKLY",
      "FREQ=DAILY=2",
      "FREQ=DAILY;INTERVAL=0",
      "FREQ=DAILY;INTERVAL=x",
      "FREQ=DAILY;COUNT=2;UNTIL=20261101",
      "FREQ=DAILY;UNTIL=20260230",
      "FREQ=WEEKLY;BYDAY=XX",
      "FREQ=MONTHLY;BYMONTHDAY=32",
      "FREQ=YEARLY;BYWEEKNO=5",
    ]) {
      expect(set(rule)).toThrow(IntentError);
      expect(set(rule)).toThrow("recurrenceRule must be");
    }
    for (const rule of [
      "FREQ=DAILY",
      "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;WKST=SU",
      "FREQ=MONTHLY;BYDAY=-1FR;COUNT=12",
      "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1",
      "FREQ=MONTHLY;BYMONTHDAY=31,-1",
      "FREQ=YEARLY;BYMONTH=2,11;UNTIL=20271101T170000Z",
    ])
      expect(set(rule)().changes).toMatchObject([{ after: { recurrence_rule: rule } }]);
  });

  test("what natural text says is held to the same limits", () => {
    for (const minutes of ["9".repeat(400), "999999999"]) {
      const attempt = () => run({ kind: "create_task", naturalText: `Call Sam ~${minutes}m` });
      expect(attempt).toThrow(IntentError);
      expect(attempt).toThrow("estimateMin must be");
    }
    expect(() => run({ kind: "update_task", taskUuid: "a", estimateMin: 1e9 })).toThrow(
      "estimateMin must be at most",
    );
    for (const naturalText of [
      "Pay rent every month on the 1st",
      "Gym every Mon, Wed and Fri until Dec 18",
      "Review last Friday of each month",
      "Water plants every! 3 days for 4 weeks",
      "Taxes every year ~2h",
    ]) {
      const [made] = run({ kind: "create_task", naturalText }).changes;
      expect(made).toHaveProperty("after.recurrence_rule");
    }
  });

  test("null clears a field; leaving it out keeps it", () => {
    const full = task("a", {
      when: "date",
      when_date: "2026-10-28",
      deadline: "2026-10-30",
      project_uuid: "p",
      recurrence_rule: "FREQ=DAILY",
      recurrence_mode: "after_completion",
    });
    const edit = (fields: Partial<Extract<Intent, { kind: "update_task" }>>) =>
      compile([{ kind: "update_task", taskUuid: "a", ...fields }], { tasks: [full] }).changes;
    expect(edit({})).toEqual([]);
    expect(edit({ recurrenceMode: null })).toMatchObject([
      { before: { recurrence_mode: "after_completion" }, after: { recurrence_mode: null } },
    ]);
    const [cleared] = edit({ deadline: null, projectUuid: null, when: "anytime", whenDate: null });
    expect(cleared?.kind === "update" && cleared.after).toEqual({
      deadline: null,
      project_uuid: null,
      when: "anytime",
      when_date: null,
    });
    // On a new to-do, null wins over what the text says.
    const naturalText = "Pay rent every month p1 ~30m";
    const [made] = compile([
      { kind: "create_task", naturalText, priority: null, recurrenceRule: null },
    ]).changes;
    expect(made?.kind === "insert" && made.after).toMatchObject({ estimate_min: 30 });
    for (const field of ["priority", "recurrence_rule", "recurrence_mode"])
      expect(made).not.toHaveProperty(`after.${field}`);
  });
});

describe("what a proposal depends on", () => {
  const launch = { uuid: "p", created_at: 1, updated_at: 7, title: "Launch", position: 0 };
  const nearBlock = block("near", "other", "10:00", "11:00");
  const farBlock = {
    ...block("far", "a", "10:00", "11:00"),
    start_at: la("10:00", 10),
    end_at: la("11:00", 10),
  };
  const rows = {
    projects: [launch],
    tasks: [task("a"), task("other")],
    time_blocks: [nearBlock, farBlock],
    habits: [habit("h")],
  };

  test("a fingerprint covers every synced field and nothing else, in any order", () => {
    const row = task("a", { notes: "N", estimate_min: 30 });
    const same = { _id: "x", owner_id: "me", deadline: undefined, tags: null, ...row };
    const reversed = Object.fromEntries(Object.entries(same).reverse());
    expect(fingerprint("tasks", reversed)).toBe(fingerprint("tasks", row));
    for (const change of [{ title: "B" }, { notes: undefined }, { notes: "" }, { priority: 1 }])
      expect(fingerprint("tasks", { ...row, ...change })).not.toBe(fingerprint("tasks", row));
  });

  test("records it refers to count, not only those it changes", () => {
    const uses = (intent: Intent) =>
      compile([intent], rows).preconditions.filter((each) => each.expectedUpdatedAt !== null);
    const project = expects("projects", launch);
    expect(uses({ kind: "create_task", title: "T", projectUuid: "p" })).toEqual([project]);
    expect(uses({ kind: "create_task", naturalText: "T /launch" })).toEqual([project]);
    const habits = expects("habits", habit("h"));
    const day = "2026-10-28";
    expect(uses({ kind: "log_habit", habitUuid: "h", date: day })).toEqual([habits]);
    expect(uses({ kind: "pause_habit", habitUuids: ["h"], start: day, end: day })).toEqual([
      habits,
    ]);
    const near = expects("time_blocks", nearBlock);
    const owner = expects("tasks", task("other"));
    expect(uses({ kind: "move_block", blockUuid: "near", start: la("14:00") })).toEqual([
      near,
      owner,
    ]);
    expect(uses({ kind: "schedule_plan", taskUuids: ["a"] })).toEqual([
      expects("tasks", task("a")),
    ]);
  });

  test("so do the blocks around a chosen time, and those of a to-do", () => {
    const sets = (intent: Intent) => compile([intent], rows).collectionPreconditions;
    const near = member("time_blocks", nearBlock);
    const far = member("time_blocks", farBlock);
    const ofTask: CollectionPrecondition = {
      table: "time_blocks",
      where: { task_uuid: "a" },
      expected: [far],
    };
    expect(sets({ kind: "delete_task", taskUuid: "a" })).toEqual([ofTask]);
    expect(sets({ kind: "schedule_plan", taskUuids: ["a"], horizonDays: 1 })).toEqual([
      ofTask,
      {
        table: "time_blocks",
        window: { start: now.getTime(), end: ms("00:00", 29) },
        expected: [near],
      },
    ]);
    expect(sets({ kind: "create_task", naturalText: "Call today 10:30am" })).toEqual([
      { table: "time_blocks", window: { start: ms("10:30"), end: ms("11:00") }, expected: [near] },
    ]);
    // Touching isn't overlapping.
    expect(sets({ kind: "create_task", naturalText: "Call today 11am" })).toMatchObject([
      { expected: [] },
    ]);
    expect(sets({ kind: "update_task", taskUuid: "a", title: "B" })).toEqual([]);
  });
});

test("compiling a proposal again gives fresh uuids, linked the same way", () => {
  const snapshot: CalSnapshot = {
    areas: [],
    projects: [],
    tasks: [],
    time_blocks: [],
    habits: [],
    habit_entries: [],
    habit_pauses: [],
  };
  const ctx = { now, timeZone: zone, coverage: { level: "full" } } as const;
  const first = compileIntents(
    snapshot,
    [
      { kind: "create_task", tempId: "t", title: "Spec", estimateMin: 60 },
      { kind: "schedule_plan", taskUuids: ["t"] },
    ],
    { ...ctx, origin: "remote_mcp", label: "Plan My Day" },
  );
  const again = recompileProposal(snapshot, first, ctx);
  expect(again).toMatchObject({ origin: "remote_mcp", label: "Plan My Day", status: "pending" });
  const ids = (each: typeof first) => [each.id, ...each.changes.map(({ uuid }) => uuid)];
  expect(new Set([...ids(first), ...ids(again)]).size).toBe(6);
  expect(again.changes[1]).toMatchObject({ after: { task_uuid: again.changes[0]?.uuid } });
});

describe("schedule_plan", () => {
  test("planning unscheduled work never touches what is already scheduled", () => {
    const rows = {
      tasks: [
        task("full", { estimate_min: 60 }),
        task("part", { estimate_min: 90 }),
        task("none", { estimate_min: 30 }),
      ],
      time_blocks: [block("f", "full", "15:00", "16:00"), block("p", "part", "09:00", "10:00")],
    };
    const plan = { kind: "schedule_plan", scope: "unscheduled", frozenMin: 0 } as const;
    // A cutoff before working hours leaves no room at all.
    const early = compile([{ ...plan, latestEnd: "2026-10-28T08:30" }], rows);
    expect(early.changes).toEqual([]);
    expect(early.unplaced.map(({ id, remainingMin }) => [id, remainingMin])).toEqual([
      ["none", 30],
      ["part", 30],
    ]);
    // With room, only the missing minutes are added, even with manual blocks unprotected.
    const { changes } = compile([{ ...plan, protectManualBlocks: false }], rows);
    expect(changes).toMatchObject([
      { kind: "insert", after: { task_uuid: "part", start_at: la("10:30"), end_at: la("11:00") } },
      { kind: "insert", after: { task_uuid: "none", start_at: la("10:00"), end_at: la("10:30") } },
    ]);
  });

  test("the order of generated uuids doesn't change the times", () => {
    const slots = (ids: string[]) => {
      const { changes } = compile(
        [
          { kind: "create_task", tempId: "one", title: "One", estimateMin: 60 },
          { kind: "create_task", tempId: "two", title: "Two", estimateMin: 60 },
          { kind: "schedule_plan", taskUuids: ["two", "one"], frozenMin: 0 },
        ],
        {},
        { newId: () => ids.shift() ?? crypto.randomUUID() },
      );
      return changes
        .filter((change) => change.table === "time_blocks")
        .map(({ summary }) => summary)
        .sort();
    };
    const times = [
      'Schedule "One" 2026-10-28 09:00-10:00',
      'Schedule "Two" 2026-10-28 10:00-11:00',
    ];
    expect(slots(["a", "b", "c", "d"])).toEqual(times);
    expect(slots(["z", "y", "x", "w"])).toEqual(times);
  });

  test("schedules a to-do made earlier in the same request, around events", () => {
    const { changes, summary } = compile(
      [
        { kind: "create_task", tempId: "t1", title: "Write spec", estimateMin: 60 },
        { kind: "schedule_plan", taskUuids: ["t1"], frozenMin: 0 },
      ],
      {},
      { externalBusy: [{ start: ms("09:00"), end: ms("10:00") }] },
    );
    expect(changes).toMatchObject([
      { kind: "insert", table: "tasks", uuid: "new-1" },
      {
        kind: "insert",
        table: "time_blocks",
        reason: expect.stringContaining("Earliest free slot"),
        after: {
          task_uuid: "new-1",
          start_at: la("10:00"),
          end_at: la("11:00"),
          source: "scheduler",
        },
      },
    ]);
    expect(summary[1]).toBe('Schedule "Write spec" 2026-10-28 10:00-11:00');
  });

  test("planning again changes nothing; a new clash moves only the block it hits", () => {
    const rows = {
      tasks: [task("a", { estimate_min: 60 }), task("b", { estimate_min: 60 })],
      time_blocks: [block("ba", "a", "09:00", "10:00"), block("bb", "b", "10:00", "11:00")],
    };
    const intents: Intent[] = [{ kind: "schedule_plan", taskUuids: ["a", "b"], frozenMin: 0 }];
    expect(compile(intents, rows).changes).toEqual([]);

    const clash = { externalBusy: [{ start: ms("10:30"), end: ms("11:00") }] };
    expect(compile(intents, rows, clash).changes).toMatchObject([
      {
        kind: "update",
        uuid: "bb",
        before: { start_at: la("10:00"), end_at: la("11:00") },
        after: { start_at: la("11:00"), end_at: la("12:00") },
      },
    ]);
  });

  test("pinned, done and manual blocks stay put and count toward the estimate", () => {
    const rows = {
      tasks: [task("a", { estimate_min: 240 })],
      time_blocks: [
        block("pinned", "a", "09:00", "10:00", { pinned_at: 1 }),
        block("done", "a", "10:00", "11:00", { done_at: 1 }),
        block("manual", "a", "11:00", "12:00", { source: "manual" }),
      ],
    };
    const intent: Intent = { kind: "schedule_plan", taskUuids: ["a"], frozenMin: 0 };
    expect(compile([intent], rows).changes).toMatchObject([
      { kind: "insert", after: { start_at: la("12:00"), end_at: la("13:00") } },
    ]);
    // Unprotected, only the manual block may move, here to clear an event.
    const { changes } = compile([{ ...intent, protectManualBlocks: false }], rows, {
      externalBusy: [{ start: ms("11:00"), end: ms("12:00") }],
    });
    expect(changes).toMatchObject([
      { kind: "update", uuid: "manual", after: { start_at: la("12:00"), end_at: la("14:00") } },
    ]);
  });

  test("today plans one day, inside its limits, and reports what doesn't fit", () => {
    const { changes, unplaced, summary } = compile(
      [
        {
          kind: "schedule_plan",
          scope: "today",
          earliestStart: "2026-10-28T13:00",
          latestEnd: "2026-10-28T14:00",
        },
      ],
      {
        tasks: [
          task("a", { when: "date", when_date: "2026-10-28", estimate_min: 90 }),
          task("later", { when: "date", when_date: "2026-10-29", estimate_min: 60 }),
        ],
      },
    );
    expect(changes).toMatchObject([{ after: { start_at: la("13:00"), end_at: la("14:00") } }]);
    expect(unplaced).toMatchObject([{ id: "a", remainingMin: 30 }]);
    expect(summary).toContain(
      'Couldn\'t fit 30m of "a": Not enough free time before the 2026-10-28 14:00 cutoff',
    );
  });

  describe("risks across plans", () => {
    const due = (uuid: string, deadline: string) => task(uuid, { deadline, estimate_min: 600 });
    const plan = (...taskUuids: string[]): Intent => ({
      kind: "schedule_plan",
      taskUuids,
      horizonDays: 1,
      frozenMin: 0,
    });

    test("planning in steps reports the same risks as planning all at once", () => {
      const tasks = [due("a", "2026-10-29"), due("b", "2026-10-28")];
      const { risks, summary } = compile([plan("a"), plan("b")], { tasks });
      // By the 29th, the work due on the 28th must be done too.
      expect(risks.map(({ deadline, ids }) => [deadline, ids])).toEqual([
        ["2026-10-28", ["b"]],
        ["2026-10-29", ["b", "a"]],
      ]);
      expect(risks).toEqual(compile([plan("a", "b")], { tasks }).risks);
      expect(summary.filter((line) => line.startsWith("At risk"))).toHaveLength(2);
    });

    test("one deadline's risks add up", () => {
      const tasks = [due("a", "2026-10-28"), due("b", "2026-10-28")];
      const { risks } = compile([plan("a"), plan("b")], { tasks });
      expect(risks).toEqual(compile([plan("a", "b")], { tasks }).risks);
      expect(risks).toMatchObject([{ workMin: 1200, ids: ["a", "b"] }]);
    });

    test("planning a to-do again replaces its risk", () => {
      const tasks = [due("a", "2026-10-28")];
      const shorter: Intent = { kind: "update_task", taskUuid: "a", estimateMin: 60 };
      expect(compile([plan("a"), plan("a")], { tasks }).risks).toMatchObject([{ workMin: 600 }]);
      expect(compile([plan("a"), shorter, plan("a")], { tasks }).risks).toEqual([]);
    });

    test("shortening one of several to-dos leaves only the work that remains", () => {
      const tasks = [due("a", "2026-10-28"), due("b", "2026-10-28")];
      const shorter: Intent = { kind: "update_task", taskUuid: "a", estimateMin: 30 };
      const left = [{ deadline: "2026-10-28", workMin: 630, freeMin: 540, ids: ["a", "b"] }];
      expect(compile([plan("a", "b"), shorter, plan("a")], { tasks }).risks).toEqual(left);
      // The new estimate counts even before planning again.
      expect(compile([plan("a", "b"), shorter], { tasks }).risks).toEqual(left);
    });

    test("a to-do finished or deleted after planning leaves nothing behind", () => {
      const made = compile([
        {
          kind: "create_task",
          tempId: "t",
          title: "T",
          estimateMin: 700,
          deadline: "2026-10-28",
        },
        plan("t"),
        { kind: "delete_task", taskUuid: "t" },
      ]);
      expect([made.changes, made.unplaced, made.risks]).toEqual([[], [], []]);
      expect(made.summary).toEqual(["Nothing to change"]);

      const tasks = [due("a", "2026-10-28")];
      const done = compile([plan("a"), { kind: "complete_task", taskUuid: "a" }], { tasks });
      expect([done.unplaced, done.risks]).toEqual([[], []]);
    });

    test("clearing the estimate after planning leaves nothing at risk", () => {
      const window: Intent = {
        kind: "schedule_plan",
        taskUuids: ["a"],
        horizonDays: 1,
        earliestStart: "2026-10-28T13:00",
        latestEnd: "2026-10-28T14:00",
      };
      const tasks = [due("a", "2026-10-28")];
      const before = compile([window], { tasks });
      expect(before.unplaced).toMatchObject([{ id: "a", remainingMin: 540 }]);
      expect(before.risks).toMatchObject([{ workMin: 600 }]);
      const clear: Intent = { kind: "update_task", taskUuid: "a", estimateMin: null };
      const after = compile([window, clear], { tasks });
      expect([after.unplaced, after.risks]).toEqual([[], []]);
      expect(after.summary.join()).not.toMatch(/Couldn't fit|At risk/);

      // One that never had an estimate still says it didn't fit.
      const busy = [{ start: ms("13:00"), end: ms("14:00") }];
      expect(
        compile([window], { tasks: [task("a")] }, { externalBusy: busy }).unplaced,
      ).toMatchObject([{ id: "a", remainingMin: 30 }]);
    });

    test("no longer fits only counts what the to-do still needs", () => {
      const tasks = [due("a", "2026-10-28")];
      expect(compile([plan("a")], { tasks }).unplaced).toMatchObject([{ remainingMin: 60 }]);
      const shorter: Intent = { kind: "update_task", taskUuid: "a", estimateMin: 560 };
      expect(compile([plan("a"), shorter], { tasks }).unplaced).toMatchObject([
        { remainingMin: 20 },
      ]);
    });
  });

  test("block times chosen without every calendar need finishing on a device", () => {
    const plan: Intent = { kind: "schedule_plan", taskUuids: ["a"] };
    const rows = { tasks: [task("a")], time_blocks: [block("b", "a", "10:00", "11:00")] };
    const needs = (intent: Intent, ctx: Partial<CompileContext>) =>
      compile([intent], rows, ctx).requiresLocalFinalization;
    const cal_only = { coverage: { level: "cal_only" } } as const;
    expect(needs(plan, { origin: "remote_mcp", ...cal_only })).toBe(true);
    expect(needs(plan, { origin: "remote_mcp", coverage: { level: "partial" } })).toBe(true);
    expect(needs(plan, { origin: "local_mcp", ...cal_only })).toBe(true);
    expect(needs(plan, { origin: "remote_mcp" })).toBe(false);

    const move: Intent = { kind: "move_block", blockUuid: "b", start: "2026-10-28T14:00" };
    const timed: Intent = { kind: "create_task", naturalText: "Call Sam tomorrow 3pm" };
    for (const intent of [move, timed]) {
      expect(needs(intent, cal_only)).toBe(true);
      expect(compile([intent], rows, cal_only).summary.at(-1)).toContain("may clash");
      expect(needs(intent, {})).toBe(false);
    }
    const untimed: Intent[] = [
      { kind: "complete_task", taskUuid: "a" },
      { kind: "delete_task", taskUuid: "a" },
      { kind: "delete_block", blockUuid: "b" },
      { kind: "create_task", naturalText: "Call Sam tomorrow" },
    ];
    for (const intent of untimed) expect(needs(intent, cal_only)).toBe(false);
  });
});

describe("habits", () => {
  const habits = [habit("a"), habit("b"), habit("c"), habit("old", { archived_at: 1 })];

  test("a pause adds a row per habit, or one for all of them", () => {
    const range = { start: "2026-11-01", end: "2026-11-07" };
    const some = compile(
      [{ kind: "pause_habit", habitUuids: ["a", "b", "a"], ...range, label: "Trip" }],
      { habits },
    );
    expect(some.changes.map((change) => change.kind === "insert" && change.after)).toEqual([
      { habit_uuid: "a", start_date: "2026-11-01", end_date: "2026-11-07", label: "Trip" },
      { habit_uuid: "b", start_date: "2026-11-01", end_date: "2026-11-07", label: "Trip" },
    ]);
    expect(some.requiredScopes).toEqual(["habits:write"]);
    const all = compile([{ kind: "pause_habit", ...range }], { habits });
    expect(all.changes).toMatchObject([{ table: "habit_pauses" }]);
    expect(all.changes[0]).not.toHaveProperty("after.habit_uuid");
  });

  test("a pause that ends before it starts is refused", () => {
    expect(() =>
      compile([{ kind: "pause_habit", start: "2026-11-07", end: "2026-11-01" }]),
    ).toThrow("The pause ends (2026-11-01) before it starts (2026-11-07).");
  });

  test("resuming one habit splits a pause on every habit", () => {
    const { changes, preconditions } = compile(
      [{ kind: "resume_habits", today: "2026-10-28", habitUuid: "a" }],
      {
        habits,
        habit_pauses: [
          pause("all", "2026-10-25", "2026-11-01", { label: "Trip" }),
          pause("skip-a", "2026-10-28", "2026-10-28", { habit_uuid: "a" }),
          pause("skip-b", "2026-10-28", "2026-10-28", { habit_uuid: "b" }),
          pause("future", "2026-11-05", "2026-11-06"),
        ],
      },
    );
    const rest = { start_date: "2026-10-28", end_date: "2026-11-01", label: "Trip" };
    expect(changes).toMatchObject([
      { kind: "insert", after: { habit_uuid: "b", ...rest } },
      { kind: "insert", after: { habit_uuid: "c", ...rest } },
      { kind: "update", uuid: "all", after: { end_date: "2026-10-27" } },
      { kind: "remove", uuid: "skip-a" },
    ]);
    expect(changes).toHaveLength(4);
    // The pauses it changes, and the three habits it is about.
    expect(preconditions.map((each) => each.expectedUpdatedAt).sort()).toEqual([
      30,
      30,
      30,
      40,
      40,
      null,
      null,
    ]);
  });

  test("resuming depends on every pause, and on every habit when it splits one", () => {
    const tables = (intent: Intent, pauses: SyncedRow<"habit_pauses">[]) =>
      compile([intent], { habits, habit_pauses: pauses }).collectionPreconditions.map((each) => [
        each.table,
        each.expected.length,
      ]);
    const all = pause("all", "2026-10-25", "2026-11-01");
    const own = pause("own", "2026-10-25", "2026-11-01", { habit_uuid: "a" });
    const resume: Intent = { kind: "resume_habits", today: "2026-10-28" };
    expect(tables(resume, [all])).toEqual([["habit_pauses", 1]]);
    expect(tables({ ...resume, habitUuid: "a" }, [own])).toEqual([["habit_pauses", 1]]);
    expect(tables({ ...resume, habitUuid: "a" }, [all, own])).toEqual([
      ["habit_pauses", 2],
      ["habits", 4],
    ]);
  });

  test("logging replaces the day's value, 0 clears it, and the same value is no change", () => {
    const entry: SyncedRow<"habit_entries"> = {
      uuid: "e",
      created_at: 1,
      updated_at: 5,
      habit_uuid: "a",
      date: "2026-10-28",
      value: 1,
      source: "manual",
    };
    const log = (value: number) =>
      compile([{ kind: "log_habit", habitUuid: "a", date: "2026-10-28", value }], {
        habits,
        habit_entries: [entry],
      }).changes.map((change) => change.kind);
    expect(log(1)).toEqual([]);
    expect(log(3)).toEqual(["insert", "remove"]);
    expect(log(0)).toEqual(["remove"]);
  });

  test("rejects unsupported recurrence rule combinations", () => {
    const badRules = [
      "FREQ=WEEKLY;BYDAY=1MO",
      "FREQ=DAILY;BYDAY=-1FR",
      "FREQ=WEEKLY;BYMONTHDAY=15",
      "FREQ=DAILY;BYSETPOS=-1",
      "FREQ=MONTHLY;WKST=SU",
      "FREQ=YEARLY;BYDAY=1MO",
      "FREQ=MONTHLY;BYSETPOS=-1",
    ];
    for (const recurrenceRule of badRules) {
      expect(() => compile([{ kind: "create_task", title: "Bad", recurrenceRule }])).toThrow(
        IntentError,
      );
    }
    // Valid combinations still compile cleanly.
    const goodRules = [
      "FREQ=DAILY;BYDAY=MO,WE,FR",
      "FREQ=WEEKLY;BYDAY=MO,FR;WKST=SU",
      "FREQ=MONTHLY;BYDAY=1MO",
      "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1",
      "FREQ=YEARLY;BYMONTH=11;BYDAY=4TH",
    ];
    for (const recurrenceRule of goodRules) {
      expect(
        compile([{ kind: "create_task", title: "Good", recurrenceRule }]).changes,
      ).toHaveLength(1);
    }
  });
});
