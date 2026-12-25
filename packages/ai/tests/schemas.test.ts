import { describe, expect, test } from "bun:test";
import { type CalSnapshot, compileIntents, type Intent } from "@cal/intents";
import {
  AiError,
  aiIntentJsonSchema,
  containsKey,
  DEFAULT_PREFERENCES,
  emptyAiCache,
  looksLikeSecret,
  parseAiCache,
  parseAiConnections,
  parseAiPreferences,
  parseIntentOutput,
  parseQuickEntryIntentOutput,
  quickEntryIntentJsonSchema,
  redactSecrets,
  schemaComplexity,
  toAiErrorInfo,
} from "../src";
import { connection, model } from "./helpers";

describe("stored state", () => {
  test("anything unreadable goes back to off", () => {
    for (const damaged of [undefined, null, 7, "x", [], {}])
      expect(parseAiPreferences(damaged)).toEqual(DEFAULT_PREFERENCES);
    expect(
      parseAiPreferences({
        enabled: "yes",
        defaults: { fast: { model: 1 }, smart: { model: { connectionId: "c", modelId: "m" } } },
        favorites: [null, { connectionId: "c", modelId: "m" }],
        privacy: { includeEventTitles: true, includeEventNotes: 1 },
      }),
    ).toEqual({
      enabled: false,
      defaults: { smart: { model: { connectionId: "c", modelId: "m" } } },
      favorites: [{ connectionId: "c", modelId: "m" }],
      privacy: { includeEventTitles: true, includeEventNotes: false, shareAvailability: false },
    });
  });

  test("the cache is empty when damaged or from another version, and keeps good models", () => {
    const good = model("c", "gpt-6-luna");
    const cache = { ...emptyAiCache(), models: { c: [good] } };
    expect(parseAiCache(JSON.parse(JSON.stringify(cache)))).toEqual(cache);
    expect(parseAiCache({ ...cache, version: 0 })).toEqual(emptyAiCache());
    expect(parseAiCache({ ...cache, compatibility: 0 })).toEqual(emptyAiCache());
    expect(parseAiCache("x")).toEqual(emptyAiCache());
    expect(parseAiCache({ ...cache, models: { c: [good, { modelId: 1 }] } })).toEqual(cache);
    // A list that isn't one is missing, unlike an empty one.
    expect(parseAiCache({ ...cache, models: { c: "x", d: [] } }).models).toEqual({ d: [] });
  });

  test("connections drop keys that don't belong", () => {
    expect(parseAiConnections([{ ...connection("c"), apiKey: "secret" }, {}])).toEqual([
      connection("c"),
    ]);
  });
});

