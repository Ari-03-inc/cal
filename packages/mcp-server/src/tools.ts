import { addDays, isDayKey, toZonedDayKey, toZonedOffsetIso, zonedInstant } from "@cal/domain";
import type { Intent } from "@cal/intents";
import { z } from "zod";
import { readCalendar } from "./calendar";
import type { Session } from "./dispatch";
import { ToolError } from "./errors";
import { meetingTools } from "./meetingTools";
import { commit, previewScopes, propose, viewOf } from "./proposals";
import { SCHEDULE_PREVIEW_URI } from "./schedulePreview";
import {
  day,
  id,
  idempotencyKey,
  instant,
  intentSchema,
  label,
  naturalText,
  planFields,
  taskFields,
  timeZone,
  title,
} from "./schemas";
import { defineTool, READ_ONLY, type Tool } from "./tool";
import type { CalendarEventChange, CalendarEventFields, CalMcpBackend } from "./types";
import {
  habitsView,
  habitToday,
  projectsView,
  rangeOf,
  scheduleView,
  TASK_LISTS,
  tasksView,
} from "./views";

// Proposing stores a short-lived handle but changes none of the user's records.
const PROPOSES = { ...READ_ONLY, idempotentHint: false };
const WRITES = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const dayOrInstant = (which: string) =>
  z
    .union([day, instant])
    .describe(`${which}: a day (YYYY-MM-DD, included in full) or an ISO 8601 instant with offset`);

/** Makes a small change straight away: a proposal, committed as soon as it is stored. */
async function applyNow(
  tool: string,
  { idempotencyKey: key, ...request }: { idempotencyKey?: string },
  intents: readonly Intent[],
  session: Session,
) {
  const stored = await propose(session, {
    intents,
    request: [tool, request],
    key,
    requireWriteScopes: true,
  });
  return commit(session, { proposalId: stored.proposal.id, idempotencyKey: key });
}

