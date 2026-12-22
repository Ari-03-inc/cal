import { type ObjectType, type Validator, v } from "convex/values";

/*
 * The app tables replicated to devices, as devices store them. `schema.ts` adds the
 * server-only `owner_id`; `@cal/sync` builds each device's SQLite tables from these
 * fields. Written through `sync:upload`, read through `sync:pull`.
 *
 * Fields stick to types SQLite round-trips cleanly: strings, numbers, and optional
 * (NULL) values. No booleans or arrays: use timestamps/enums and join tables instead.
 *
 * Dates without a time ("When", deadlines, habit days) are floating `YYYY-MM-DD`
 * strings. Instants are ISO 8601 strings with an offset. `created_at`/`updated_at`
 * are epoch milliseconds; a write's `updated_at` (plus device id) is its version for
 * per-field last-writer-wins on upload (see sync.ts).
 *
 * References between app records use the device-generated `uuid`, never Convex
 * `_id`, so devices can link records before they reach the server.
 */
const syncFields = {
  uuid: v.string(),
  created_at: v.number(),
  updated_at: v.number(),
};

export const syncedTables = {
  areas: {
    ...syncFields,
    title: v.string(),
    position: v.number(),
    archived_at: v.optional(v.number()),
  },

  projects: {
    ...syncFields,
    title: v.string(),
    notes: v.optional(v.string()),
    area_uuid: v.optional(v.string()),
    position: v.number(),
    deadline: v.optional(v.string()),
    completed_at: v.optional(v.number()),
    canceled_at: v.optional(v.number()),
  },

  tasks: {
    ...syncFields,
    title: v.string(),
    notes: v.optional(v.string()),
    area_uuid: v.optional(v.string()),
    project_uuid: v.optional(v.string()),
    position: v.number(),
    // Things-style "When": inbox/anytime/someday, or a day (optionally this evening).
    when: v.union(
      v.literal("inbox"),
      v.literal("anytime"),
      v.literal("someday"),
      v.literal("date"),
      v.literal("evening"),
    ),
    when_date: v.optional(v.string()),
    deadline: v.optional(v.string()),
    estimate_min: v.optional(v.number()),
    priority: v.optional(v.number()),
    recurrence_rule: v.optional(v.string()),
    recurrence_mode: v.optional(v.union(v.literal("fixed"), v.literal("after_completion"))),
    // Tag names joined by commas ("admin,deep"); no arrays in synced rows.
    tags: v.optional(v.string()),
    // When to remind, ISO 8601 with offset.
    reminder_at: v.optional(v.string()),
    completed_at: v.optional(v.number()),
    canceled_at: v.optional(v.number()),
  },

  // A planned chunk of time on the calendar for a task or habit. A task can have many.
  time_blocks: {
    ...syncFields,
    task_uuid: v.optional(v.string()),
    habit_uuid: v.optional(v.string()),
    start_at: v.string(),
    end_at: v.string(),
    time_zone: v.string(),
    source: v.union(v.literal("manual"), v.literal("scheduler")),
    done_at: v.optional(v.number()),
    pinned_at: v.optional(v.number()),
  },

  habits: {
    ...syncFields,
    title: v.string(),
    kind: v.union(v.literal("check"), v.literal("measure")),
    target: v.optional(v.number()),
    unit: v.optional(v.string()),
    schedule: v.union(v.literal("fixed"), v.literal("quota"), v.literal("interval")),
    rrule: v.optional(v.string()),
    quota_count: v.optional(v.number()),
    quota_period: v.optional(v.union(v.literal("week"), v.literal("month"))),
    interval_days: v.optional(v.number()),
    display: v.union(
      v.literal("list"),
      v.literal("strip"),
      v.literal("fixed_block"),
      v.literal("flexible_block"),
    ),
    position: v.number(),
    archived_at: v.optional(v.number()),
  },

  // Completion log; score and streaks are derived from it. Unchecking deletes the entry.
  habit_entries: {
    ...syncFields,
    habit_uuid: v.string(),
    date: v.string(),
    value: v.number(),
    source: v.union(
      v.literal("manual"),
      v.literal("calendar"),
      v.literal("task"),
      v.literal("timer"),
      v.literal("menu_bar"),
    ),
  },

  // Days habits are excused. No habit_uuid = every habit. Both dates are inclusive.
  habit_pauses: {
    ...syncFields,
    habit_uuid: v.optional(v.string()),
    start_date: v.string(),
    end_date: v.string(),
    label: v.optional(v.string()),
  },

  // Meeting summaries the user chose to send to their other devices, to read there. The
  // recording, transcript, attendees and call link stay on the Mac: they have no field here.
  // Each text but `markdown` is at most MEETING_NOTE_FIELD_MAX_BYTES.
  meeting_notes: {
    ...syncFields,
    title: v.string(),
    // Epoch milliseconds.
    meeting_started_at: v.number(),
    // The calendar event's own ids, to find the summary from it.
    event_external_id: v.optional(v.string()),
    event_occurrence_date: v.optional(v.string()),
    template_name: v.optional(v.string()),
    // At most MEETING_NOTE_MAX_BYTES.
    markdown: v.string(),
  },

  // Account-wide preferences, one row per key with a JSON value (week start, extra time
  // zones…). Two devices may each create a row for a key; readers take the newest.
  settings: {
    ...syncFields,
    key: v.string(),
    value: v.string(),
  },
};

export type SyncedTable = keyof typeof syncedTables;

