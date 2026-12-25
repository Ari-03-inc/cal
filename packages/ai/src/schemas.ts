import type { Intent } from "@cal/intents";
import { z } from "zod";
import { COMPATIBILITY_VERSION } from "./catalog";
import { AiError } from "./errors";
import type {
  AiConnectionPublic,
  AiPreferences,
  AiPrivacyPrefs,
  CatalogModel,
  ModelRef,
} from "./types";

/*
 * Checks on what comes back from outside the code: files written by another version of Cal
 * (or damaged), and replies from a model.
 */

const provider = z.enum(["openai", "anthropic", "gemini", "xai", "chatgpt", "claude_agent"]);
const authKind = z.enum(["api_key", "chatgpt_plan", "claude_agent"]);
const id = z.string().min(1);

const modelRefSchema: z.ZodType<ModelRef> = z.object({ connectionId: id, modelId: id });
const roleSchema = z.object({ model: modelRefSchema, effort: z.string().optional() });

export const DEFAULT_PRIVACY: AiPrivacyPrefs = {
  includeEventTitles: false,
  includeEventNotes: false,
  shareAvailability: false,
};
export const DEFAULT_PREFERENCES: AiPreferences = {
  enabled: false,
  defaults: {},
  favorites: [],
  privacy: DEFAULT_PRIVACY,
};

// The items of a stored list that are still readable.
const readable = <T>(item: z.ZodType<T>) =>
  z
    .array(z.unknown())
    .catch([])
    .transform((items) =>
      items.flatMap((each) => {
        const parsed = item.safeParse(each);
        return parsed.success ? [parsed.data] : [];
      }),
    );

const off = z.boolean().catch(false);
const privacySchema = z.object({
  includeEventTitles: off,
  includeEventNotes: off,
  shareAvailability: off,
});

// Never fails: whatever can't be read goes back to its default, which is off.
export const aiPreferencesSchema = z
  .object({
    enabled: off,
    defaults: z
      .object({
        fast: roleSchema.optional().catch(undefined),
        smart: roleSchema.optional().catch(undefined),
      })
      .catch({}),
    favorites: readable(modelRefSchema),
    privacy: privacySchema.catch(DEFAULT_PRIVACY),
  })
  .catch({ ...DEFAULT_PREFERENCES, favorites: [] });

export const parseAiPreferences = (value: unknown): AiPreferences =>
  aiPreferencesSchema.parse(value);

const errorSchema = z.object({
  code: z.enum([
    "auth_invalid",
    "quota_exceeded",
    "rate_limited",
    "model_not_found",
    "model_unsupported",
    "network",
    "timeout",
    "cancelled",
    "invalid_output",
    "vault_unavailable",
    "disabled",
    "provider_error",
  ]),
  message: z.string(),
  retryAfterMs: z.number().optional(),
  status: z.number().optional(),
  connectionId: z.string().optional(),
  modelId: z.string().optional(),
});

// Unknown keys are dropped, so nothing else can ride along in a stored connection.
export const aiConnectionSchema: z.ZodType<AiConnectionPublic> = z.object({
  id,
  provider,
  authKind,
  label: z.string(),
  accountLabel: z.string().optional(),
  claude: z
    .object({
      email: z.string(),
      organization: z.string().optional(),
      subscriptionType: z.string(),
      tokenSource: z.string().optional(),
      apiProvider: z.string(),
    })
    .optional()
    .catch(undefined),
  keyHint: z.string().optional(),
  status: z.enum(["ready", "error", "expired", "disconnected"]),
  lastError: errorSchema.optional().catch(undefined),
  lastRefreshedAt: z.number().optional(),
  modelCount: z.number(),
  createdAt: z.number(),
});

export const parseAiConnections = (value: unknown): AiConnectionPublic[] =>
  readable(aiConnectionSchema).parse(value);

const catalogModelSchema: z.ZodType<CatalogModel> = z.object({
  connectionId: id,
  provider,
  authKind,
  modelId: id,
  resolvedModelId: z.string().optional(),
  displayName: z.string(),
  description: z.string().optional(),
  capabilities: z.object({
    streaming: z.boolean(),
    structuredOutputs: z.boolean(),
    effortLevels: z.array(z.string()),
    defaultEffort: z.string().optional(),
    contextWindow: z.number().optional(),
    maxOutputTokens: z.number().optional(),
    adaptiveThinking: z.boolean().optional(),
    verified: z.boolean(),
  }),
  sortOrder: z.number(),
  deprecated: z.boolean().optional(),
});