const coreTools: Tool[] = [
  defineTool({
    name: "get_schedule",
    title: "Get schedule",
    description:
      "What is on the user's calendar in a date range (up to 31 days): Cal's time blocks, calendar events, and free time within working hours. Check `coverage`: unless it is full, some events are missing and free time may not really be free.",
    scopes: ["schedule:read"],
    annotations: READ_ONLY,
    input: z.strictObject({
      start: dayOrInstant("Start"),
      end: dayOrInstant("End"),
      timeZone: timeZone.optional(),
    }),
    async run({ start, end, timeZone }, { backend, can }) {
      const settings = await backend.settings();
      const zone = timeZone ?? settings.timeZone;
      const range = rangeOf(start, end, zone);
      const [snapshot, calendar] = await Promise.all([
        backend.snapshot(),
        readCalendar(backend, range),
      ]);
      return scheduleView(snapshot, calendar, settings, range, zone, can);
    },
  }),
  defineTool({
    name: "list_tasks",
    title: "List to-dos",
    description: "The user's to-dos, open ones unless includeCompleted is set.",
    scopes: ["tasks:read"],
    annotations: READ_ONLY,
    input: z.strictObject({
      list: z.enum(TASK_LISTS).default("all"),
      projectUuid: id.optional(),
      areaUuid: id.optional().describe("Includes to-dos in the area's projects"),
      tag: z.string().min(1).max(100).optional(),
      includeCompleted: z.boolean().optional(),
      limit: z.int().min(1).max(200).default(50),
    }),
    async run(filter, { backend, now }) {
      const [settings, snapshot] = await Promise.all([backend.settings(), backend.snapshot()]);
      return tasksView(snapshot, filter, toZonedDayKey(now.getTime(), settings.timeZone));
    },
  }),
  defineTool({
    name: "list_habits",
    title: "List habits",
    description:
      "The user's habits with their streak, strength (0 to 100), today's status and any pause.",
    scopes: ["habits:read"],
    annotations: READ_ONLY,
    input: z.strictObject({ includeArchived: z.boolean().optional() }),
    async run({ includeArchived }, { backend, now }) {
      const [settings, snapshot] = await Promise.all([backend.settings(), backend.snapshot()]);
      return habitsView(snapshot, settings, now.getTime(), includeArchived);
    },
  }),
  defineTool({
    name: "list_projects_and_areas",
    title: "List projects and areas",
    description: "The user's active areas and projects, each with its number of open to-dos.",
    scopes: ["tasks:read"],
    annotations: READ_ONLY,
    input: z.strictObject({}),
    run: async (_args, { backend }) => projectsView(await backend.snapshot()),
  }),
  defineTool({
    name: "propose_schedule",
    title: "Propose a schedule",
    description:
      "Plans to-dos into free time and returns the plan for review. Nothing is changed until commit_proposal. The plan is good for 15 minutes.",
    scopes: ["proposals:create", "schedule:read", "tasks:read"],
    annotations: PROPOSES,
    uiResource: SCHEDULE_PREVIEW_URI,
    input: z.strictObject({ ...planFields, idempotencyKey }),
    async run({ idempotencyKey: key, ...plan }, session) {
      const stored = await propose(session, {
        intents: [{ kind: "schedule_plan", ...plan }],
        request: ["propose_schedule", plan],
        key,
      });
      return viewOf(stored, session);
    },
  }),
  defineTool({
    name: "propose_changes",
    title: "Propose changes",
    description:
      "Works out what a list of changes would do and returns it for review, all or nothing. Nothing is changed until commit_proposal. The proposal is good for 15 minutes.",
    scopes: ["proposals:create"],
    annotations: PROPOSES,
    uiResource: SCHEDULE_PREVIEW_URI,
    input: z.strictObject({ intents: z.array(intentSchema).min(1).max(100), idempotencyKey }),
    async run({ idempotencyKey: key, intents }, session) {
      session.need(["proposals:create", ...previewScopes(intents)]);
      const stored = await propose(session, {
        intents,
        request: ["propose_changes", intents],
        key,
      });
      return viewOf(stored, session);
    },
  }),
  defineTool({
    name: "commit_proposal",
    title: "Apply a proposal",
    description:
      "Makes a proposal's changes, all or nothing, once the user has agreed to them. Needs every scope in the proposal's requiredScopes.",
    scopes: ["proposals:create"],
    annotations: { ...WRITES, destructiveHint: true },
    input: z.strictObject({
      proposalId: id,
      allowPartialCoverage: z
        .boolean()
        .optional()
        .describe(
          "Apply times that may clash with calendars Cal couldn't see. Only when the user was told and agreed",
        ),
      idempotencyKey,
    }),
    run: async (request, session) => (await commit(session, request, ["proposals:create"])).receipt,
  }),
  defineTool({
    name: "upsert_task",
    title: "Add or edit a to-do",
    description:
      "Adds a to-do, or edits the one named by taskUuid, straight away. Fields left out stay as they are; null empties one.",
    scopes: ["tasks:write"],
    annotations: { ...WRITES, destructiveHint: true, idempotentHint: false },
    input: z
      .strictObject({
        taskUuid: id.optional().describe("The to-do to edit. Leave out to add a new one"),
        naturalText: naturalText.optional(),
        title: title.optional(),
        ...taskFields,
        idempotencyKey,
      })
      .refine((args) => !(args.taskUuid && args.naturalText), "naturalText is only for new to-dos")
      .refine(
        (args) => args.taskUuid || args.naturalText || args.title,
        "A new to-do needs a title or naturalText",
      ),
    async run(args, session) {
      const { taskUuid, naturalText, idempotencyKey: _key, ...fields } = args;
      const intent: Intent = taskUuid
        ? { kind: "update_task", taskUuid, ...fields }
        : { kind: "create_task", naturalText, ...fields };
      const { proposal, receipt } = await applyNow("upsert_task", args, [intent], session);
      const created = proposal.changes.find(
        (change) => change.table === "tasks" && change.kind === "insert",
      );
      return { taskUuid: taskUuid ?? created?.uuid, created: !taskUuid, ...receipt };
    },
  }),
  defineTool({
    name: "complete_task",
    title: "Complete a to-do",
    description: "Completes a to-do straight away, or reopens it with done: false.",
    scopes: ["tasks:write"],
    annotations: WRITES,
    input: z.strictObject({ taskUuid: id, done: z.boolean().default(true), idempotencyKey }),
    async run(args, session) {
      const { taskUuid, done } = args;
      const intents: Intent[] = [{ kind: "complete_task", taskUuid, done }];
      const { receipt } = await applyNow("complete_task", args, intents, session);
      return { taskUuid, done, ...receipt };
    },
  }),
  defineTool({
    name: "log_habit",
    title: "Log a habit",
    description:
      "Sets a habit's value for a day straight away, replacing what was there. 0 clears the day.",
    scopes: ["habits:write"],
    annotations: WRITES,
    input: z.strictObject({
      habitUuid: id,
      date: day.optional().describe("YYYY-MM-DD. Default: today, which lasts until 4am"),
      value: z.number().min(0).default(1),
      idempotencyKey,
    }),
    async run(args, session) {
      const { habitUuid, value } = args;
      const { timeZone } = await session.backend.settings();
      const date = args.date ?? habitToday(session.now.getTime(), timeZone);
      const intents: Intent[] = [{ kind: "log_habit", habitUuid, date, value }];
      const { proposal, receipt } = await applyNow("log_habit", args, intents, session);
      // A retry after 4am answers with the day it was logged for, not the new one.
      const logged = proposal.intents.find((intent) => intent.kind === "log_habit");
      return { habitUuid, date: logged?.date ?? date, value, ...receipt };
    },
  }),
  defineTool({
    name: "pause_habit",
    title: "Pause or resume habits",
    description:
      "Pauses habits for a range of days, so they aren't due and streaks are kept, or resumes them from today. Without habitUuids it means every habit.",
    scopes: ["habits:write"],
    annotations: { ...WRITES, idempotentHint: false },
    input: z
      .strictObject({
        action: z.enum(["pause", "resume"]).default("pause"),
        habitUuids: z.array(id).min(1).max(200).optional(),
        start: day.optional().describe("YYYY-MM-DD. Default: today"),
        end: day.optional().describe("YYYY-MM-DD, inclusive. Needed to pause"),
        label: label.optional().describe('Why, e.g. "Vacation"'),
        idempotencyKey,
      })
      .refine((args) => args.action === "resume" || args.end, "A pause needs an end date")
      .refine(
        (args) => args.action === "pause" || !(args.start || args.end || args.label),
        "start, end and label are only for a pause",
      ),
    async run(args, session) {
      const { action, habitUuids, end, label } = args;
      const { timeZone } = await session.backend.settings();
      const today = habitToday(session.now.getTime(), timeZone);
      const intents: Intent[] = end
        ? [{ kind: "pause_habit", habitUuids, start: args.start ?? today, end, label }]
        : (habitUuids ?? [undefined]).map((habitUuid) => ({
            kind: "resume_habits",
            today,
            habitUuid,
          }));
      const { receipt } = await applyNow("pause_habit", args, intents, session);
      return { action, ...receipt };
    },
  }),
];

