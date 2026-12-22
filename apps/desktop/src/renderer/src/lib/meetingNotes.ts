import { meetingNoteStructuredSchema } from "@cal/ai";
import { type ExternalChange, syncedSummaryMarkdown, useTable } from "@cal/app-core";
import type { ExternalEvent } from "@cal/calendar-source";
import type { DayKey } from "@cal/domain";
import { useEffect, useMemo, useState } from "react";
import type {
  Meeting,
  MeetingDetail,
  MeetingNotes,
  MeetingProposal,
  MeetingTemplateInput,
  NotesPrefs,
  NotesState,
  ProposalPatch,
  SummarizeOptions,
  TranscriptMatch,
} from "../../../shared/meetings";
import { attempt, eventRef, meetingsErrorMessage, useMeetingsState } from "./meetings";
import {
  formatDuration,
  formatMinuteRange,
  formatMinutes,
  formatMonthDay,
  formatWeekdayMonthDay,
} from "./time";
import { showToast } from "./toast";
import { openMeetingNotes } from "./ui";
import { zonedDayKey, zonedMinutes } from "./zones";

/*
 * Recorded meetings and their notes as this window sees them. Main keeps them
 * (main/meetings); these hooks read them again whenever it says something changed.
 */

type Loaded<T> = { value: T; failed: false } | { value: undefined; failed: boolean };

// What `read` gives, again whenever `key` or a stored meeting changes. The last value stays
// until the next one is here, unless the key is another.
function useStored<T>(key: string, read: () => Promise<T>): Loaded<T> {
  const revision = useMeetingsState()?.revision;
  const [state, setState] = useState<{ key: string; loaded: Loaded<T> }>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for `read`.
  useEffect(() => {
    let current = true;
    const settle = (loaded: Loaded<T>) => {
      if (current) setState({ key, loaded });
    };
    read().then(
      (value) => settle({ value, failed: false }),
      () => settle({ value: undefined, failed: true }),
    );
    return () => {
      current = false;
    };
  }, [key, revision]);
  return state?.key === key ? state.loaded : { value: undefined, failed: false };
}

// Every meeting recorded or planned, newest first.
export const useMeetings = (): Loaded<Meeting[]> =>
  useStored("all", () => window.cal.meetings.listMeetings());

// One meeting with its transcript, notes and proposals. Null when it is gone.
export const useMeeting = (id: string): Loaded<MeetingDetail | null> =>
  useStored(id, async () => (await window.cal.meetings.getMeeting(id)) ?? null);

// The meeting kept here for an event, if there is one.
export function useMeetingOf(event: ExternalEvent): Meeting | undefined {
  const { end: _end, ...ref } = eventRef(event);
  const hint = { ...ref, title: event.title };
  return useStored(JSON.stringify(hint), () => window.cal.meetings.findForEvent(hint)).value;
}

const SEARCH_MS = 150;

