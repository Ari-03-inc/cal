import { describe, expect, test } from "bun:test";
import type { McpScope } from "@cal/intents";
import { type CalendarView, handleMcpMessage, type ProposalView } from "../src";
import {
  ALL_SCOPES,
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
} from "./helpers";

/*
 * What a caller gets depends on what they may read, wherever it comes out; and what a remote
 * backend says about calendars is never taken at its word.
 */

const PRIVATE = /Taxes|Therapy|Work Calendar/;

function records() {
  const { task_uuid: _task, ...ofHabit } = block("h", "", "12:00", "13:00");
  const backend = new MemoryBackend({
    tasks: [task("a", { title: "Taxes", estimate_min: 60, deadline: "2026-10-30" })],
    habits: [habit("t", { title: "Therapy", kind: "measure" })],
    time_blocks: [block("b", "a", "10:00", "11:00"), { ...ofHabit, habit_uuid: "t" }],
    habit_entries: [
      {
        uuid: "e",
        created_at: 1,
        updated_at: 1,
        habit_uuid: "t",
        date: "2026-10-28",
        value: 73,
        source: "manual",
      },
    ],
  });
  backend.coverage = { level: "partial", missing: ["Work Calendar"] };
  return backend;
}
const readProposal = async (backend: MemoryBackend, id: string, scopes: readonly McpScope[]) => {
  const params = { uri: `cal://proposals/${id}` };
  const result = await ask<{ contents: { text: string }[] }>(backend, "resources/read", params, {
    scopes,
  });
  return JSON.parse(result.contents[0]?.text ?? "") as ProposalView;
};

describe("schedule access alone", () => {
  const seen = async (...scopes: McpScope[]) => {
    const range = { start: "2026-10-28", end: "2026-10-28" };
    const context = { scopes: ["schedule:read" as const, ...scopes] };
    const { blocks } = await call<{ blocks: object[] }>(records(), "get_schedule", range, context);
    return blocks;
  };
  const hidden = (uuid: string, start: string, end: string) => ({
    uuid,
    title: "Busy",
    start: la(start),
    end: la(end),
    minutes: 60,
  });

  test("get_schedule names only what the caller may read", async () => {
    const [taxes, therapy] = [hidden("b", "10:00", "11:00"), hidden("h", "12:00", "13:00")];
    expect(await seen()).toEqual([taxes, therapy]);
    expect(await seen("tasks:read")).toEqual([
      expect.objectContaining({ title: "Taxes", taskUuid: "a" }),
      therapy,
    ]);
    expect(await seen("habits:read")).toEqual([
      taxes,
      expect.objectContaining({ title: "Therapy", habitUuid: "t" }),
    ]);
  });

  test("block changes hide their owner everywhere, and only from those who can't read it", async () => {
    const intents = [
      { kind: "move_block", blockUuid: "b", start: "2026-10-28T14:00" },
      { kind: "delete_block", blockUuid: "h" },
    ];
    const args = { intents, idempotencyKey: "k" };
    const backend = records();
    const scopes: McpScope[] = ["proposals:create", "schedule:read"];
    // Made by someone who may see it all, then asked for by others.
    const full = await call<ProposalView>(backend, "propose_changes", args);
    expect(full.diff.map((entry) => entry.title)).toEqual(["Taxes", "Therapy"]);
    const views = async (extra: McpScope[]) => {
      const context = { scopes: [...scopes, ...extra] };
      return [
        await call<ProposalView>(records(), "propose_changes", args, context),
        await call<ProposalView>(backend, "propose_changes", args, context),
        await readProposal(backend, full.proposalId, context.scopes),
      ];
    };
    for (const view of await views([])) {
      expect(JSON.stringify(view)).not.toMatch(/Taxes|Therapy|taskUuid|habitUuid|reads/);
      expect(view.diff).toMatchObject([
        { action: "moved", title: "Busy", start: la("14:00"), from: { start: la("10:00") } },
        { action: "removed", title: "Busy", start: la("12:00") },
      ]);
      expect(view.summary.slice(0, 2)).toEqual([
        "Move a block from 2026-10-28 10:00-11:00 to 2026-10-28 14:00-15:00",
        "Remove a block 2026-10-28 12:00-13:00",
      ]);
    }
    for (const view of await views(["tasks:read"])) {
      expect(JSON.stringify(view)).not.toContain("Therapy");
      expect(view.diff[0]?.title).toBe("Taxes");
    }
    for (const view of await views(["habits:read"])) {
      expect(JSON.stringify(view)).not.toContain("Taxes");
      expect(view.diff[1]?.title).toBe("Therapy");
    }
  });
});

