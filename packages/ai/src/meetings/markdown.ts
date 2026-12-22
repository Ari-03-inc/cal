import { timestampOf } from "./prompt";
import type { MeetingNoteStructured } from "./schema";

export { timestampOf };

// Notes as Markdown: the same notes always give the same text.

export interface NotesMeta {
  title: string;
  // When it was held, in words.
  when: string;
  templateName?: string;
}

const list = (title: string, items: readonly string[]) =>
  items.length === 0 ? [] : [`## ${title}`, items.map((item) => `- ${item}`).join("\n")];

type Segments = readonly { id: number; startMs: number }[];

// Writes the times that evidence points to.
function citing(segments: Segments) {
  const starts = new Map(segments.map(({ id, startMs }) => [id, startMs]));
  return (ids: readonly number[]) => {
    const times = ids
      .flatMap((id) => starts.get(id) ?? [])
      .sort((a, b) => a - b)
      .map(timestampOf);
    return times.length === 0 ? "" : ` (${[...new Set(times)].join(", ")})`;
  };
}

const opening = (title: string, about: readonly (string | undefined)[]) => {
  const line = about.filter(Boolean).join(" · ");
  return [`# ${title.replace(/\s+/g, " ").trim()}`, ...(line ? [`_${line}_`] : [])];
};

// What the Summary panel shows: the notes but for what is to be done.
const summary = (notes: MeetingNoteStructured, cite: ReturnType<typeof citing>) => [
  ...(notes.overview ? [notes.overview] : []),
  ...notes.sections.flatMap(({ heading, bullets }) => list(heading, bullets)),
  ...list(
    "Decisions",
    notes.decisions.map((each) => each.summary + cite(each.evidenceSegmentIds)),
  ),
  ...list(
    "Open questions",
    notes.openQuestions.map((each) => each.question + cite(each.evidenceSegmentIds)),
  ),
];

/**
 * The part of the notes that may be synced. Action items and follow-ups are never in it: they
 * are on cards of their own, where the user may have changed or dismissed them.
 */
export const renderSyncedSummaryMarkdown = (
  notes: MeetingNoteStructured,
  segments: Segments,
  { title, templateName }: Omit<NotesMeta, "when">,
): string =>
  `${[...opening(title, [templateName]), ...summary(notes, citing(segments))].join("\n\n")}\n`;

// `segments` give the times evidence points to.
export function renderMeetingNotesMarkdown(
  notes: MeetingNoteStructured,
  segments: Segments,
  { title, when, templateName }: NotesMeta,
): string {
  const cite = citing(segments);
  const action = ({
    title: what,
    assigneeName,
    dueDate,
    evidenceSegmentIds,
  }: MeetingNoteStructured["actions"][number]) =>
    `${assigneeName ? `${assigneeName}: ` : ""}${what}${dueDate ? `, due ${dueDate}` : ""}${cite(evidenceSegmentIds)}`;
  const own = notes.actions.filter(({ owner }) => owner === "self");
  const others = notes.actions.filter(({ owner }) => owner === "other");
  return `${[
    ...opening(title, [when, templateName]),
    ...summary(notes, cite),
    ...list("Your action items", own.map(action)),
    ...list("Waiting on others", others.map(action)),
    ...list(
      "Follow-up meetings",
      notes.followUps.map(
        ({ title: what, suggestedDate, suggestedStartTime, evidenceSegmentIds }) => {
          const at = [suggestedDate, suggestedStartTime].filter(Boolean).join(" ");
          return `${what}${at ? `, ${at}` : ""}${cite(evidenceSegmentIds)}`;
        },
      ),
    ),
  ].join("\n\n")}\n`;
}

const CUT = "\n\n_Shortened to fit._\n";
const bytes = (text: string) => new TextEncoder().encode(text).length;

/**
 * `markdown` in at most `maxBytes` of UTF-8. What doesn't fit goes from the end, by whole
 * lines where it can, with a note that something is missing.
 */
export function truncateSyncedMarkdown(markdown: string, maxBytes = 32_768): string {
  if (bytes(markdown) <= maxBytes) return markdown;
  const room = maxBytes - bytes(CUT);
  let kept = "";
  let size = 0;
  // By code point, so no character is cut in half.
  for (const character of markdown) {
    size += bytes(character);
    if (size > room) break;
    kept += character;
  }
  const end = kept.lastIndexOf("\n");
  // A single enormous line is cut inside rather than dropped.
  if (end > kept.length / 2) kept = kept.slice(0, end);
  // A heading with nothing left under it.
  kept = kept.trimEnd().replace(/\n#+ [^\n]*$/, "");
  return room > 0 ? `${kept.trimEnd()}${CUT}` : "";
}
