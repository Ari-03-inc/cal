import { describe, expect, test } from "bun:test";
import type { McpScope } from "@cal/intents";
import { handleMcpMessage, type McpContext, type ProposalView } from "../src";
import {
  ask,
  block,
  call,
  habit,
  la,
  local,
  MemoryBackend,
  refusal,
  request,
  serverFor,
  task,
  toolNames,
  zone,
} from "./helpers";

const propose = (backend: MemoryBackend, args: object = {}) =>
  call<ProposalView>(backend, "propose_schedule", { taskUuids: ["a"], ...args });

async function errorOf(backend: MemoryBackend, name: string, args: object, context: McpContext) {
  const message = request("tools/call", { name, arguments: args });
  const response = await handleMcpMessage(serverFor(backend), message, context);
  return response && "error" in response ? response.error : undefined;
}

describe("reading", () => {
  test("get_schedule gives blocks, events, coverage and free time in the user's zone", async () => {
    const backend = new MemoryBackend({
      tasks: [task("a", { title: "Write" })],
      time_blocks: [block("b", "a", "10:00", "11:00")],
    });
    backend.events = [
      { id: "e", title: "Standup", start: la("10:30"), end: la("12:00"), busy: true },
      { title: "Birthday", start: la("00:00"), end: la("00:00", 29), allDay: true, busy: false },
    ];
    const result = await call(backend, "get_schedule", { start: "2026-10-28", end: "2026-10-28" });
    expect(result).toMatchObject({
      start: la("00:00"),
      end: la("00:00", 29),
      timeZone: zone,
      coverage: { level: "full" },
      blocks: [{ uuid: "b", title: "Write", start: la("10:00"), end: la("11:00"), minutes: 60 }],
      events: [{ title: "Birthday", allDay: true }, { title: "Standup" }],
      freeBusy: {
        busy: [{ start: la("10:00"), end: la("12:00") }],
        days: [
          {
            day: "2026-10-28",
            workingMin: 540,
            busyMin: 120,
            freeMin: 420,
            free: [
              { start: la("09:00"), end: la("10:00") },
              { start: la("12:00"), end: la("18:00") },
            ],
          },
        ],
      },
    });
    const elsewhere = await call(backend, "get_schedule", {
      start: "2026-10-28T17:00:00Z",
      end: "2026-10-28T18:00:00Z",
      timeZone: "UTC",
    });
    expect(elsewhere).toMatchObject({ start: "2026-10-28T17:00:00+00:00", timeZone: "UTC" });
    const bad = (args: object) => refusal(backend, "get_schedule", args);
    expect(await bad({ start: "2026-10-28", end: "2026-12-28" })).toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(await bad({ start: "2026-02-30", end: "2026-03-01" })).toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(await bad({ start: "2026-10-28", end: "2026-10-28", timeZone: "Mars" })).toMatchObject({
      code: "INVALID_INPUT",
    });
  });

  test("list_tasks filters, counts and stops at its limit", async () => {
    const backend = new MemoryBackend({
      areas: [{ uuid: "home", created_at: 1, updated_at: 1, title: "Home", position: 0 }],
      projects: [
        { uuid: "p", created_at: 1, updated_at: 1, title: "Move", position: 0, area_uuid: "home" },
      ],
      tasks: [
        task("today", { when: "date", when_date: "2026-10-28", tags: "Deep,phone" }),
        task("late", { when: "someday", deadline: "2026-10-27", position: 1 }),
        task("later", { when: "date", when_date: "2026-11-02", project_uuid: "p", position: 2 }),
        task("done", { when: "inbox", completed_at: 5, position: 3 }),
      ],
    });
    const list = async (args: object) => {
      const { tasks, ...rest } = await call<{ tasks: { uuid: string }[]; total: number }>(
        backend,
        "list_tasks",
        args,
      );
      return { uuids: tasks.map((each) => each.uuid), ...rest };
    };
    expect((await list({ list: "today" })).uuids).toEqual(["today", "late"]);
    expect((await list({ list: "upcoming" })).uuids).toEqual(["later"]);
    expect((await list({ tag: "deep" })).uuids).toEqual(["today"]);
    expect((await list({ projectUuid: "p" })).uuids).toEqual(["later"]);
    expect((await list({ areaUuid: "home" })).uuids).toEqual(["later"]);
    expect((await list({ list: "inbox" })).uuids).toEqual([]);
    expect((await list({ list: "inbox", includeCompleted: true })).uuids).toEqual(["done"]);
    expect(await list({ limit: 1 })).toMatchObject({ uuids: ["today"], total: 3, truncated: true });
    expect(await refusal(backend, "list_tasks", { limit: 201 })).toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(await refusal(backend, "list_tasks", { lisst: "today" })).toMatchObject({
      code: "INVALID_INPUT",
    });
  });

  test("list_habits works out streaks and pauses on the user's habit day", async () => {
    const entry = (date: string) => ({
      uuid: date,
      created_at: 1,
      updated_at: 1,
      habit_uuid: "run",
      date,
      value: 1,
      source: "manual" as const,
    });
    const backend = new MemoryBackend({
      habits: [habit("run"), habit("read", { position: 1 }), habit("old", { archived_at: 1 })],
      habit_entries: ["2026-10-25", "2026-10-26", "2026-10-27"].map(entry),
      habit_pauses: [
        {
          uuid: "x",
          created_at: 1,
          updated_at: 1,
          habit_uuid: "read",
          start_date: "2026-10-27",
          end_date: "2026-10-30",
          label: "Trip",
        },
      ],
    });
    // 1am still belongs to the day before.
    backend.now = Date.parse(la("01:00"));
    expect(await call(backend, "list_habits")).toMatchObject({
      today: "2026-10-27",
      habits: [
        { uuid: "run", streak: { count: 3, label: "3d" }, today: { status: "done", done: true } },
        {
          uuid: "read",
          today: { status: "paused" },
          activePauses: [{ start: "2026-10-27", end: "2026-10-30", label: "Trip" }],
        },
      ],
    });
    const all = await call<{ habits: object[] }>(backend, "list_habits", { includeArchived: true });
    expect(all.habits).toHaveLength(3);
  });

  test("list_projects_and_areas counts open to-dos", async () => {
    const stamps = { created_at: 1, updated_at: 1, position: 0 };
    const backend = new MemoryBackend({
      areas: [
        { uuid: "w", title: "Work", ...stamps },
        { uuid: "gone", title: "Old", archived_at: 1, ...stamps },
      ],
      projects: [
        { uuid: "p", title: "Launch", area_uuid: "w", ...stamps },
        { uuid: "q", title: "Shipped", completed_at: 1, ...stamps },
      ],
      tasks: [
        task("a", { project_uuid: "p" }),
        task("b", { area_uuid: "w" }),
        task("c", { project_uuid: "p", completed_at: 1 }),
      ],
    });
    expect(await call(backend, "list_projects_and_areas")).toEqual({
      areas: [{ uuid: "w", title: "Work", openTasks: 2 }],
      projects: [{ uuid: "p", title: "Launch", areaUuid: "w", openTasks: 1 }],
    });
  });
});

