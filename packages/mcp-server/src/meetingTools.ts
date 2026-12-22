import { toZonedOffsetIso } from "@cal/domain";
import { z } from "zod";
import { ToolError } from "./errors";
import { id } from "./schemas";
import { defineTool, READ_ONLY } from "./tool";
import type { CalMcpBackend, MeetingInfo, TranscriptSegment } from "./types";

/*
 * Meeting summaries and transcripts, read only and off by default. Whatever a backend
 * returns is copied field by field and cut to size here, so a recording's path or a whole
 * transcript can't slip out through a careless one.
 */

const PREVIEW_CHARS = 300;
const EXCERPT_CHARS = 500;
const NOTES_BYTES = 32 * 1024;
const PAGE_BYTES = 24 * 1024;
const MAX_SEGMENTS = 100;
const MAX_MATCHES = 25;

const encoder = new TextEncoder();
const bytesOf = (text: string) => encoder.encode(text).length;

const cutChars = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

// The longest start of `text` that fits in `max` bytes, in whole characters.
function cutBytes(text: string, max: number) {
  const bytes = encoder.encode(text);
  if (bytes.length <= max) return text;
  // While streaming, a character cut in half is held back rather than replaced.
  return new TextDecoder().decode(bytes.slice(0, max), { stream: true });
}

const infoOf = ({ id, title, startedAt, durationMs }: MeetingInfo, zone: string) => ({
  meetingId: id,
  title: cutChars(title, 300),
  startedAt: toZonedOffsetIso(new Date(startedAt), zone),
  durationMin: durationMs === undefined ? undefined : Math.round(durationMs / 60_000),
});

const segmentOf = ({ speaker, startMs, endMs }: TranscriptSegment, text: string) => ({
  speaker: speaker === "you" ? "You" : "Remote",
  startMs,
  endMs,
  text,
});

const notesOf = ({ meetings }: CalMcpBackend) => (meetings?.enabled ? meetings : undefined);

// Transcripts never leave the Mac they were made on.
const transcriptsOf = (backend: CalMcpBackend) => {
  const meetings = notesOf(backend);
  return backend.origin === "local_mcp" && meetings?.allowTranscripts ? meetings : undefined;
};

const words = z.string();
/*
 * The parts of a meeting's notes that sum it up. Zod builds a new object with only these
 * fields, so evidence, segments, paths and anything else a backend adds are left behind.
 */
const summarySchema = z.object({
  overview: words,
  sections: z.array(z.object({ heading: words, bullets: z.array(words) })).default([]),
  decisions: z.array(z.object({ summary: words })).default([]),
  openQuestions: z.array(z.object({ question: words })).default([]),
});

// The notes as data: on the Mac only, and only when they are what they should be and fit.
function summaryOf({ origin }: CalMcpBackend, structured: unknown) {
  if (origin !== "local_mcp") return undefined;
  const { data } = summarySchema.safeParse(structured);
  return data && bytesOf(JSON.stringify(data)) <= NOTES_BYTES ? data : undefined;
}

const off = () => new ToolError("NOT_FOUND", "Meeting access is turned off.");
const missing = () => new ToolError("NOT_FOUND", "There is no such meeting.");
const query = z.string().trim().min(1).max(200);

