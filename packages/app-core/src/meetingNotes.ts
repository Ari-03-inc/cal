import {
  type MeetingNoteStructured,
  renderSyncedSummaryMarkdown,
  truncateSyncedMarkdown,
} from "@cal/ai";
import {
  MEETING_NOTE_MAX_BYTES,
  meetingNoteProblem,
  type SyncedRow,
  utf8Bytes,
  withoutLinks,
} from "@cal/backend/sync";
import type { ExternalEvent } from "@cal/calendar-source";
import { withoutCallLinks } from "@cal/domain";

/*
 * Meeting summaries the user sent to their other devices. The Mac writes them, one click at a
 * time; every device reads them. Only what is named here is ever synced: a summary's text,
 * its title and time, and which event it was.
 */

export type MeetingNote = SyncedRow<"meeting_notes">;

export interface MeetingNoteInput {
  title: string;
  // Epoch ms.
  startedAt: number;
  eventExternalId?: string;
  eventOccurrenceDate?: string;
  templateName?: string;
  markdown: string;
}

export class MeetingNoteTooLongError extends Error {
  override readonly name = "MeetingNoteTooLongError";
  constructor() {
    super("This summary is too long to sync.");
  }
}

// A link that joins a call becomes the service's name; any other goes.
const withoutUrls = (text: string) => withoutLinks(withoutCallLinks(text));
// Short enough for a field, in whole characters of up to 4 bytes.
const label = (text: string) => [...withoutUrls(text)].slice(0, 250).join("");

/**
 * The text of a summary as it is synced: only what the Summary panel shows, without links,
 * cut to fit. This is what the user is shown to approve, and what is then sent.
 */
export const syncedSummaryMarkdown = (
  notes: MeetingNoteStructured,
  segments: readonly { id: number; startMs: number }[],
  meta: { title: string; templateName?: string },
) => truncateSyncedMarkdown(withoutUrls(renderSyncedSummaryMarkdown(notes, segments, meta)));

/**
 * A summary's synced row. No field has a link in it, or anything else the server would refuse
 * (`meetingNoteProblem`). An event's id or date that isn't fit to sync is left out: the event
 * is then found by title and time.
 */
export function meetingNoteRow(input: MeetingNoteInput) {
  const markdown = withoutUrls(input.markdown);
  if (utf8Bytes(markdown) > MEETING_NOTE_MAX_BYTES) throw new MeetingNoteTooLongError();
  const fit = (field: "event_external_id" | "event_occurrence_date", value?: string) =>
    value && !meetingNoteProblem({ [field]: value }) ? value : undefined;
  return {
    title: label(input.title),
    meeting_started_at: input.startedAt,
    event_external_id: fit("event_external_id", input.eventExternalId),
    event_occurrence_date: fit("event_occurrence_date", input.eventOccurrenceDate),
    template_name: input.templateName && label(input.templateName),
    markdown,
  };
}

export const newestMeetingNotes = (notes: readonly MeetingNote[]) =>
  [...notes].sort(
    (a, b) => b.meeting_started_at - a.meeting_started_at || b.updated_at - a.updated_at,
  );

// How far a recording's start may be from an event's when no id links them.
const NEAR_MS = 15 * 60_000;
const plain = (title: string) => title.trim().toLocaleLowerCase();

/**
 * The summary of an event's meeting: by the event's own id and occurrence, else (iOS gives
 * events no shared id) by its title and a start within 15 minutes. Undefined when that fits
 * more than one meeting: a summary is never shown on an event it may not belong to.
 */
export function meetingNoteFor(
  notes: readonly MeetingNote[],
  event: Pick<ExternalEvent, "externalId" | "occurrenceDate" | "title" | "start">,
): MeetingNote | undefined {
  const start = Date.parse(event.start);
  const time = (date: string | undefined) => {
    const at = Date.parse(date ?? "");
    return Number.isNaN(at) ? undefined : at;
  };
  const occurrence = time(event.occurrenceDate);
  const near = (note: MeetingNote) => Math.abs(note.meeting_started_at - start) <= NEAR_MS;
  // First of all: one that names another occurrence isn't this one's, whatever else fits.
  const candidates = newestMeetingNotes(notes).filter((note) => {
    const held = time(note.event_occurrence_date);
    return held === undefined || occurrence === undefined || held === occurrence;
  });
  if (event.externalId !== undefined) {
    const own = candidates.find(
      (note) =>
        note.event_external_id === event.externalId &&
        (note.event_occurrence_date === undefined
          ? near(note)
          : time(note.event_occurrence_date) === (occurrence ?? start)),
    );
    if (own) return own;
  }
  const title = plain(event.title);
  const similar = candidates.filter(
    (note) =>
      title &&
      plain(note.title) === title &&
      near(note) &&
      // One that names another event isn't this one's.
      (event.externalId === undefined || note.event_external_id === undefined),
  );
  // The same meeting can have a summary per template. Those agree on everything that says
  // which meeting it was; two that don't are of two meetings, even if they began together.
  const meetings = new Set(
    similar.map((note) =>
      JSON.stringify([
        note.meeting_started_at,
        note.event_external_id,
        time(note.event_occurrence_date),
      ]),
    ),
  );
  return meetings.size === 1 ? similar[0] : undefined;
}
