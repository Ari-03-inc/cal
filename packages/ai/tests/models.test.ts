import { describe, expect, test } from "bun:test";
import {
  type AiPreferences,
  DEFAULT_PREFERENCES,
  groupModelsForPicker,
  modelKey,
  normalizeEffort,
  resolveModelSelection,
  roleChoice,
  sameModelRef,
  searchModels,
} from "../src";
import { connection, model } from "./helpers";

const work = connection("work", { label: "Work key", accountLabel: "sam@example.com" });
const claude = connection("claude", { provider: "anthropic", label: "Claude" });
const connections = [work, claude];
const luna = model("work", "gpt-6-luna", { displayName: "GPT-6 Luna", sortOrder: 0 });
const astra = model("work", "gpt-6.3-astra", { displayName: "GPT-6.3 Astra", sortOrder: 1 });
const opus = model("claude", "claude-opus-5-6", {
  provider: "anthropic",
  displayName: "Claude Opus 5.6",
});
const models = [astra, luna, opus];
const state = (preferences: Partial<AiPreferences> = {}) => ({
  connections,
  models,
  preferences: { ...DEFAULT_PREFERENCES, ...preferences },
});

test("a model is named by its connection as well as its id", () => {
  const other = { connectionId: "home", modelId: "gpt-6-luna" };
  expect(sameModelRef(luna, { ...other, connectionId: "work" })).toBe(true);
  expect(sameModelRef(luna, other)).toBe(false);
  expect(modelKey(luna)).not.toBe(modelKey(other));
});

test("normalizeEffort drops levels the model doesn't take", () => {
  expect(normalizeEffort(astra, "high")).toBe("high");
  expect(normalizeEffort(astra, "ludicrous")).toBeUndefined();
  expect(normalizeEffort(astra, undefined)).toBeUndefined();
  expect(normalizeEffort(model("work", "gpt-9"), "high")).toBeUndefined();
});

describe("roleChoice", () => {
  const alone = { ...state(), connections: [work], models: [astra, luna] };
  const saved = (model: { connectionId: string; modelId: string }) => ({
    fast: { model, effort: "low" },
  });

  test("one account: what would run, and that nobody chose it", () => {
    expect(roleChoice(alone, "fast")).toEqual({ kind: "auto", ref: luna, model: luna });
    expect(roleChoice({ ...alone, models: [] }, "fast")).toEqual({ kind: "unavailable" });
  });

  test("two accounts: undecided, even with a favorite", () => {
    expect(roleChoice(state({ favorites: [opus] }), "fast")).toEqual({ kind: "undecided" });
  });

  test("a saved choice stays, its list or its account gone", () => {
    const { connectionId, modelId } = astra;
    const choice = { ref: { connectionId, modelId }, effort: "low" };
    const from = state({ defaults: saved(choice.ref) });
    expect(roleChoice(from, "fast")).toEqual({ kind: "saved", ...choice, model: astra });
    expect(roleChoice({ ...from, models: [] }, "fast")).toEqual({ kind: "saved", ...choice });
    // Gone from a list that is there: what runs instead, on the same account.
    const without = { ...from, models: [luna, opus] };
    expect(roleChoice(without, "fast")).toEqual({ kind: "fallback", ref: luna, model: luna });
    expect(resolveModelSelection(without, "fast")?.model).toBe(luna);
    // Nothing runs when all that is left is on its way out.
    const old = { ...from, models: [{ ...luna, deprecated: true }, opus] };
    expect(roleChoice(old, "fast")).toEqual({ kind: "saved", ...choice });
    expect(resolveModelSelection(old, "fast")).toBeUndefined();
    // Not even with one other account left to run on.
    const disconnected = { kind: "disconnected", ref: choice.ref } as const;
    expect(roleChoice({ ...from, connections: [claude] }, "fast")).toEqual(disconnected);
    const expired = { ...work, status: "expired" as const };
    expect(roleChoice({ ...from, connections: [expired] }, "fast")).toEqual(disconnected);
  });
});

