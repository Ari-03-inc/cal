import { isDayKey } from "@cal/domain";
import type { Intent } from "@cal/intents";
import { z } from "zod";

/*
 * Tool input. Shapes and sizes are checked here; whether the values make sense together
 * (a known to-do, a rule Cal can repeat by) is for `compileIntents` to say.
 */

export const id = z.string().min(1).max(200);
export const day = z.iso.date().refine(isDayKey, "Not a real date").describe("YYYY-MM-DD");
export const instant = z.iso.datetime({ offset: true });
const localInstant = z
  .string()
  .max(40)
  .describe("ISO 8601, e.g. 2026-10-28T15:00. Without an offset, in the user's time zone");
const title = z.string().trim().min(1).max(500);
const label = z.string().max(200);
const horizonDays = z.int().min(1).max(90);
const ids = z.array(id).min(1).max(200);

export const timeZone = z
  .string()
  .max(64)
  .refine((zone) => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  }, "Not a known IANA time zone")
  .describe("IANA time zone, e.g. America/Los_Angeles. Default: the user's own");

export const idempotencyKey = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe("Any unique text. Send the same one when retrying, so it only happens once");

// `null` empties a field.
export const taskFields = {
  notes: z.string().max(20_000).nullish(),
  when: z.enum(["inbox", "anytime", "someday", "date", "evening"]).optional(),
  whenDate: day.nullish().describe('The day to do it, for when "date" or "evening"'),
  deadline: day.nullish(),
  estimateMin: z.number().positive().max(525_600).nullish().describe("Minutes of work"),
  priority: z.int().min(1).max(4).nullish().describe("1 is the highest"),
  projectUuid: id.nullish(),
  areaUuid: id.nullish(),
  tags: z
    .array(
      z
        .string()
        .min(1)
        .max(100)
        .regex(/^[^,]+$/, "No commas"),
    )
    .max(50)
    .nullish(),
  reminderAt: localInstant.nullish(),
  recurrenceRule: z.string().max(500).nullish().describe("RRULE body, e.g. FREQ=WEEKLY;BYDAY=MO"),
  recurrenceMode: z.enum(["fixed", "after_completion"]).nullish(),
};

export const naturalText = z
  .string()
  .min(1)
  .max(2_000)
  .describe(
    'Quick Entry text, e.g. "Call Sam tomorrow 3pm ~30m #phone". Other fields win over it. A time in it also puts a block on the calendar',
  );

export const planFields = {
  taskUuids: ids.optional().describe("The to-dos to place. Give these or scope"),
  scope: z
    .enum(["today", "unscheduled"])
    .optional()
    .describe('"today": everything in Today. "unscheduled": open work not on the calendar yet'),
  horizonDays: horizonDays
    .optional()
    .describe('Days to plan, from today. Default: 1 for scope "today", else 7'),
  earliestStart: localInstant.optional(),
  latestEnd: localInstant.optional(),
  protectManualBlocks: z
    .boolean()
    .optional()
    .describe("Keep blocks the user placed by hand where they are (default true)"),
  timeZone: timeZone.optional(),
};

const tempId = id.optional().describe("A name later changes can use as this record's uuid");

export const intentSchema: z.ZodType<Intent> = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("create_task"),
    tempId,
    naturalText: naturalText.optional(),
    title: title.optional(),
    ...taskFields,
  }),
  z.strictObject({
    kind: z.literal("update_task"),
    taskUuid: id,
    title: title.optional(),
    ...taskFields,
  }),
  z.strictObject({
    kind: z.literal("complete_task"),
    taskUuid: id,
    done: z.boolean().optional().describe("false reopens it"),
  }),
  z.strictObject({ kind: z.literal("delete_task"), taskUuid: id }),
  z.strictObject({
    kind: z.literal("schedule_plan"),
    ...planFields,
    frozenMin: z.number().min(0).max(129_600).optional(),
  }),
  z.strictObject({
    kind: z.literal("move_block"),
    blockUuid: id,
    start: localInstant,
    end: localInstant.optional().describe("Without it the block keeps its length"),
  }),
  z.strictObject({ kind: z.literal("delete_block"), blockUuid: id }),
  z.strictObject({
    kind: z.literal("log_habit"),
    habitUuid: id,
    date: day,
    value: z.number().min(0).optional(),
  }),
  z.strictObject({
    kind: z.literal("pause_habit"),
    habitUuids: ids.optional().describe("Leave out to pause every habit"),
    start: day,
    end: day.describe("YYYY-MM-DD, inclusive"),
    label: label.optional(),
  }),
  z.strictObject({ kind: z.literal("resume_habits"), today: day, habitUuid: id.optional() }),
  z.strictObject({
    kind: z.literal("create_project"),
    tempId,
    title,
    notes: z.string().max(20_000).optional(),
    areaUuid: id.optional(),
    deadline: day.optional(),
  }),
  z.strictObject({ kind: z.literal("create_area"), tempId, title }),
]);

export { label, title };

// e.g. "intents.0.title: Too small", the first few problems.
export const problemsOf = (error: z.ZodError) =>
  error.issues
    .slice(0, 5)
    .map(({ path, message }) => (path.length ? `${path.join(".")}: ${message}` : message))
    .join("; ");
