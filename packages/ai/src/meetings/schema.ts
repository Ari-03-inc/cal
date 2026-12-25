import { z } from "zod";
import { AiError } from "../errors";
import { strictJsonSchema } from "../schemas";

/*
 * A meeting's notes as data. The model answers in a wire form in which every key is there and
 * none can be null, which every provider's strict mode takes: "" and 0 stand for "not said".
 * `parseMeetingNotes` turns that into `MeetingNoteStructured`, dropping what can't be true.
 */

const evidence = z
  .array(z.number())
  .describe("Ids of the 1 to 4 transcript lines that show this, copied from [id=#…]");

const wireNotes = z.strictObject({
  overview: z.string().describe("2 to 4 plain sentences on what the meeting was about"),
  sections: z.array(z.strictObject({ heading: z.string(), bullets: z.array(z.string()) })),
  decisions: z.array(z.strictObject({ summary: z.string(), evidenceSegmentIds: evidence })),
  openQuestions: z.array(z.strictObject({ question: z.string(), evidenceSegmentIds: evidence })),
  actions: z.array(
    z.strictObject({
      title: z.string().describe("The task itself, starting with a verb"),
      owner: z.enum(["self", "other"]).describe('"self" only for what the user will do'),
      assigneeName: z.string().describe('Who, for "other", if named. Otherwise ""'),
      dueDate: z.string().describe('YYYY-MM-DD, only if said. Otherwise ""'),
      estimateMin: z.number().describe("Minutes, only if said. Otherwise 0"),
      notes: z.string().describe('Detail needed to do it. Otherwise ""'),
      evidenceSegmentIds: evidence,
    }),
  ),
  followUps: z.array(
    z.strictObject({
      title: z.string().describe("A name for the next meeting"),
      suggestedDate: z.string().describe('YYYY-MM-DD, only if said. Otherwise ""'),
      suggestedStartTime: z.string().describe('24-hour HH:MM, only if said. Otherwise ""'),
      durationMin: z.number().describe("Minutes, only if said. Otherwise 0"),
      notes: z.string().describe('What it is for. Otherwise ""'),
      evidenceSegmentIds: evidence,
    }),
  ),
});

const ids = z.array(z.number());

// The fixed shape of notes as Cal keeps them. Absent means it wasn't said.
export const meetingNoteStructuredSchema = z.object({
  overview: z.string(),
  sections: z.array(z.object({ heading: z.string(), bullets: z.array(z.string()) })),
  decisions: z.array(z.object({ summary: z.string(), evidenceSegmentIds: ids })),
  openQuestions: z.array(z.object({ question: z.string(), evidenceSegmentIds: ids })),
  actions: z.array(
    z.object({
      title: z.string(),
      owner: z.enum(["self", "other"]),
      assigneeName: z.string().optional(),
      dueDate: z.string().optional(),
      estimateMin: z.number().optional(),
      notes: z.string().optional(),
      evidenceSegmentIds: ids,
    }),
  ),
  followUps: z.array(
    z.object({
      title: z.string(),
      suggestedDate: z.string().optional(),
      suggestedStartTime: z.string().optional(),
      durationMin: z.number().optional(),
      notes: z.string().optional(),
      evidenceSegmentIds: ids,
    }),
  ),
});
export type MeetingNoteStructured = z.infer<typeof meetingNoteStructuredSchema>;

// The `schema` of the AiRunRequest for notes.
export const meetingNotesJsonSchema = () => ({
  name: "meeting_notes",
  schema: strictJsonSchema(wireNotes),
});

// More than any meeting needs, so a runaway answer can't fill the window or the database.
const MAX_ITEMS = 60;
const MAX_EVIDENCE = 8;

const paragraph = (text: string, max: number) => text.trim().slice(0, max).trim();
const line = (text: string, max = 300) => paragraph(text.replace(/\s+/g, " "), max);

function day(text: string) {
  const at = new Date(`${text.trim()}T00:00:00Z`);
  // Checked by writing it back: some engines read February 30 as March 2.
  const real = !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === text.trim();
  return real ? text.trim() : undefined;
}
function clock(text: string) {
  const [, hour, minute] = /^(\d{1,2}):(\d{2})$/.exec(text.trim()) ?? [];
  if (hour === undefined || Number(hour) > 23 || Number(minute) > 59) return undefined;
  return `${hour.padStart(2, "0")}:${minute}`;
}
const minutes = (value: number) =>
  Number.isFinite(value) && value >= 1 && value <= 24 * 60 ? Math.round(value) : undefined;

// `fields` without those that have nothing in them.
const given = <T extends Record<string, string | number | undefined>>(fields: T) =>
  Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined && value !== ""),
  ) as { [K in keyof T]?: NonNullable<T[K]> };

/**
 * A model's answer as notes. Evidence may only point at `segmentIds`, the lines the model was
 * shown. An action or follow-up with no such line is dropped: it would be offered to the user
 * as something that was said. So are dates, times and lengths that aren't real, and anything
 * left empty.
 */
export function parseMeetingNotes(
  json: unknown,
  segmentIds: ReadonlySet<number>,
): MeetingNoteStructured {
  const parsed = wireNotes.safeParse(json);
  if (!parsed.success) throw new AiError("invalid_output");
  const { overview, sections, decisions, openQuestions, actions, followUps } = parsed.data;
  const cited = (list: readonly number[]) =>
    [...new Set(list)].filter((id) => segmentIds.has(id)).slice(0, MAX_EVIDENCE);
  return {
    overview: paragraph(overview, 4000),
    sections: sections
      .map(({ heading, bullets }) => ({
        heading: line(heading, 120),
        bullets: bullets
          .map((each) => line(each, 1000))
          .filter(Boolean)
          .slice(0, MAX_ITEMS),
      }))
      .filter(({ heading, bullets }) => heading && bullets.length > 0)
      .slice(0, 20),
    decisions: decisions
      .map((each) => ({
        summary: line(each.summary, 1000),
        evidenceSegmentIds: cited(each.evidenceSegmentIds),
      }))
      .filter(({ summary }) => summary)
      .slice(0, MAX_ITEMS),
    openQuestions: openQuestions
      .map((each) => ({
        question: line(each.question, 1000),
        evidenceSegmentIds: cited(each.evidenceSegmentIds),
      }))
      .filter(({ question }) => question)
      .slice(0, MAX_ITEMS),
    actions: actions
      .map((each) => ({
        title: line(each.title),
        owner: each.owner,
        ...given({
          assigneeName: each.owner === "other" ? line(each.assigneeName, 100) : undefined,
          dueDate: day(each.dueDate),
          estimateMin: minutes(each.estimateMin),
          notes: paragraph(each.notes, 2000),
        }),
        evidenceSegmentIds: cited(each.evidenceSegmentIds),
      }))
      .filter(({ title, evidenceSegmentIds }) => title && evidenceSegmentIds.length > 0)
      .slice(0, MAX_ITEMS),
    followUps: followUps
      .map((each) => ({
        title: line(each.title),
        ...given({
          suggestedDate: day(each.suggestedDate),
          suggestedStartTime: clock(each.suggestedStartTime),
          durationMin: minutes(each.durationMin),
          notes: paragraph(each.notes, 2000),
        }),
        evidenceSegmentIds: cited(each.evidenceSegmentIds),
      }))
      .filter(({ title, evidenceSegmentIds }) => title && evidenceSegmentIds.length > 0)
      .slice(0, MAX_ITEMS),
  };
}