describe("write access alone", () => {
  const writes: [string, object, McpScope, McpScope][] = [
    ["upsert_task", { taskUuid: "a", priority: 1 }, "tasks:write", "tasks:read"],
    ["complete_task", { taskUuid: "a" }, "tasks:write", "tasks:read"],
    ["log_habit", { habitUuid: "t", value: 5 }, "habits:write", "habits:read"],
    ["pause_habit", { habitUuids: ["t"], end: "2026-10-30" }, "habits:write", "habits:read"],
  ];
  test.each(writes)("%s says what it did, not what was there", async (name, args, write, read) => {
    const backend = records();
    const keyed = { ...args, idempotencyKey: "k" };
    const minimal = await call(backend, name, keyed, { scopes: [write] });
    expect(minimal).toMatchObject({ status: "applied" });
    expect(minimal).not.toHaveProperty("summary");
    expect(JSON.stringify(minimal)).not.toMatch(/Taxes|Therapy|was 73/);
    // A retry is answered by what its own caller may read.
    expect(await call(backend, name, keyed, { scopes: [write] })).toEqual(minimal);
    const { summary } = await call(backend, name, keyed, { scopes: [write, read] });
    expect(JSON.stringify(summary)).toMatch(/Taxes|Therapy/);
  });

  test("calendar names need schedule:read", async () => {
    const intents = [{ kind: "update_task", taskUuid: "a", priority: 1 }];
    const args = { intents, idempotencyKey: "k" };
    const scopes: McpScope[] = ["proposals:create", "tasks:read"];
    const backend = records();
    const made = await call<ProposalView>(backend, "propose_changes", args, { scopes });
    const again = await call<ProposalView>(backend, "propose_changes", args, { scopes });
    for (const view of [made, again, await readProposal(backend, made.proposalId, scopes)]) {
      expect(view.coverage).toEqual({ level: "partial" });
      expect(JSON.stringify(view)).not.toContain("Work Calendar");
    }
    const allowed = await readProposal(backend, made.proposalId, [...scopes, "schedule:read"]);
    expect(allowed.coverage).toEqual({ level: "partial", missing: ["Work Calendar"] });
  });

  test("committing a plan that placed nothing doesn't name what is left", async () => {
    const backend = records();
    backend.coverage = { level: "full" };
    backend.rows.time_blocks.length = 0;
    backend.events = [{ start: la("00:00"), end: la("00:00", 31), busy: true }];
    const plan = { taskUuids: ["a"], horizonDays: 1 };
    const { proposalId, diff, unplaced, requiredScopes } = await call<ProposalView>(
      backend,
      "propose_schedule",
      plan,
    );
    expect([diff, requiredScopes]).toEqual([[], []]);
    expect(unplaced).toMatchObject([{ title: "Taxes" }]);
    const commit = (...scopes: McpScope[]) =>
      call(backend, "commit_proposal", { proposalId, idempotencyKey: "k" }, { scopes });
    for (const receipt of [await commit("proposals:create"), await commit("proposals:create")]) {
      expect(receipt).toMatchObject({ proposalId, status: "applied" });
      expect(receipt).not.toHaveProperty("summary");
      expect(JSON.stringify(receipt)).not.toMatch(PRIVATE);
    }
    const { summary } = await commit("proposals:create", "schedule:read", "tasks:read");
    expect(JSON.stringify(summary)).toContain("Taxes");
  });

  test("shared UUIDs across tasks and habits never leak titles across scopes", async () => {
    const backend = records();
    const [firstHabit] = backend.rows.habits;
    const [firstBlock] = backend.rows.time_blocks;
    if (!firstHabit || !firstBlock) throw new Error("Missing fixture rows");
    // Give the habit the exact same UUID as task "a" ("Taxes") and link a task block to "a".
    backend.rows.habits[0] = { ...firstHabit, uuid: "a", title: "SecretHabit" };
    backend.rows.time_blocks[0] = {
      ...firstBlock,
      uuid: "b-task",
      task_uuid: "a",
      habit_uuid: undefined,
    };
    const schedule = await call(
      backend,
      "get_schedule",
      { start: "2026-10-28", end: "2026-10-28" },
      { scopes: ["schedule:read", "tasks:read"] },
    );
    expect(JSON.stringify(schedule)).toContain("Taxes");
    expect(JSON.stringify(schedule)).not.toContain("SecretHabit");
    const preview = await call<ProposalView>(
      backend,
      "propose_changes",
      { intents: [{ kind: "move_block", blockUuid: "b-task", start: la("14:00") }] },
      { scopes: ["proposals:create", "schedule:read", "tasks:read"] },
    );
    expect(JSON.stringify(preview)).toContain("Taxes");
    expect(JSON.stringify(preview)).not.toContain("SecretHabit");
  });
});