export const meetingTools = [
  defineTool({
    name: "list_meeting_notes",
    title: "List meeting notes",
    description: "The user's most recent meeting summaries, newest first, with a short preview.",
    scopes: ["meetings:read"],
    annotations: READ_ONLY,
    available: (backend) => notesOf(backend) !== undefined,
    input: z.strictObject({ limit: z.int().min(1).max(50).default(20) }),
    async run({ limit }, { backend }) {
      const meetings = notesOf(backend);
      if (!meetings) throw off();
      const [{ timeZone }, notes] = await Promise.all([
        backend.settings(),
        meetings.listNotes(limit),
      ]);
      return {
        meetings: notes.slice(0, limit).map((note) => ({
          ...infoOf(note, timeZone),
          preview: cutChars(note.summary, PREVIEW_CHARS),
        })),
      };
    },
  }),
  defineTool({
    name: "get_meeting_notes",
    title: "Get meeting notes",
    description:
      "One meeting's summary, as Markdown and, on the user's Mac, as data when it is small enough.",
    scopes: ["meetings:read"],
    annotations: READ_ONLY,
    available: (backend) => notesOf(backend) !== undefined,
    input: z.strictObject({ meetingId: id }),
    async run({ meetingId }, { backend }) {
      const meetings = notesOf(backend);
      if (!meetings) throw off();
      const [{ timeZone }, notes] = await Promise.all([
        backend.settings(),
        meetings.getNotes(meetingId),
      ]);
      if (!notes) throw missing();
      const markdown = cutBytes(notes.markdown, NOTES_BYTES);
      return {
        ...infoOf(notes, timeZone),
        markdown,
        truncated: markdown !== notes.markdown,
        summary: summaryOf(backend, notes.structured),
      };
    },
  }),
  defineTool({
    name: "search_meetings",
    title: "Search meetings",
    description: "Searches meeting titles and summaries, not what was said word for word.",
    scopes: ["meetings:read"],
    annotations: READ_ONLY,
    available: (backend) => notesOf(backend) !== undefined,
    input: z.strictObject({ query, limit: z.int().min(1).max(MAX_MATCHES).default(10) }),
    async run({ query, limit }, { backend }) {
      const meetings = notesOf(backend);
      if (!meetings) throw off();
      const [{ timeZone }, matches] = await Promise.all([
        backend.settings(),
        meetings.searchNotes(query, limit),
      ]);
      return {
        matches: matches.slice(0, limit).map((match) => ({
          ...infoOf(match, timeZone),
          excerpt: cutChars(match.excerpt, EXCERPT_CHARS),
        })),
      };
    },
  }),
  defineTool({
    name: "get_meeting_transcript",
    title: "Get a meeting transcript",
    description:
      "What was said in one meeting, a page at a time. Ask again with nextOffset for the rest.",
    scopes: ["meetings:transcripts:read"],
    annotations: READ_ONLY,
    available: (backend) => transcriptsOf(backend)?.getTranscript !== undefined,
    input: z.strictObject({
      meetingId: id,
      offset: z.int().min(0).default(0),
      limit: z.int().min(1).max(MAX_SEGMENTS).default(50),
    }),
    async run({ meetingId, offset, limit }, { backend }) {
      const [{ timeZone }, transcript] = await Promise.all([
        backend.settings(),
        transcriptsOf(backend)?.getTranscript?.(meetingId, { offset, limit }),
      ]);
      if (!transcript) throw missing();
      const segments: ReturnType<typeof segmentOf>[] = [];
      let left = PAGE_BYTES;
      for (const segment of transcript.segments.slice(0, limit)) {
        const size = bytesOf(segment.text);
        if (size > left && segments.length > 0) break;
        // Only a segment too long for a page of its own is cut.
        segments.push(segmentOf(segment, cutBytes(segment.text, left)));
        left -= size;
        if (left <= 0) break;
      }
      const next = offset + segments.length;
      return {
        ...infoOf(transcript, timeZone),
        offset,
        total: transcript.total,
        segments,
        ...(segments.length > 0 && next < transcript.total && { nextOffset: next }),
      };
    },
  }),
  defineTool({
    name: "search_transcripts",
    title: "Search transcripts",
    description: "Finds words said in the user's meetings, with a short excerpt of each match.",
    scopes: ["meetings:transcripts:read"],
    annotations: READ_ONLY,
    available: (backend) => transcriptsOf(backend)?.searchTranscripts !== undefined,
    input: z.strictObject({ query, limit: z.int().min(1).max(MAX_MATCHES).default(10) }),
    async run({ query, limit }, { backend }) {
      const [{ timeZone }, matches] = await Promise.all([
        backend.settings(),
        transcriptsOf(backend)?.searchTranscripts?.(query, limit),
      ]);
      if (!matches) throw off();
      return {
        matches: matches.slice(0, limit).map((match) => ({
          ...infoOf(match, timeZone),
          ...segmentOf(match.segment, cutChars(match.segment.text, EXCERPT_CHARS)),
        })),
      };
    },
  }),
];