// The lines that match `query`, in one meeting or in all of them. Undefined without a query
// or while the first answer to one is on its way.
export function useTranscriptSearch(query: string, meetingId?: string) {
  const revision = useMeetingsState()?.revision;
  const [found, setFound] = useState<{ query: string; matches: TranscriptMatch[] }>();
  const text = query.trim();
  // biome-ignore lint/correctness/useExhaustiveDependencies: a changed transcript is searched again.
  useEffect(() => {
    if (!text) return setFound(undefined);
    let current = true;
    const settle = (matches: TranscriptMatch[]) => {
      if (current) setFound({ query: text, matches });
    };
    const timer = setTimeout(() => {
      window.cal.meetings.searchTranscripts(text, meetingId).then(settle, () => settle([]));
    }, SEARCH_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [text, meetingId, revision]);
  return text ? found : undefined;
}

/**
 * `text` cut into the parts a search for `query` matched and the rest. Like the search
 * itself: words match from their start, whatever their case.
 */
export function highlighted(text: string, query: string): { text: string; match: boolean }[] {
  const words = query
    .split(/\s+/)
    .map((word) => (word.match(/[\p{L}\p{N}\p{M}]+/gu) ?? []).join("[^\\p{L}\\p{N}]+"))
    .filter(Boolean);
  if (words.length === 0) return [{ text, match: false }];
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}\\p{M}])(${words.join("|")})`, "giu");
  // Split by one group, every second part is a match.
  return text
    .split(pattern)
    .map((part, index) => ({ text: part, match: index % 2 === 1 }))
    .filter((part) => part.text !== "");
}

// The templates and preferences for notes, and those being made; null until loaded.
export function useNotesState(): NotesState | null {
  const [state, setState] = useState<NotesState | null>(null);
  useEffect(() => {
    // A change is newer than the answer to `notesState()`, so it wins even if it comes first.
    let settled = false;
    const stop = window.cal.meetings.onNotesChange((next) => {
      settled = true;
      setState(next);
    });
    window.cal.meetings.notesState().then(
      (next) => {
        if (!settled) setState(next);
      },
      () => undefined,
    );
    return () => {
      settled = true;
      stop();
    };
  }, []);
  return state;
}

export const notesActions = {
  summarize: (meetingId: string, options: SummarizeOptions) =>
    attempt(window.cal.meetings.summarizeMeeting(meetingId, options)),
  cancel: (meetingId: string) => attempt(window.cal.meetings.cancelSummary(meetingId)),
  setPrefs: (patch: Partial<NotesPrefs>) => attempt(window.cal.meetings.setNotesPrefs(patch)),
  saveTemplate: (template: MeetingTemplateInput) =>
    attempt(window.cal.meetings.saveTemplate(template)),
  resetTemplate: (id: string) => attempt(window.cal.meetings.resetTemplate(id)),
  deleteTemplate: (id: string) => attempt(window.cal.meetings.deleteTemplate(id)),
  setStatus: (id: string, status: MeetingProposal["status"]) =>
    attempt(window.cal.meetings.setProposalStatus(id, status)),
  edit: (id: string, patch: ProposalPatch) =>
    attempt(window.cal.meetings.updateProposalPayload(id, patch)),
  savePersonal: (id: string, text: string) => attempt(window.cal.meetings.updateNotes(id, text)),
};

// Marking a proposal as added, as part of the step that adds it: ⌘Z offers it again.
export function markApplied(id: string): ExternalChange {
  const set = async (status: MeetingProposal["status"]) => {
    try {
      await window.cal.meetings.setProposalStatus(id, status);
    } catch (error) {
      // Gone with its meeting or since the notes were made again. What was added is undone
      // or redone all the same.
      const gone = typeof error === "object" && error !== null && "code" in error;
      if (!gone || error.code !== "not_found") throw error;
    }
  };
  return { run: () => set("applied"), inverse: () => set("pending") };
}

export const describeError = (error: unknown) =>
  error instanceof Error ? error.message : meetingsErrorMessage(error);

/**
 * The copy of `notes` on the user's other devices. `row` is that copy while there is one: it
 * may have been removed on another device. `markdown` is all that would be sent now, for the
 * user to read first: main refuses to send anything else. Undefined for notes that can't be.
 */
export function useSyncedSummary(
  meeting: MeetingDetail,
  notes: MeetingNotes | undefined,
  templateName: string | undefined,
) {
  const { rows } = useTable("meeting_notes");
  const { title, segments } = meeting;
  const markdown = useMemo(() => {
    const { success, data } = meetingNoteStructuredSchema.safeParse(notes?.structured);
    return success
      ? syncedSummaryMarkdown(data, segments, { title, ...(templateName && { templateName }) })
      : undefined;
  }, [notes?.structured, segments, title, templateName]);
  const row = notes && rows.find(({ uuid }) => uuid === notes.syncedNoteUuid);
  return { row, markdown, outdated: row !== undefined && row.markdown !== markdown };
}

// Opens the notes of an event: of its recording, else those to write before there is one.
export async function openEventNotes(event: ExternalEvent) {
  try {
    const { id } = await window.cal.meetings.planForEvent({
      ...eventRef(event),
      title: event.title,
    });
    openMeetingNotes({ meetingId: id });
  } catch (error) {
    showToast(describeError(error));
  }
}

const dayText = (day: DayKey, today: DayKey) =>
  day.slice(0, 4) === today.slice(0, 4)
    ? formatWeekdayMonthDay(day)
    : `${formatMonthDay(day)}, ${day.slice(0, 4)}`;

// "Wed, Oct 28, 10:45 AM · 32m"
export function meetingWhen(meeting: Meeting, zone: string, today: DayKey) {
  const start = new Date(meeting.startedAt);
  const minutes = Math.round(meeting.durationMs / 60_000);
  return `${dayText(zonedDayKey(start, zone), today)}, ${formatMinutes(zonedMinutes(start, zone))}${
    meeting.status === "planned"
      ? " · Not recorded yet"
      : minutes > 0
        ? ` · ${formatDuration(minutes)}`
        : ""
  }`;
}

// "Fri, Oct 30, 2–2:30 PM"
export function spanWhen(span: { start: string; end: string }, zone: string, today: DayKey) {
  const start = new Date(span.start);
  const from = zonedMinutes(start, zone);
  const length = Math.round((Date.parse(span.end) - start.getTime()) / 60_000);
  return `${dayText(zonedDayKey(start, zone), today)}, ${formatMinuteRange(from, from + length)}`;
}