describe("proposals", () => {
  const planned = () =>
    new MemoryBackend({
      tasks: [task("a", { title: "Write", estimate_min: 60 })],
    });

  test("a schedule is proposed without writing, then committed once", async () => {
    const backend = planned();
    backend.events = [{ start: la("09:00"), end: la("10:00"), busy: true }];
    const proposal = await propose(backend, { horizonDays: 1 });
    expect(backend.writes).toBe(0);
    expect(proposal).toMatchObject({
      status: "pending",
      coverage: { level: "full" },
      requiresLocalFinalization: false,
      requiredScopes: ["schedule:write"],
      expiresAt: la("08:15"),
      diff: [{ action: "added", kind: "block", title: "Write", day: "2026-10-28" }],
    });
    expect(proposal.proposalId).toMatch(/^prop_[0-9a-f]{32}$/);
    expect(Date.parse(proposal.diff[0]?.start ?? "")).toBeGreaterThanOrEqual(
      Date.parse(la("10:00")),
    );
    expect(proposal.diff[0]?.reason).toBeTruthy();

    const { proposalId } = proposal;
    expect(await call(backend, "commit_proposal", { proposalId })).toMatchObject({
      status: "applied",
      appliedAt: la("08:00"),
    });
    expect(backend.rows.time_blocks).toHaveLength(1);
    expect(await refusal(backend, "commit_proposal", { proposalId })).toMatchObject({
      code: "PROPOSAL_ALREADY_APPLIED",
    });
    expect(backend.writes).toBe(1);
  });

  test("the result links the preview and hides how it will be checked", async () => {
    const backend = planned();
    const result = await ask<Record<string, unknown>>(backend, "tools/call", {
      name: "propose_schedule",
      arguments: { taskUuids: ["a"], idempotencyKey: "secret-key" },
    });
    expect(result._meta).toEqual({ ui: { resourceUri: "ui://cal/schedule-preview" } });
    expect(JSON.stringify(result)).not.toMatch(/precondition|fingerprint|requestHash|secret-key/i);
  });

  test("a commit is refused once stale or expired", async () => {
    const backend = planned();
    const stale = await propose(backend);
    backend.rows.tasks[0] = task("a", { title: "Write", estimate_min: 90 });
    expect(
      await refusal(backend, "commit_proposal", { proposalId: stale.proposalId }),
    ).toMatchObject({ code: "PROPOSAL_STALE" });

    const old = await propose(backend);
    backend.now += 15 * 60_000;
    expect(await refusal(backend, "commit_proposal", { proposalId: old.proposalId })).toMatchObject(
      { code: "PROPOSAL_EXPIRED" },
    );
    expect(await refusal(backend, "commit_proposal", { proposalId: "prop_none" })).toMatchObject({
      code: "PROPOSAL_NOT_FOUND",
    });
    expect(backend.writes).toBe(0);
  });

  test("a plan made without every calendar must be finished on the Mac, or accepted", async () => {
    const backend = planned();
    backend.origin = "remote_mcp";
    backend.coverage = { level: "cal_only", missing: ["Apple Calendar"] };
    const { proposalId, ...proposal } = await propose(backend);
    const deepLink = `dev.aritra.cal://proposal/${proposalId}`;
    expect(proposal).toMatchObject({ requiresLocalFinalization: true, deepLink });
    expect(await refusal(backend, "commit_proposal", { proposalId })).toMatchObject({
      code: "LOCAL_FINALIZATION_REQUIRED",
      deepLink,
    });
    expect(backend.writes).toBe(0);
    const accepted = { proposalId, allowPartialCoverage: true };
    expect(await call(backend, "commit_proposal", accepted)).toMatchObject({ status: "applied" });
    expect(backend.writes).toBe(1);
  });

  test("one made on the Mac offers no link, but says what would help", async () => {
    const backend = planned();
    backend.coverage = { level: "cal_only" };
    const { proposalId, ...proposal } = await propose(backend);
    expect(proposal).toMatchObject({ requiresLocalFinalization: true });
    expect(proposal).not.toHaveProperty("deepLink");
    const refused = await refusal(backend, "commit_proposal", { proposalId });
    expect(refused).toMatchObject({
      code: "LOCAL_FINALIZATION_REQUIRED",
      message: expect.stringContaining("grant Calendar access"),
    });
    expect(refused).not.toHaveProperty("deepLink");
    expect(backend.writes).toBe(0);
  });

  test("a commit retried with its key gives the first answer", async () => {
    const backend = planned();
    const { proposalId } = await propose(backend);
    const args = { proposalId, idempotencyKey: "k" };
    const first = await call(backend, "commit_proposal", args);
    backend.now += 3_600_000;
    expect(await call(backend, "commit_proposal", args)).toEqual(first);
    expect(backend.writes).toBe(1);
    expect(
      await refusal(backend, "commit_proposal", { proposalId, idempotencyKey: "other" }),
    ).toMatchObject({ code: "PROPOSAL_ALREADY_APPLIED" });
  });

  test("proposing again with a key gives the same proposal, unless the request differs", async () => {
    const backend = planned();
    const first = await propose(backend, { idempotencyKey: "k" });
    expect(await propose(backend, { idempotencyKey: "k" })).toEqual(first);
    const other = { taskUuids: ["a"], horizonDays: 3, idempotencyKey: "k" };
    expect(await refusal(backend, "propose_schedule", other)).toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    // One that can no longer be applied doesn't hold on to its key.
    backend.rows.tasks[0] = task("a", { estimate_min: 90 });
    await refusal(backend, "commit_proposal", { proposalId: first.proposalId });
    expect((await propose(backend, { idempotencyKey: "k" })).proposalId).not.toBe(first.proposalId);
  });

  test("propose_changes shows what each change does", async () => {
    const backend = new MemoryBackend({
      tasks: [task("a", { title: "Write", deadline: "2026-10-30" })],
      time_blocks: [block("b", "a", "10:00", "11:00")],
      habits: [habit("run", { title: "Run" })],
    });
    const proposal = await call<ProposalView>(backend, "propose_changes", {
      intents: [
        { kind: "create_project", tempId: "p", title: "Launch" },
        { kind: "update_task", taskUuid: "a", projectUuid: "p", deadline: "2026-11-02" },
        { kind: "move_block", blockUuid: "b", start: "2026-10-28T14:00" },
        { kind: "log_habit", habitUuid: "run", date: "2026-10-28" },
      ],
    });
    expect(backend.writes).toBe(0);
    expect(proposal.requiredScopes).toEqual(["habits:write", "schedule:write", "tasks:write"]);
    expect(proposal.diff).toMatchObject([
      { action: "added", kind: "project", title: "Launch" },
      { action: "added", kind: "habit log", title: "Run", day: "2026-10-28" },
      {
        action: "changed",
        kind: "to-do",
        title: "Write",
        details: ["Deadline: 2026-10-30 → 2026-11-02", "Project: none → Launch"],
      },
      {
        action: "moved",
        kind: "block",
        title: "Write",
        start: la("14:00"),
        end: la("15:00"),
        from: { start: la("10:00"), end: la("11:00") },
      },
    ]);
    expect(
      await refusal(backend, "propose_changes", { intents: [{ kind: "drop_table" }] }),
    ).toMatchObject({ code: "INVALID_INPUT" });
    expect(
      await refusal(backend, "propose_changes", {
        intents: [{ kind: "complete_task", taskUuid: "none" }],
      }),
    ).toMatchObject({ code: "INVALID_INPUT", message: 'There is no to-do "none".' });
  });

  test("a commit needs every scope of the proposal", async () => {
    const backend = new MemoryBackend({ tasks: [task("a")], habits: [habit("run")] });
    const { proposalId } = await call<ProposalView>(backend, "propose_changes", {
      intents: [
        { kind: "complete_task", taskUuid: "a" },
        { kind: "log_habit", habitUuid: "run", date: "2026-10-28" },
      ],
    });
    const scopes: McpScope[] = ["proposals:create", "tasks:write"];
    const error = await errorOf(backend, "commit_proposal", { proposalId }, { scopes });
    expect(error?.data).toMatchObject({
      requiredScopes: ["proposals:create", "habits:write", "tasks:write"],
      missingScopes: ["habits:write"],
    });
    expect(backend.writes).toBe(0);
    const all: McpContext = { scopes: [...scopes, "habits:write"] };
    await call(backend, "commit_proposal", { proposalId }, all);
    expect(backend.writes).toBe(2);
  });

  test("a preview needs to be allowed to see what it shows", async () => {
    const backend = planned();
    const intents = [{ kind: "delete_task", taskUuid: "a" }];
    const context: McpContext = { scopes: ["proposals:create", "tasks:read"] };
    expect((await errorOf(backend, "propose_changes", { intents }, context))?.data).toMatchObject({
      missingScopes: ["schedule:read"],
    });
  });

  test("a plan names to-dos, so it needs tasks:read", async () => {
    const backend = planned();
    const scopes: McpScope[] = ["proposals:create", "schedule:read"];
    const intents = [{ kind: "schedule_plan", taskUuids: ["a"] }];
    for (const [name, args] of [
      ["propose_schedule", { taskUuids: ["a"] }],
      ["propose_changes", { intents }],
    ] as const) {
      expect((await errorOf(backend, name, args, { scopes }))?.data).toMatchObject({
        requiredScopes: ["proposals:create", "schedule:read", "tasks:read"],
        missingScopes: ["tasks:read"],
      });
      expect(backend.proposals.size).toBe(0);
      await call(backend, name, args, { scopes: [...scopes, "tasks:read"] });
      backend.proposals.clear();
    }
  });
});