// Turns a tool's start or end into the instant a calendar stores.
function eventTimes(start: string | undefined, end: string | undefined, zone: string) {
  const given = [start, end].filter((each) => each !== undefined);
  const days = given.filter(isDayKey);
  if (days.length > 0 && days.length < given.length)
    throw new ToolError("INVALID_INPUT", "Give start and end both as days or both as instants.");
  const midnight = (of: string) => toZonedOffsetIso(new Date(zonedInstant(of, 0, zone)), zone);
  const times: Partial<CalendarEventFields> = {
    ...(start !== undefined && { start: days.length ? midnight(start) : start }),
    ...(end !== undefined && { end: days.length ? midnight(addDays(end, 1)) : end }),
    ...(given.length > 0 && { allDay: days.length > 0 }),
  };
  if (times.start && times.end && Date.parse(times.end) <= Date.parse(times.start))
    throw new ToolError("INVALID_INPUT", "end must be after start.");
  return times;
}

// Writing device calendars is for the Mac alone, whatever functions a remote backend has.
const eventWriterOf = (backend: CalMcpBackend) =>
  backend.origin === "local_mcp" ? backend.manageCalendarEvent?.bind(backend) : undefined;

const eventTool = defineTool({
  name: "manage_calendar_event",
  title: "Manage a calendar event",
  description:
    "Creates, edits or deletes an event in the calendars on this Mac, straight away. For an all-day event, give start and end as days.",
  scopes: ["schedule:write"],
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    // The Mac syncs it to iCloud, Google or Exchange, where others may see it.
    openWorldHint: true,
  },
  available: (backend) => eventWriterOf(backend) !== undefined,
  input: z
    .strictObject({
      action: z.enum(["create", "update", "delete"]),
      eventId: id.optional().describe("From get_schedule. Needed to update or delete"),
      span: z
        .enum(["this", "future", "all"])
        .default("this")
        .describe("For a repeating event: this occurrence, this and later ones, or all"),
      title: title.optional(),
      start: dayOrInstant("Start").optional(),
      end: dayOrInstant("End").optional(),
      calendarId: id.optional().describe("Default: the user's default calendar"),
      location: z.string().max(1_000).optional(),
      notes: z.string().max(20_000).optional(),
    })
    .refine((args) => args.action === "create" || args.eventId, "eventId is needed")
    .refine(
      (args) => args.action !== "create" || (args.title && args.start && args.end),
      "A new event needs a title, start and end",
    ),
  async run({ action, eventId = "", span, title, start, end, ...rest }, { backend }) {
    const write = eventWriterOf(backend);
    if (!write) throw new ToolError("NOT_FOUND", "Calendar events can't be changed here.");
    const { timeZone } = await backend.settings();
    const times = eventTimes(start, end, timeZone);
    const event = { ...(title !== undefined && { title }), ...times, ...rest };
    let change: CalendarEventChange;
    if (action === "delete") change = { action, eventId, span };
    else if (action === "update") change = { action, eventId, span, event };
    else {
      // The schema made sure of these.
      const { title = "", start = "", end = "", allDay = false } = event;
      change = { action, event: { ...rest, title, start, end, allDay } };
    }
    const { eventId: changed } = await write(change);
    return { action, eventId: changed };
  },
});

// In the order `tools/list` gives them, which never changes, so clients can cache it.
export const TOOLS: readonly Tool[] = [...coreTools, eventTool, ...meetingTools];