describe("resolveModelSelection", () => {
  const smart = { model: astra, effort: "high" };

  test("uses the role's default and its effort", () => {
    expect(resolveModelSelection(state({ defaults: { smart } }), "smart")).toEqual({
      model: astra,
      effort: "high",
    });
  });

  test("a request's own model and effort win, and another model's effort isn't borrowed", () => {
    const from = state({ defaults: { smart } });
    expect(resolveModelSelection(from, "smart", { model: opus })).toEqual({ model: opus });
    expect(resolveModelSelection(from, "smart", { effort: "low" })).toEqual({
      model: astra,
      effort: "low",
    });
    expect(resolveModelSelection(from, "smart", { effort: "nope" })).toEqual({ model: astra });
  });

  test("a request's own model is never swapped for another", () => {
    const gone = { connectionId: "work", modelId: "gone" };
    expect(resolveModelSelection(state(), "smart", { model: gone })).toBeUndefined();
  });

  test("a default that is gone falls back within its connection only", () => {
    const gone = (connectionId: string) => ({
      defaults: { fast: { model: { connectionId, modelId: "gone" }, effort: "low" } },
      favorites: [opus],
    });
    expect(resolveModelSelection(state(gone("work")), "fast")).toEqual({ model: luna });
    expect(resolveModelSelection(state(gone("elsewhere")), "fast")).toBeUndefined();
  });

  test("without a default, one connection: the first favorite, then the first model", () => {
    const only = (preferences?: Partial<AiPreferences>) => ({
      ...state(preferences),
      connections: [work],
    });
    expect(resolveModelSelection(only({ favorites: [opus, astra] }), "fast")?.model).toBe(astra);
    expect(resolveModelSelection(only(), "fast")?.model).toBe(luna);
    expect(resolveModelSelection({ ...only(), models: [] }, "fast")).toBeUndefined();
  });

  test("without a default, several connections: the user has to choose who pays", () => {
    expect(resolveModelSelection(state(), "fast")).toBeUndefined();
    expect(resolveModelSelection(state({ favorites: [opus] }), "fast")).toBeUndefined();
  });

  test("a default on a removed connection doesn't move to the only one left", () => {
    const from = { ...state({ defaults: { smart }, favorites: [opus] }), connections: [claude] };
    expect(resolveModelSelection(from, "smart")).toBeUndefined();
    expect(resolveModelSelection(from, "smart", { model: opus })?.model).toBe(opus);
  });

  test("an expired connection runs nothing, and no other steps in", () => {
    const expired = [{ ...work, status: "expired" as const }, claude];
    const from = { ...state({ defaults: { fast: smart } }), connections: expired };
    expect(resolveModelSelection(from, "fast")).toBeUndefined();
    expect(resolveModelSelection({ ...state(), connections: expired }, "fast")).toBeUndefined();
    expect(resolveModelSelection(from, "fast", { model: luna })).toBeUndefined();
  });
});

describe("the picker", () => {
  const found = (query: string) =>
    searchModels(models, connections, query).map((each) => each.modelId);

  test("searches names, ids, providers and accounts", () => {
    expect(found("opus")).toEqual(["claude-opus-5-6"]);
    expect(found("GPT-6.3")).toEqual(["gpt-6.3-astra"]);
    expect(found("openai")).toEqual(["gpt-6.3-astra", "gpt-6-luna"]);
    expect(found("work key")).toEqual(["gpt-6.3-astra", "gpt-6-luna"]);
    expect(found("sam@example luna")).toEqual(["gpt-6-luna"]);
    expect(found("  ")).toHaveLength(3);
    expect(found("nothing")).toEqual([]);
  });

  const groups = (query?: string) =>
    groupModelsForPicker(
      models,
      connections,
      [opus, astra, opus, { connectionId: "gone", modelId: "x" }],
      query,
    ).map((group) => [
      group.kind === "favorites" ? "★" : group.connection.id,
      ...group.models.map((each) => each.modelId),
    ]);

  test("puts favorites first and nowhere else", () => {
    expect(groups()).toEqual([
      ["★", "claude-opus-5-6", "gpt-6.3-astra"],
      ["work", "gpt-6-luna"],
    ]);
  });

  test("filters favorites too, and keeps catalog order", () => {
    expect(groups("gpt")).toEqual([
      ["★", "gpt-6.3-astra"],
      ["work", "gpt-6-luna"],
    ]);
    expect(
      groupModelsForPicker(models, connections, [])[0]?.models.map((each) => each.modelId),
    ).toEqual(["gpt-6-luna", "gpt-6.3-astra"]);
  });
});
