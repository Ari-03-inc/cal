import { isDayKey, ruleParts, type Task } from "@cal/domain";
import { IntentError } from "./errors";
import type { Intent } from "./types";

/*
 * Checks that intents really have the shapes their types promise. They often arrive as
 * JSON from an assistant, and a wrong type let through here would be written into synced
 * records. Whether the values make sense together is the compiler's job.
 */

type Check = (value: unknown, field: string) => void;
type Kind = Intent["kind"];
// Every field of an intent needs a check, so a new field can't be forgotten here.
type Fields<K extends Kind> = {
  [F in Exclude<keyof Extract<Intent, { kind: K }>, "kind">]-?: Check;
};

// JSON would show Infinity and NaN as null.
const show = (value: unknown) =>
  typeof value === "number" ? String(value) : (JSON.stringify(value) ?? String(value));
const refuse = (field: string, expected: string, value: unknown): never => {
  throw new IntentError(`${field} must be ${expected}, not ${show(value)}.`);
};

const text: Check = (value, field) => {
  if (typeof value !== "string") refuse(field, "text", value);
};
const texts: Check = (value, field) => {
  if (!Array.isArray(value) || value.some((each) => typeof each !== "string"))
    refuse(field, "a list of text", value);
};
const flag: Check = (value, field) => {
  if (typeof value !== "boolean") refuse(field, "true or false", value);
};
const number: Check = (value, field) => {
  if (typeof value !== "number" || !Number.isFinite(value)) refuse(field, "a number", value);
};
const positive: Check = (value, field) => {
  number(value, field);
  if (Number(value) <= 0) refuse(field, "more than 0", value);
};
const atLeastZero: Check = (value, field) => {
  number(value, field);
  if (Number(value) < 0) refuse(field, "0 or more", value);
};
const day: Check = (value, field) => {
  if (typeof value !== "string" || !isDayKey(value))
    refuse(field, "a real date like 2026-10-28", value);
};
const MAX_ESTIMATE = 1440 * 365;
const estimate: Check = (value, field) => {
  positive(value, field);
  if (Number(value) > MAX_ESTIMATE) refuse(field, `at most ${MAX_ESTIMATE} minutes`, value);
};

// The rule parts Cal can repeat by (see `expandRule`), and the values each can have. It
// ignores any other part or unsupported combination, so a rule with one would repeat on
// the wrong days (or zero days).
const listOf = (item: string) => new RegExp(`^${item}(,${item})*$`);
const WEEKDAY = "(SU|MO|TU|WE|TH|FR|SA)";
const PLAIN_BYDAY = listOf(WEEKDAY);
const RULE_PARTS = new Map([
  ["FREQ", /^(DAILY|WEEKLY|MONTHLY|YEARLY)$/],
  ["INTERVAL", /^[1-9]\d{0,3}$/],
  ["COUNT", /^[1-9]\d{0,4}$/],
  ["UNTIL", /^\d{8}(T([01]\d|2[0-3])[0-5]\d[0-5]\dZ?)?$/],
  ["BYDAY", listOf(`([+-]?[1-5])?${WEEKDAY}`)],
  ["BYMONTHDAY", listOf("-?([1-9]|[12]\\d|3[01])")],
  ["BYMONTH", listOf("([1-9]|1[0-2])")],
  ["BYSETPOS", listOf("-?([1-9]|[12]\\d|3[01])")],
  ["WKST", new RegExp(`^${WEEKDAY}$`)],
]);

function isRule(text: string) {
  const parts = ruleParts(text);
  // Reading a rule drops repeated and malformed parts, so it must come back the same.
  if ([...parts].map((part) => part.join("=")).join(";") !== text) return false;
  const freq = parts.get("FREQ");
  if (!freq || (parts.has("COUNT") && parts.has("UNTIL"))) return false;
  const until = parts.get("UNTIL");
  if (until && !isDayKey(until.replace(/^(\d{4})(\d{2})(\d{2}).*$/, "$1-$2-$3"))) return false;
  if (![...parts].every(([name, value]) => RULE_PARTS.get(name)?.test(value))) return false;

  const byDay = parts.get("BYDAY");
  const hasMonthDay = parts.has("BYMONTHDAY");
  const hasMonth = parts.has("BYMONTH");
  const hasSetPos = parts.has("BYSETPOS");
  const hasWkst = parts.has("WKST");

  if (freq === "DAILY") {
    if (byDay !== undefined && !PLAIN_BYDAY.test(byDay)) return false;
    if (hasSetPos || hasWkst) return false;
  } else if (freq === "WEEKLY") {
    if (byDay !== undefined && !PLAIN_BYDAY.test(byDay)) return false;
    if (hasMonthDay || hasSetPos) return false;
  } else if (freq === "MONTHLY") {
    if (hasWkst) return false;
    if (hasSetPos && byDay === undefined && !hasMonthDay) return false;
  } else if (freq === "YEARLY") {
    if (hasWkst) return false;
    if (!hasMonth && (byDay !== undefined || hasMonthDay || hasSetPos)) return false;
    if (hasSetPos && byDay === undefined && !hasMonthDay) return false;
  }
  return true;
}