describe("small writes", () => {
  test("upsert_task adds once per key, then edits", async () => {
    const backend = new MemoryBackend();
    const args = { naturalText: "Call Sam tomorrow ~30m #phone", idempotencyKey: "k" };
    const added = await call<{ taskUuid: string }>(backend, "upsert_task", args);
    expect(await call<object>(backend, "upsert_task", args)).toEqual(added);
    expect(backend.rows.tasks).toMatchObject([
      { uuid: added.taskUuid, title: "Call Sam", when_date: "2026-10-29", tags: "phone" },
    ]);
    const edit = { taskUuid: added.taskUuid, title: "Call Samira", estimateMin: null };
    expect(await call(backend, "upsert_task", edit)).toMatchObject({ created: false });
    expect(backend.rows.tasks[0]).toMatchObject({ title: "Call Samira", tags: "phone" });
    expect(backend.rows.tasks[0]).not.toHaveProperty("estimate_min");
    expect(await refusal(backend, "upsert_task", {})).toMatchObject({ code: "INVALID_INPUT" });
  });

  test("a to-do with a time needs the schedule scope, and the same care as a plan", async () => {
    const backend = new MemoryBackend();
    const args = { naturalText: "Call Sam tomorrow 3pm" };
    const context: McpContext = { scopes: ["tasks:write"] };
    expect((await errorOf(backend, "upsert_task", args, context))?.data).toMatchObject({
      missingScopes: ["schedule:write"],
    });
    expect(backend.proposals.size).toBe(0);
    backend.coverage = { level: "cal_only" };
    const refused = await refusal(backend, "upsert_task", args);
    expect(refused).toMatchObject({ code: "LOCAL_FINALIZATION_REQUIRED" });
    expect(backend.writes).toBe(0);
    const { proposalId } = refused;
    await call(backend, "commit_proposal", { proposalId, allowPartialCoverage: true });
    expect(backend.rows.time_blocks).toMatchObject([{ start_at: la("15:00", 29) }]);
  });

  test("a retry with a key is refused too without the write scopes", async () => {
    const backend = new MemoryBackend();
    const args = { naturalText: "Call Sam tomorrow 3pm", idempotencyKey: "k" };
    await call(backend, "upsert_task", args);
    const error = await errorOf(backend, "upsert_task", args, { scopes: ["tasks:write"] });
    expect(error?.data).toMatchObject({ missingScopes: ["schedule:write"] });
    expect(backend.proposals.size).toBe(1);
  });

  test("complete_task completes, reopens, and survives a retry", async () => {
    const backend = new MemoryBackend({ tasks: [task("a")] });
    const args = { taskUuid: "a", idempotencyKey: "k" };
    const first = await call(backend, "complete_task", args);
    expect(backend.rows.tasks[0]?.completed_at).toBe(backend.now);
    await call(backend, "complete_task", { taskUuid: "a", done: false });
    expect(backend.rows.tasks[0]?.completed_at).toBeUndefined();
    // The retry is late: it repeats its answer, not the change, even with the to-do gone.
    backend.rows.tasks.length = 0;
    expect(await call(backend, "complete_task", args)).toEqual(first);
  });

  test("log_habit defaults to one, today, and 0 clears", async () => {
    const backend = new MemoryBackend({ habits: [habit("run")] });
    expect(await call(backend, "log_habit", { habitUuid: "run" })).toMatchObject({
      date: "2026-10-28",
      value: 1,
    });
    expect(backend.rows.habit_entries).toMatchObject([{ date: "2026-10-28", value: 1 }]);
    await call(backend, "log_habit", { habitUuid: "run", value: 0 });
    expect(backend.rows.habit_entries).toEqual([]);
    await call(backend, "log_habit", { habitUuid: "run", date: "2026-10-26", value: 3 });
    expect(backend.rows.habit_entries).toMatchObject([{ date: "2026-10-26", value: 3 }]);
  });

  test("pause_habit pauses some or all habits, and resumes them", async () => {
    const backend = new MemoryBackend({ habits: [habit("run"), habit("read")] });
    await call(backend, "pause_habit", { habitUuids: ["run"], end: "2026-10-30", label: "Knee" });
    expect(backend.rows.habit_pauses).toMatchObject([
      { habit_uuid: "run", start_date: "2026-10-28", end_date: "2026-10-30", label: "Knee" },
    ]);
    await call(backend, "pause_habit", { action: "resume", habitUuids: ["run"] });
    expect(backend.rows.habit_pauses).toEqual([]);
    await call(backend, "pause_habit", { start: "2026-10-28", end: "2026-10-30" });
    expect(backend.rows.habit_pauses[0]).not.toHaveProperty("habit_uuid");
    await call(backend, "pause_habit", { action: "resume" });
    expect(backend.rows.habit_pauses).toEqual([]);
    // Nobody should pause everything by naming nothing.
    for (const args of [{ habitUuids: [], end: "2026-10-30" }, {}])
      expect(await refusal(backend, "pause_habit", args)).toMatchObject({ code: "INVALID_INPUT" });
  });
});