const AI_CACHE_VERSION = 1;

// Each connection's models, by its id. No entry means there is no list; an empty one is a
// provider that has no models. Only a copy: it can always be fetched again.
export interface AiCache {
  version: number;
  // The table the capabilities were worked out with.
  compatibility: number;
  models: Record<string, CatalogModel[]>;
}

export const emptyAiCache = (): AiCache => ({
  version: AI_CACHE_VERSION,
  compatibility: COMPATIBILITY_VERSION,
  models: {},
});

const aiCacheEnvelopeSchema = z.object({
  version: z.literal(AI_CACHE_VERSION),
  compatibility: z.literal(COMPATIBILITY_VERSION),
  models: z.record(z.string(), z.unknown()),
});

export interface ParsedAiCache {
  cache: AiCache;
  // Connection ids whose cached model arrays had malformed entries discarded on load.
  damaged: ReadonlySet<string>;
}

// Reads the cache, keeping valid models while reporting which connections lost damaged
// entries so callers can invalidate freshness even when `modelCount` was 0.
export function parseAiCacheReport(value: unknown): ParsedAiCache {
  const parsed = aiCacheEnvelopeSchema.safeParse(value);
  if (!parsed.success) return { cache: emptyAiCache(), damaged: new Set() };
  const entries: [string, CatalogModel[]][] = [];
  const damaged = new Set<string>();
  for (const [connectionId, list] of Object.entries(parsed.data.models)) {
    if (!Array.isArray(list)) {
      damaged.add(connectionId);
      continue;
    }
    const valid = readable(catalogModelSchema).parse(list);
    if (valid.length !== list.length) damaged.add(connectionId);
    entries.push([connectionId, valid]);
  }
  return {
    cache: {
      version: parsed.data.version,
      compatibility: parsed.data.compatibility,
      models: Object.fromEntries(entries),
    },
    damaged,
  };
}

// The cache, or an empty one when it is damaged or from another version of Cal.
export function parseAiCache(value: unknown): AiCache {
  return parseAiCacheReport(value).cache;
}

/*
 * What a model answers when asked to change the calendar: a sentence for the user, the
 * intents `@cal/intents` compiles into a proposal, and a question if it needs to ask one.
 *
 * Providers only hold a reply to a schema in which every key is required, so "not given" has
 * to be written as null. In an intent null already means "clear this field", so here an
 * update names the fields to clear in `clear` instead, and `parseIntentOutput` turns the
 * reply into real intents.
 */
export interface AiIntentOutput {
  summary: string;
  intents: Intent[];
  clarification?: string;
}

const text = z.string().nullish();
const number = z.number().nullish();
const when = z.enum(["inbox", "anytime", "someday", "date", "evening"]).nullish();
const taskFields = {
  title: text,
  notes: text,
  when,
  whenDate: text.describe("YYYY-MM-DD, for when = date or evening"),
  deadline: text.describe("YYYY-MM-DD"),
  estimateMin: number.describe("Length in minutes"),
  priority: number.describe("1 (highest) to 4"),
  projectUuid: text,
  areaUuid: text,
  tags: z.array(z.string()).nullish(),
  reminderAt: text.describe("ISO 8601 date and time"),
  recurrenceRule: text.describe("RFC 5545 rule, e.g. FREQ=WEEKLY;BYDAY=MO"),
  recurrenceMode: z.enum(["fixed", "after_completion"]).nullish(),
};
const CLEARABLE = [
  "notes",
  "whenDate",
  "deadline",
  "estimateMin",
  "priority",
  "projectUuid",
  "areaUuid",
  "tags",
  "reminderAt",
  "recurrenceRule",
  "recurrenceMode",
] as const;