const rule: Check = (value, field) => {
  if (typeof value !== "string" || !isRule(value))
    refuse(field, 'a rule like "FREQ=WEEKLY;BYDAY=MO"', value);
};
const oneOf =
  (options: readonly (string | number | undefined)[]): Check =>
  (value, field) => {
    if (!options.some((option) => option === value))
      refuse(field, `one of ${options.join(", ")}`, value);
  };
const optional =
  (check: Check): Check =>
  (value, field) => {
    if (value !== undefined) check(value, field);
  };
// Left out, or `null` to say the field is empty.
const clearable =
  (check: Check): Check =>
  (value, field) => {
    if (value !== null) optional(check)(value, field);
  };

const WHENS: readonly Task["when"][] = ["inbox", "anytime", "someday", "date", "evening"];
const RECURRENCE_MODES: readonly Task["recurrence_mode"][] = ["fixed", "after_completion"];

const taskFields = {
  title: optional(text),
  notes: clearable(text),
  when: optional(oneOf(WHENS)),
  whenDate: clearable(day),
  deadline: clearable(day),
  estimateMin: clearable(estimate),
  priority: clearable(oneOf([1, 2, 3, 4])),
  projectUuid: clearable(text),
  areaUuid: clearable(text),
  tags: clearable(texts),
  reminderAt: clearable(text),
  recurrenceRule: clearable(rule),
  recurrenceMode: clearable(oneOf(RECURRENCE_MODES)),
};

const FIELDS: { [K in Kind]: Fields<K> } = {
  create_task: { ...taskFields, tempId: optional(text), naturalText: optional(text) },
  update_task: { ...taskFields, taskUuid: text },
  complete_task: { taskUuid: text, done: optional(flag) },
  delete_task: { taskUuid: text },
  schedule_plan: {
    taskUuids: optional(texts),
    scope: optional(oneOf(["today", "unscheduled"])),
    horizonDays: optional(number),
    earliestStart: optional(text),
    latestEnd: optional(text),
    frozenMin: optional(atLeastZero),
    protectManualBlocks: optional(flag),
    timeZone: optional(text),
  },
  move_block: { blockUuid: text, start: text, end: optional(text) },
  delete_block: { blockUuid: text },
  log_habit: { habitUuid: text, date: day, value: optional(atLeastZero) },
  pause_habit: { habitUuids: optional(texts), start: day, end: day, label: optional(text) },
  resume_habits: { today: day, habitUuid: optional(text) },
  create_project: {
    tempId: optional(text),
    title: text,
    notes: optional(text),
    areaUuid: optional(text),
    deadline: optional(day),
  },
  create_area: { tempId: optional(text), title: text },
};

function runChecks(checks: Record<string, Check>, values: object) {
  const given = new Map<string, unknown>(Object.entries(values));
  for (const [field, check] of Object.entries(checks)) check(given.get(field), field);
}

/** Checks a to-do's fields again once its natural text has filled in the ones not given. */
export const checkTaskFields = (fields: object) => runChecks(taskFields, fields);

/** Throws `IntentError` unless `intents` is a list of well-formed intents. */
export function checkIntents(intents: unknown) {
  if (!Array.isArray(intents)) refuse("intents", "a list", intents);
  for (const intent of intents as readonly unknown[]) {
    if (typeof intent !== "object" || intent === null) refuse("An intent", "an object", intent);
    const kind = new Map<string, unknown>(Object.entries(intent as object)).get("kind");
    if (typeof kind !== "string" || !Object.hasOwn(FIELDS, kind))
      throw new IntentError(`Unknown intent ${show(intent)}.`);
    runChecks(FIELDS[kind as Kind], intent as object);
  }
}