describe("a remote backend that says too much", () => {
  function remote(calendar: CalendarView) {
    const backend = records();
    backend.origin = "remote_mcp";
    backend.rows.time_blocks.length = 0;
    backend.calendar = async () => ({ ...calendar, events: [...calendar.events] });
    backend.manageCalendarEvent = async (change) => {
      backend.eventChanges.push(change);
      return { eventId: "e" };
    };
    return backend;
  }
  const named = { id: "ek-1", title: "Oncologist", calendar: "Private", allDay: true };
  const full: CalendarView = {
    coverage: { level: "full" },
    events: [
      { ...named, start: la("09:00"), end: la("12:00"), busy: true },
      { ...named, start: la("15:00"), end: la("16:00"), busy: false },
    ],
  };

  test("can't write device calendars", async () => {
    const backend = remote(full);
    expect(await toolNames(backend)).not.toContain("manage_calendar_event");
    const args = { action: "delete", eventId: "ek-1" };
    const message = request("tools/call", { name: "manage_calendar_event", arguments: args });
    for (const context of [local, { scopes: ALL_SCOPES }])
      expect(await handleMcpMessage(serverFor(backend), message, context)).toMatchObject({
        error: { code: -32602 },
      });
    expect(backend.eventChanges).toEqual([]);
  });

  test("gives busy times without names, and never full coverage", async () => {
    const range = { start: "2026-10-28", end: "2026-10-28" };
    const result = await call(remote(full), "get_schedule", range);
    expect(result).toMatchObject({ coverage: { level: "partial" } });
    expect(result.events).toEqual([
      { start: la("09:00"), end: la("12:00"), allDay: false, busy: true },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/Oncologist|Private|ek-1/);
    // Without shared busy times there are no events at all.
    const blind = await call(
      remote({ ...full, coverage: { level: "cal_only" } }),
      "get_schedule",
      range,
    );
    expect(blind).toMatchObject({ coverage: { level: "cal_only" }, events: [] });
  });

  test("doesn't tell whether busy times are shared without schedule:read", async () => {
    const intents = [{ kind: "update_task", taskUuid: "a", priority: 1 }];
    const scopes: McpScope[] = ["proposals:create", "tasks:read"];
    for (const level of ["cal_only", "partial", "full"] as const) {
      const backend = remote({ ...full, coverage: { level, missing: ["Work Calendar"] } });
      const args = { intents, idempotencyKey: "k" };
      const made = await call<ProposalView>(backend, "propose_changes", args, { scopes });
      const again = await call<ProposalView>(backend, "propose_changes", args, { scopes });
      for (const view of [made, again, await readProposal(backend, made.proposalId, scopes)])
        expect(view.coverage).toEqual({ level: "cal_only" });
      const allowed = await readProposal(backend, made.proposalId, [...scopes, "schedule:read"]);
      expect(allowed.coverage.level).toBe(level === "cal_only" ? "cal_only" : "partial");
    }
  });

  test("isn't given the busy times a proposal overlaps to keep; the Mac is", async () => {
    const args = { intents: [{ kind: "move_block", blockUuid: "b", start: la("11:30") }] };
    const [elsewhere, mac] = [remote(full), remote(full)];
    mac.origin = "local_mcp";
    const clashes = async (backend: MemoryBackend) => {
      backend.rows.time_blocks.push(block("b", "a", "13:00", "14:00"));
      const { proposalId } = await call<ProposalView>(backend, "propose_changes", args);
      return backend.proposals.get(proposalId)?.clashes;
    };
    expect(await clashes(elsewhere)).toBeUndefined();
    expect(await clashes(mac)).toEqual([
      { start: Date.parse(la("09:00")), end: Date.parse(la("12:00")) },
    ]);
  });

  test("can't have a plan applied unless its gaps were accepted", async () => {
    const backend = remote(full);
    const plan = { taskUuids: ["a"], horizonDays: 1 };
    const view = await call<ProposalView>(backend, "propose_schedule", plan);
    const { proposalId } = view;
    expect(view).toMatchObject({
      coverage: { level: "partial" },
      requiresLocalFinalization: true,
    });
    // It still plans around the times it was given.
    expect(Date.parse(view.diff[0]?.start ?? "")).toBeGreaterThanOrEqual(Date.parse(la("12:00")));
    expect(await refusal(backend, "commit_proposal", { proposalId })).toMatchObject({
      code: "LOCAL_FINALIZATION_REQUIRED",
    });
    expect(
      await refusal(backend, "upsert_task", { naturalText: "Call tomorrow 3pm" }),
    ).toMatchObject({ code: "LOCAL_FINALIZATION_REQUIRED" });
    expect(backend.writes).toBe(0);
    const accepted = { proposalId, allowPartialCoverage: true };
    expect(await call(backend, "commit_proposal", accepted)).toMatchObject({ status: "applied" });
  });
});

describe("times", () => {
  test("a habit logged before 4am keeps its day when retried after", async () => {
    const backend = records();
    backend.now = Date.parse(la("03:59"));
    const args = { habitUuid: "t", value: 5, idempotencyKey: "k" };
    const first = await call(backend, "log_habit", args);
    expect(first.date).toBe("2026-10-27");
    backend.now = Date.parse(la("04:01"));
    expect(await call(backend, "log_habit", args)).toEqual(first);
    const { idempotencyKey: _key, ...fresh } = args;
    expect(await call(backend, "log_habit", fresh)).toMatchObject({ date: "2026-10-28" });
  });

  test("a proposal gives every time and day in one zone, the plan's", async () => {
    const backend = records();
    backend.coverage = { level: "full" };
    // 14:00 in Los Angeles is 06:00 the next day in Tokyo.
    const view = await call<ProposalView>(backend, "propose_changes", {
      intents: [
        { kind: "move_block", blockUuid: "h", start: la("14:00") },
        { kind: "update_task", taskUuid: "a", reminderAt: la("20:00") },
        { kind: "schedule_plan", taskUuids: ["a"], timeZone: "Asia/Tokyo" },
      ],
    });
    expect(view.reviewTimeZone).toBe("Asia/Tokyo");
    expect(view.diff.length).toBe(3);
    const times = view.diff.flatMap(({ start, end, from }) => [start, end, from?.start, from?.end]);
    for (const time of [view.createdAt, view.expiresAt, ...times])
      if (time) expect(time).toEndWith("+09:00");
    for (const { day, start } of view.diff) if (start) expect(day).toBe(start.slice(0, 10));
    expect(view.diff.find((entry) => entry.title === "Therapy")).toMatchObject({
      day: "2026-10-29",
      start: "2026-10-29T06:00:00+09:00",
      end: "2026-10-29T07:00:00+09:00",
      from: { start: "2026-10-29T04:00:00+09:00", end: "2026-10-29T05:00:00+09:00" },
      summary: 'Move "Therapy" from 2026-10-29 04:00-05:00 to 2026-10-29 06:00-07:00',
    });
    expect(view.diff.find((entry) => entry.kind === "to-do")?.details).toEqual([
      "Reminder: none → 2026-10-29T12:00:00+09:00",
    ]);
  });

  test("a cross-midnight block move includes the end date in its summary", async () => {
    const backend = records();
    backend.coverage = { level: "full" };
    const view = await call<ProposalView>(backend, "propose_changes", {
      intents: [
        {
          kind: "move_block",
          blockUuid: "h",
          start: "2026-10-29T15:00:00-07:00",
          end: "2026-10-30T16:00:00-07:00",
        },
      ],
    });
    expect(view.diff[0]?.summary).toContain("2026-10-29 15:00-2026-10-30 16:00");
  });

  test("without a zone of its own, or with several, it is the user's", async () => {
    const plan = { kind: "schedule_plan", taskUuids: ["a"] };
    const zones = (...timeZones: (string | undefined)[]) =>
      call<ProposalView>(records(), "propose_changes", {
        intents: timeZones.map((timeZone) => ({ ...plan, timeZone })),
      });
    expect((await zones(undefined)).reviewTimeZone).toBe("America/Los_Angeles");
    expect((await zones("Asia/Tokyo", "Asia/Tokyo")).reviewTimeZone).toBe("Asia/Tokyo");
    expect((await zones("Asia/Tokyo", "Europe/Paris")).reviewTimeZone).toBe("America/Los_Angeles");
  });
});