const wireIntent = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("create_task"),
    tempId: text.describe("A name later intents can use in place of this to-do's uuid"),
    naturalText: text.describe('Quick Entry text, e.g. "Call Sam tomorrow 3pm ~30m"'),
    ...taskFields,
  }),
  z.strictObject({
    kind: z.literal("update_task"),
    taskUuid: z.string(),
    ...taskFields,
    clear: z.array(z.enum(CLEARABLE)).nullish().describe("Fields to empty"),
  }),
  z.strictObject({
    kind: z.literal("complete_task"),
    taskUuid: z.string(),
    done: z.boolean().nullish().describe("false reopens it"),
  }),
  z.strictObject({ kind: z.literal("delete_task"), taskUuid: z.string() }),
  z.strictObject({
    kind: z.literal("schedule_plan"),
    taskUuids: z.array(z.string()).nullish(),
    scope: z.enum(["today", "unscheduled"]).nullish(),
    horizonDays: number,
    earliestStart: text,
    latestEnd: text,
    frozenMin: number,
    protectManualBlocks: z.boolean().nullish(),
    timeZone: text,
  }),
  z.strictObject({
    kind: z.literal("move_block"),
    blockUuid: z.string(),
    start: z.string(),
    end: text,
  }),
  z.strictObject({ kind: z.literal("delete_block"), blockUuid: z.string() }),
  z.strictObject({
    kind: z.literal("log_habit"),
    habitUuid: z.string(),
    date: z.string().describe("YYYY-MM-DD"),
    value: number,
  }),
  z.strictObject({
    kind: z.literal("pause_habit"),
    habitUuids: z.array(z.string()).nullish(),
    start: z.string().describe("YYYY-MM-DD"),
    end: z.string().describe("YYYY-MM-DD, inclusive"),
    label: text,
  }),
  z.strictObject({
    kind: z.literal("resume_habits"),
    today: z.string().describe("YYYY-MM-DD"),
    habitUuid: text,
  }),
  z.strictObject({
    kind: z.literal("create_project"),
    tempId: text,
    title: z.string(),
    notes: text,
    areaUuid: text,
    deadline: text.describe("YYYY-MM-DD"),
  }),
  z.strictObject({ kind: z.literal("create_area"), tempId: text, title: z.string() }),
]);

const wireOutput = z.object({
  summary: z.string().describe("One sentence on what will change, for the user"),
  intents: z.array(wireIntent),
  clarification: text.describe("A question for the user, only when the request is unclear"),
});

// Nullable-only (not optional) versions of taskFields so Quick Entry local validation
// strictly matches the `required` list emitted by `quickEntryIntentJsonSchema()`.
const reqText = z.string().nullable();
const reqNumber = z.number().nullable();
const reqWhen = z.enum(["inbox", "anytime", "someday", "date", "evening"]).nullable();

// The part of `wireOutput` that Quick Entry needs. Every key is required, which OpenAI insists
// on, and null is kept for fields where leaving it out means something: Claude 5.5 and earlier
// take at most 16 fields that can be null or one of several shapes. Any answer to this is also
// one to `wireOutput`, but not the other way round: Quick Entry never deletes, resumes or plans.
const quickEntryOutput = z.strictObject({
  summary: wireOutput.shape.summary,
  intents: z.array(
    z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("create_task"),
        title: z.string().describe("The to-do itself, without its date, time or length"),
        naturalText: z
          .string()
          .describe(
            'Only for a clock time, which also puts a block on the calendar: the to-do in Quick Entry form, e.g. "Call Sam tomorrow 3pm ~30m". Otherwise "". The other fields win over it',
          ),
        notes: reqText,
        when: reqWhen,
        whenDate: reqText.describe("YYYY-MM-DD, for when = date or evening"),
        deadline: reqText.describe("YYYY-MM-DD"),
        estimateMin: reqNumber.describe("Length in minutes"),
        priority: reqNumber.describe("1 (highest) to 4"),
        projectUuid: reqText,
        tags: z.array(z.string()).nullable(),
        reminderAt: reqText.describe("ISO 8601 date and time"),
        recurrenceRule: reqText.describe("RFC 5545 rule, e.g. FREQ=WEEKLY;BYDAY=MO"),
      }),
      z.strictObject({
        kind: z.literal("move_block"),
        blockUuid: z.string(),
        start: z.string().describe("ISO 8601 date and time"),
        end: z.string().describe('ISO 8601 date and time, or "" to keep the block\'s length'),
      }),
      z.strictObject({
        kind: z.literal("log_habit"),
        habitUuid: z.string(),
        date: z.string().describe("YYYY-MM-DD"),
        value: z.number().describe("The day's value: 1 when it was simply done, 0 to uncheck it"),
      }),
      z.strictObject({
        kind: z.literal("pause_habit"),
        habitUuids: z
          .array(z.string())
          .describe("Empty only when the user asks to pause every habit"),
        start: z.string().describe("YYYY-MM-DD"),
        end: z.string().describe("YYYY-MM-DD, inclusive"),
      }),
    ]),
  ),
  clarification: z
    .string()
    .describe('A question for the user, only when the request is unclear. Otherwise ""'),
});