describe("manage_calendar_event", () => {
  test("is offered only where events can be written", async () => {
    const backend = new MemoryBackend();
    expect(await toolNames(backend)).not.toContain("manage_calendar_event");
    const hidden = await errorOf(backend, "manage_calendar_event", { action: "delete" }, local);
    expect(hidden?.code).toBe(-32602);
    backend.manageCalendarEvent = async (change) => {
      backend.eventChanges.push(change);
      return { eventId: "e1" };
    };
    expect(await toolNames(backend)).toContain("manage_calendar_event");
    const scopes: McpScope[] = ["schedule:read"];
    const denied = await errorOf(
      backend,
      "manage_calendar_event",
      { action: "delete" },
      { scopes },
    );
    expect(denied?.data).toMatchObject({ missingScopes: ["schedule:write"] });

    const run = (args: object) => call(backend, "manage_calendar_event", args);
    await run({ action: "create", title: "Offsite", start: "2026-10-29", end: "2026-10-30" });
    await run({ action: "update", eventId: "e1", title: "Retreat" });
    await run({ action: "delete", eventId: "e1", span: "all" });
    expect(backend.eventChanges).toEqual([
      {
        action: "create",
        event: { title: "Offsite", start: la("00:00", 29), end: la("00:00", 31), allDay: true },
      },
      { action: "update", eventId: "e1", span: "this", event: { title: "Retreat" } },
      { action: "delete", eventId: "e1", span: "all" },
    ]);
    for (const args of [
      { action: "create", title: "No times" },
      { action: "delete" },
      { action: "create", title: "Mixed", start: "2026-10-29", end: la("10:00", 30) },
      { action: "create", title: "Backwards", start: la("11:00"), end: la("10:00") },
    ])
      expect(await refusal(backend, "manage_calendar_event", args)).toMatchObject({
        code: "INVALID_INPUT",
      });
  });
});