export const syncedTable: Validator<SyncedTable> = v.union(
  v.literal("areas"),
  v.literal("projects"),
  v.literal("tasks"),
  v.literal("time_blocks"),
  v.literal("habits"),
  v.literal("habit_entries"),
  v.literal("habit_pauses"),
  v.literal("meeting_notes"),
  v.literal("settings"),
);

// The most a synced summary may hold, in UTF-8 bytes. Checked as it is written on a device
// and again as the server takes it in.
export const MEETING_NOTE_MAX_BYTES = 32 * 1024;

// The same for each of its other texts: its title, template and event.
export const MEETING_NOTE_FIELD_MAX_BYTES = 1024;

export const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

// [text](destination), with or without angle brackets or title: only the text stays.
const MARKDOWN_LINK =
  /!?\[([^[\]]*)\]\(\s*(?:<[^>\r\n]*>|[^\s()<>]*(?:\([^\s()<>]*\)[^\s()<>]*)*)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/gu;
// Reference-style link definition: `[label]: destination "optional title"`.
const MARKDOWN_REF_DEF =
  /^[ \t]{0,3}\[[^\]\r\n]+\]:[ \t]*(?:<[^>\r\n]+>|[^\s\r\n]+)(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\)))?[ \t]*$/gmu;
const URLS = [
  // Any scheme at all: https://, zoommtg://, msteams://, file:///…
  /[a-z][a-z0-9+.-]{0,30}:\/\/[^\s<>]*/giu,
  // The ones that do without slashes (including `file:/path`, `mailto:`, `data:`, etc.).
  /(?<![\p{L}\p{N}])(?:mailto|tel|sms|sips?|callto|facetime(?:-audio)?|zoommtg|zoomus|msteams|webex|webexteams|javascript|vbscript|file|data|blob|about):[^\s<>]+/giu,
  /(?<![\p{L}\p{N}])www\.[^\s<>]+/giu,
  // A host with a port, path or query ("docs.example.com/plan"). A name alone ("Booking.com")
  // isn't a link, nor is "Node.js/Bun", nor what follows an address ("a@google.com/RID=1", as
  // calendars name an occurrence).
  /(?<!@[\p{L}\p{N}.-]{0,200})(?:[\p{L}\p{N}][\p{L}\p{N}-]{0,62}\.){1,10}(?!(?:js|jsx|ts|tsx|css|json)[/?#:])(?:xn--[a-z0-9-]{1,59}|\p{L}{2,24})(?::\d{1,5}(?!\d)|\/|[?#][^\s<>])[^\s<>]*/giu,
];

// Whether `text` holds a web address, a link to a call or any other URL.
export const hasLink = (text: string) =>
  [MARKDOWN_LINK, MARKDOWN_REF_DEF, ...URLS].some((pattern) => text.search(pattern) >= 0);

// `text` without its links: `hasLink` of what this gives is false.
export function withoutLinks(text: string): string {
  let clean = text;
  // Repeat to fixed point: stripping one link/image can expose another (`[![a](b)](c)`).
  for (let pass = 0; pass < 200 && hasLink(clean); pass++) {
    let next = clean.replace(MARKDOWN_LINK, "$1").replace(MARKDOWN_REF_DEF, "");
    for (const pattern of URLS)
      next = next.replace(pattern, (link) => {
        // Punctuation after a link belongs to its sentence.
        const end = /[.,;:!?)\]"'*_`]*$/.exec(link)?.[0] ?? "";
        return `(link removed)${end}`;
      });
    if (next === clean) break;
    clean = next;
  }
  return clean;
}

// A day, or an instant with its offset, that is on the calendar.
function isOccurrenceDate(text: string) {
  const day =
    /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2}))?$/.exec(
      text,
    )?.[1];
  if (day === undefined || Number.isNaN(Date.parse(text))) return false;
  const start = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(start.getTime()) && start.toISOString().startsWith(day);
}

const MEETING_NOTE_LIMITS = {
  markdown: MEETING_NOTE_MAX_BYTES,
  title: MEETING_NOTE_FIELD_MAX_BYTES,
  template_name: MEETING_NOTE_FIELD_MAX_BYTES,
  event_external_id: MEETING_NOTE_FIELD_MAX_BYTES,
  event_occurrence_date: MEETING_NOTE_FIELD_MAX_BYTES,
};

/**
 * What is wrong with a synced summary's fields, all of them or those of a patch, that their
 * types don't say. A summary is meant to be short: a whole transcript never fits, in its text
 * or in any other field, and no field holds a link. Devices check with this before they save
 * one and the server before it takes one in.
 */
export function meetingNoteProblem(
  fields: Readonly<Record<string, unknown>>,
): { field: string; problem: string } | undefined {
  for (const [field, limit] of Object.entries(MEETING_NOTE_LIMITS)) {
    const value = fields[field];
    if (typeof value !== "string") continue;
    if (utf8Bytes(value) > limit) return { field, problem: `is over ${limit} bytes` };
    if (hasLink(value)) return { field, problem: "has a link in it" };
  }
  const { event_occurrence_date: occurrence } = fields;
  if (typeof occurrence === "string" && !isOccurrenceDate(occurrence))
    return { field: "event_occurrence_date", problem: "is not a date" };
  for (const field of ["meeting_started_at", "created_at", "updated_at"] as const) {
    const value = fields[field];
    if (
      typeof value === "number" &&
      (!Number.isFinite(value) || Number.isNaN(new Date(value).getTime()))
    )
      return { field, problem: "is not a time" };
  }
  return undefined;
}

// A record as a device stores it, e.g. `SyncedRow<"tasks">`.
export type SyncedRow<T extends SyncedTable> = ObjectType<(typeof syncedTables)[T]>;