// Nulls left out: the fields that allow null become optional.
type Given<T> = T extends unknown
  ? { [K in keyof T as null extends T[K] ? never : K]: T[K] } & {
      [K in keyof T as null extends T[K] ? K : never]?: NonNullable<T[K]>;
    }
  : never;
const given = <T extends object>(value: T) =>
  Object.fromEntries(Object.entries(value).filter(([, each]) => each != null)) as Given<T>;

// A reply to `aiIntentJsonSchema`, as intents. Whether they make sense (real dates, known
// to-dos) is for `compileIntents` to say. Throws "invalid_output".
export function parseIntentOutput(value: unknown): AiIntentOutput {
  const parsed = wireOutput.safeParse(value);
  if (!parsed.success) throw new AiError("invalid_output");
  return intentOutput(parsed.data);
}

// The same for a reply to `quickEntryIntentJsonSchema`, held to exactly that schema: a
// provider that only had it in words may answer with anything, a deletion included.
export function parseQuickEntryIntentOutput(value: unknown): AiIntentOutput {
  const parsed = quickEntryOutput.safeParse(value);
  if (!parsed.success) throw new AiError("invalid_output");
  return intentOutput(parsed.data);
}

function intentOutput({
  summary,
  intents,
  clarification,
}: z.infer<typeof wireOutput>): AiIntentOutput {
  return {
    summary,
    intents: intents.map((wire): Intent => {
      if (wire.kind !== "update_task") return given(wire);
      const { clear, ...fields } = wire;
      return { ...given(fields), ...Object.fromEntries((clear ?? []).map((key) => [key, null])) };
    }),
    ...(clarification?.trim() && { clarification }),
  };
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `schema` as JSON Schema that every provider accepts for structured output: all keys
 * required (optional ones must allow null), no extra keys, and `anyOf` for unions.
 */
export function strictJsonSchema(schema: z.ZodType): Json {
  const fix = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(fix);
    if (!isObject(node)) return node;
    const { $schema: _dialect, oneOf, ...rest } = node;
    // Property names aren't keywords, so they're kept whatever they are.
    const properties = isObject(rest.properties)
      ? Object.fromEntries(Object.entries(rest.properties).map(([name, each]) => [name, fix(each)]))
      : undefined;
    const fixed = Object.fromEntries(
      Object.entries(rest).map(([key, value]) => [key, key === "properties" ? value : fix(value)]),
    );
    return {
      ...fixed,
      ...(oneOf !== undefined && { anyOf: fix(oneOf) }),
      ...(properties && {
        properties,
        required: Object.keys(properties),
        additionalProperties: false,
      }),
    };
  };
  const fixed = fix(z.toJSONSchema(schema));
  return isObject(fixed) ? fixed : {};
}

// How many fields can be of several types, and how many can be left out: what providers limit.
export function schemaComplexity(schema: Json): { unions: number; optional: number } {
  const total = { unions: 0, optional: 0 };
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isObject(node)) return;
    // Only lists count, so a property that happens to be called "type" doesn't.
    if ([node.type, node.anyOf, node.oneOf].some(Array.isArray)) total.unions++;
    if (isObject(node.properties)) {
      const required: unknown[] = Array.isArray(node.required) ? node.required : [];
      total.optional += Object.keys(node.properties).filter(
        (key) => !required.includes(key),
      ).length;
    }
    Object.values(node).forEach(walk);
  };
  walk(schema);
  return total;
}

// The `schema` of an AiRunRequest that should answer with any intents. It is too much for
// Claude 5.5 and earlier to enforce; they get it in the instructions.
export const aiIntentJsonSchema = (): { name: string; schema: Json } => ({
  name: "calendar_changes",
  schema: strictJsonSchema(wireOutput),
});

// The same for Quick Entry: new to-dos, moved blocks, and habits done or paused. Small enough
// for every provider to enforce.
export const quickEntryIntentJsonSchema = (): { name: string; schema: Json } => ({
  name: "quick_entry",
  schema: strictJsonSchema(quickEntryOutput),
});