describe("intents", () => {
  test("nulls mean not given, and `clear` empties fields", () => {
    expect(
      parseIntentOutput({
        summary: "Moves it.",
        clarification: null,
        intents: [
          { kind: "create_task", title: "Call Sam", notes: null, estimateMin: 30, when: "inbox" },
          { kind: "update_task", taskUuid: "t", title: null, deadline: null, clear: ["deadline"] },
          { kind: "delete_block", blockUuid: "b" },
        ],
      }),
    ).toEqual({
      summary: "Moves it.",
      intents: [
        { kind: "create_task", title: "Call Sam", estimateMin: 30, when: "inbox" },
        { kind: "update_task", taskUuid: "t", deadline: null },
        { kind: "delete_block", blockUuid: "b" },
      ],
    });
  });

  test("refuses what isn't an intent", () => {
    const refused = (intent: unknown) => () =>
      parseIntentOutput({ summary: "", intents: [intent] });
    expect(refused({ kind: "drop_table" })).toThrow(AiError);
    expect(refused({ kind: "delete_task", taskUuid: "t", all: true })).toThrow(AiError);
    expect(() => parseIntentOutput("hello")).toThrow(AiError);
  });

  test.each([aiIntentJsonSchema(), quickEntryIntentJsonSchema()])(
    "the JSON Schema $name stays within what every provider accepts",
    ({ schema }) => {
      expect(schema).toMatchObject({
        type: "object",
        required: ["summary", "intents", "clarification"],
      });
      const walk = (node: unknown) => {
        if (Array.isArray(node)) return node.forEach(walk);
        if (typeof node !== "object" || node === null) return;
        for (const banned of ["oneOf", "$schema", "$ref", "minimum", "maximum", "pattern"])
          expect(node).not.toHaveProperty(banned);
        if ("properties" in node && "required" in node && "additionalProperties" in node) {
          expect(node.required).toEqual(Object.keys(node.properties ?? {}));
          expect(node.additionalProperties).toBe(false);
        } else expect(node).not.toHaveProperty("properties.kind");
        Object.values(node).forEach(walk);
      };
      walk(schema);
    },
  );

  test("Quick Entry's is small enough for Claude 5.5 and earlier to enforce", () => {
    const { schema } = quickEntryIntentJsonSchema();
    // Counted here on its own too, in case the counter is wrong.
    const written = JSON.stringify(schema).match(/"(type|anyOf|oneOf)":\[/g) ?? [];
    expect(written).toHaveLength(11);
    expect(schemaComplexity(schema)).toEqual({ unions: 11, optional: 0 });
    expect(schemaComplexity(aiIntentJsonSchema().schema).unions).toBeGreaterThan(16);
  });

  test("schemaComplexity counts fields, not names", () => {
    expect(
      schemaComplexity({
        type: "object",
        properties: {
          type: { type: "string" },
          anyOf: { type: ["string", "null"] },
          list: { type: "array", items: { oneOf: [{ type: "null" }, { type: "string" }] } },
        },
        required: ["type"],
      }),
    ).toEqual({ unions: 2, optional: 2 });
  });

  test("Quick Entry takes only what it asked for, however the answer came", () => {
    const answer = (...intents: object[]) => ({ summary: "", clarification: "", intents });
    const log: Intent = { kind: "log_habit", habitUuid: "h", date: "2026-10-28", value: 1 };
    const refused = [
      { kind: "resume_habits", today: "2026-10-28", habitUuid: null },
      {
        kind: "schedule_plan",
        taskUuids: null,
        scope: "today",
        horizonDays: null,
        earliestStart: null,
        latestEnd: null,
        frozenMin: null,
        protectManualBlocks: null,
        timeZone: null,
      },
      { kind: "delete_task", taskUuid: "t" },
      { kind: "delete_block", blockUuid: "b" },
      { kind: "complete_task", taskUuid: "t" },
      { kind: "update_task", taskUuid: "t", title: "x" },
      { kind: "create_project", title: "x" },
      { kind: "create_area", title: "x" },
    ];
    for (const intent of refused) {
      // Fine elsewhere, so it is the kind that is refused here, even among good ones.
      expect(parseIntentOutput(answer(intent)).intents).toHaveLength(1);
      for (const reply of [answer(intent), answer(log, intent)])
        expect(() => parseQuickEntryIntentOutput(reply)).toThrow(
          expect.objectContaining({ code: "invalid_output" }),
        );
    }
    expect(parseQuickEntryIntentOutput(answer(log)).intents).toEqual([log]);
    for (const reply of ["hello", null, answer({ ...log, extra: 1 }), { ...answer(log), more: 1 }])
      expect(() => parseQuickEntryIntentOutput(reply)).toThrow(AiError);
  });

  test("Quick Entry answers compile to a proposal", () => {
    // As a model held to the schema writes them: every key there.
    const task = {
      kind: "create_task",
      title: "",
      naturalText: "",
      notes: null,
      when: null,
      whenDate: null,
      deadline: null,
      estimateMin: null,
      priority: null,
      projectUuid: null,
      tags: null,
      reminderAt: null,
      recurrenceRule: null,
    };
    const answer = {
      summary: "Adds two to-dos, moves a block, logs water and pauses running.",
      clarification: "",
      intents: [
        { ...task, title: "Pay rent", whenDate: "2026-10-30", priority: 1, tags: ["home"] },
        { ...task, title: "Call Sam", naturalText: "Call Sam tomorrow 3pm ~45m" },
        { kind: "move_block", blockUuid: "b", start: "2026-10-28T14:00", end: "" },
        { kind: "log_habit", habitUuid: "water", date: "2026-10-28", value: 2 },
        { kind: "pause_habit", habitUuids: ["run"], start: "2026-11-01", end: "2026-11-03" },
      ],
    };
    // Each has exactly the keys its schema asks for.
    const schema = JSON.stringify(quickEntryIntentJsonSchema().schema);
    for (const intent of answer.intents)
      expect(schema).toContain(`"required":${JSON.stringify(Object.keys(intent))}`);

    const made = { created_at: 1, updated_at: 1 };
    const habit = { ...made, kind: "check", schedule: "fixed", display: "strip" } as const;
    const snapshot: CalSnapshot = {
      areas: [],
      projects: [],
      tasks: [{ ...made, uuid: "t", title: "Write", position: 0, when: "anytime" }],
      time_blocks: [
        {
          ...made,
          uuid: "b",
          task_uuid: "t",
          start_at: "2026-10-28T09:00:00Z",
          end_at: "2026-10-28T10:30:00Z",
          time_zone: "UTC",
          source: "manual",
        },
      ],
      habits: [
        { ...habit, uuid: "water", title: "Water", position: 0 },
        { ...habit, uuid: "run", title: "Run", position: 1 },
      ],
      habit_entries: [],
      habit_pauses: [],
    };
    const output = parseQuickEntryIntentOutput(answer);
    expect(output).toEqual(parseIntentOutput(answer));
    expect(output).not.toHaveProperty("clarification");
    const { changes } = compileIntents(snapshot, output.intents, {
      now: new Date("2026-10-28T08:00:00Z"),
      timeZone: "UTC",
      origin: "app",
      coverage: { level: "full" },
    });
    const after = (table: string) =>
      changes.flatMap((each) => (each.table === table && "after" in each ? [each.after] : []));
    expect(after("tasks")).toMatchObject([
      { title: "Pay rent", when: "date", when_date: "2026-10-30", priority: 1, tags: "home" },
      { title: "Call Sam", when: "date", when_date: "2026-10-29", estimate_min: 45 },
    ]);
    const starts = after("time_blocks").map(({ start_at, end_at }) =>
      [start_at, end_at].map((each) => new Date(String(each)).toISOString()),
    );
    expect(starts.sort()).toEqual([
      ["2026-10-28T14:00:00.000Z", "2026-10-28T15:30:00.000Z"],
      ["2026-10-29T15:00:00.000Z", "2026-10-29T15:45:00.000Z"],
    ]);
    expect(after("habit_entries")).toMatchObject([
      { habit_uuid: "water", date: "2026-10-28", value: 2 },
    ]);
    expect(after("habit_pauses")).toMatchObject([
      { habit_uuid: "run", start_date: "2026-11-01", end_date: "2026-11-03" },
    ]);
  });

  test("Quick Entry local validation rejects omitted required task fields", () => {
    const omitted = JSON.stringify({
      summary: "Add task",
      intents: [{ kind: "create_task", title: "Buy milk", naturalText: "" }],
      clarification: "",
    });
    expect(() => parseQuickEntryIntentOutput(omitted)).toThrow();
  });
});

describe("errors", () => {
  test("hide anything that looks like a key", () => {
    for (const secret of [
      "sk-proj-abcDEF123456",
      "sk-ant-api03-abc_DEF-123",
      "xai-abcdef123456",
      "AIzaSyA1234567890abcdef",
      "eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl",
    ]) {
      const error = new AiError("auth_invalid", `Incorrect API key provided: ${secret}.`);
      expect(error.message).not.toContain(secret);
      expect(JSON.stringify(toAiErrorInfo(error))).not.toContain(secret);
    }
    expect(redactSecrets("Authorization: Bearer abc.def-1")).not.toContain("abc.def");
    expect(redactSecrets('{"x-api-key":"plain123"}')).not.toContain("plain123");
    expect(redactSecrets("GET /models?key=plain123&a=1")).toBe("GET /models?key=[redacted]&a=1");
    expect(redactSecrets("odd-shaped is wrong", "odd-shaped")).toBe("[redacted] is wrong");
    expect(redactSecrets("The task-list model is fine")).toBe("The task-list model is fine");
  });

  test("a key is found however it is written, and names aren't keys", () => {
    const key = "Zq9-unusual.key";
    for (const text of [
      key,
      `Work (${key})`,
      "zq9-UNUSUAL.KEY",
      "Zq9-unu sual\n.key",
      "Zq9-\u200bunusual.key",
    ])
      expect(containsKey(text, key)).toBe(true);
    expect(containsKey("Zq9 work", key)).toBe(false);
    for (const text of ["sk-ant-api03-abcdef", "my AIzaSyA1234567890", "xai-abcdef123"])
      expect(looksLikeSecret(text)).toBe(true);
    for (const text of ["Work", "Help desk-2", "Task-list key", "xAI Grok"])
      expect(looksLikeSecret(text)).toBe(false);
  });

  test("an unknown error tells nothing but that it happened", () => {
    expect(toAiErrorInfo(new Error("token hunter2"))).toEqual({
      code: "provider_error",
      message: "The provider had a problem with this request.",
    });
    expect(toAiErrorInfo(new AiError("network", undefined, { cause: "hunter2" }))).toEqual({
      code: "network",
      message: "Couldn't reach the provider.",
    });
  });
});
