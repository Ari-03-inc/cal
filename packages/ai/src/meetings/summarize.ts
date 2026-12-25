import {
  buildMeetingNotesPrompt,
  buildMergePrompt,
  lineId,
  type MeetingContext,
  type PromptSegment,
  segmentLine,
} from "./prompt";
import { type MeetingNoteStructured, meetingNotesJsonSchema, parseMeetingNotes } from "./schema";
import type { MeetingTemplate } from "./templates";

/*
 * Makes notes from a transcript with whatever runs a request: `run` sends one and resolves
 * with the JSON it was answered with. A long transcript is summarized in parts that overlap a
 * little, then the parts' notes are made into one.
 */

// About 6,000 tokens: any model takes it, and little is lost in the middle.
export const CHUNK_CHARS = 24_000;
// Lines each part repeats from the one before, so nothing is cut off from its context.
const OVERLAP_LINES = 3;
// The most characters in a request that combines parts' notes, instructions and all.
export const MERGE_CHARS = 80_000;

/**
 * `segments` as lines in parts of at most `max` characters, each starting with the last few
 * lines of the one before. A single line longer than that is cut up, under the same id.
 */
export function chunkTranscript(
  segments: readonly PromptSegment[],
  max = CHUNK_CHARS,
  overlap = OVERLAP_LINES,
): string[][] {
  // The most one line may be, so that a part always has room for the overlap and more.
  const longest = Math.floor(max / (overlap + 2));
  const lines = segments
    .filter(({ text }) => text.trim())
    .flatMap((segment) => {
      const whole = segmentLine(segment);
      if (whole.length <= longest) return [whole];
      const head = whole.slice(0, whole.indexOf("] ") + 2);
      const body = whole.slice(head.length);
      const room = Math.max(1, longest - head.length);
      return Array.from(
        { length: Math.ceil(body.length / room) },
        (_, index) => head + body.slice(index * room, (index + 1) * room),
      );
    });
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let size = 0;
  for (const line of lines) {
    if (size + line.length + 1 > max && chunk.length > 0) {
      chunks.push(chunk);
      chunk = overlap > 0 ? chunk.slice(-overlap) : [];
      size = chunk.reduce((total, each) => total + each.length + 1, 0);
    }
    chunk.push(line);
    size += line.length + 1;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

const lengthOf = ({ system, prompt }: { system: string; prompt: string }) =>
  system.length + prompt.length;

// `notes` with the details at `detail` of their length and the commitments at `kept` of their
// number, each from 0 to 1.
function shortened(notes: MeetingNoteStructured, detail: number, kept: number) {
  const some = <T>(items: readonly T[], share: number) =>
    items.slice(0, Math.floor(items.length * share));
  const text = (value: string) => value.slice(0, Math.floor(value.length * detail));
  const brief = <T extends { notes?: string }>({ notes: about, ...item }: T) => ({
    ...item,
    ...(about && text(about) && { notes: text(about) }),
  });
  return {
    overview: text(notes.overview),
    sections: notes.sections
      .map(({ heading, bullets }) => ({ heading, bullets: some(bullets, detail) }))
      .filter(({ bullets }) => bullets.length > 0),
    openQuestions: some(notes.openQuestions, detail),
    decisions: some(notes.decisions, kept),
    actions: some(notes.actions, kept).map(brief),
    followUps: some(notes.followUps, kept).map(brief),
  };
}

/**
 * Each of `parts` short enough that any two fit in one request to combine them. Details go
 * first, then, if that isn't enough, the last of what was decided and promised.
 */
function fitting(
  parts: readonly MeetingNoteStructured[],
  merge: (parts: readonly MeetingNoteStructured[]) => { system: string; prompt: string },
) {
  const empty = lengthOf(merge([]));
  const room = Math.floor((MERGE_CHARS - empty) / 2);
  return parts.map((part) => {
    // As it is sent, with its tags and escaped.
    const fits = (notes: MeetingNoteStructured) => lengthOf(merge([notes])) - empty <= room;
    let notes = part;
    for (let detail = 1; detail > 0.05 && !fits(notes); detail *= 0.8)
      notes = shortened(part, detail * 0.8, 1);
    for (let kept = 1; kept > 0.01 && !fits(notes); kept *= 0.8)
      notes = shortened(part, 0, kept * 0.8);
    return notes;
  });
}

// `parts` in groups that each fit in one request. Any two fit (see `fitting`), so every group
// but a last one left over has at least two, and combining always ends.
function groups(
  parts: readonly MeetingNoteStructured[],
  merge: (parts: readonly MeetingNoteStructured[]) => { system: string; prompt: string },
) {
  const all: MeetingNoteStructured[][] = [];
  for (const part of parts) {
    const last = all.at(-1);
    if (last && lengthOf(merge([...last, part])) <= MERGE_CHARS) last.push(part);
    else all.push([part]);
  }
  return all;
}

// The lines `notes` point at: all that notes made from them may point at.
const evidenceIn = (parts: readonly MeetingNoteStructured[]) =>
  new Set(
    parts.flatMap(({ decisions, openQuestions, actions, followUps }) =>
      [...decisions, ...openQuestions, ...actions, ...followUps].flatMap(
        ({ evidenceSegmentIds }) => evidenceSegmentIds,
      ),
    ),
  );

export interface NotesRunRequest {
  system: string;
  prompt: string;
  schema: ReturnType<typeof meetingNotesJsonSchema>;
}

export interface SummarizeInput {
  meeting: MeetingContext;
  template: MeetingTemplate;
  segments: readonly PromptSegment[];
  personalNotes: string;
  run(request: NotesRunRequest): Promise<unknown>;
  // Requests finished, of those known to be needed.
  onProgress?(completed: number, total: number): void;
  signal?: AbortSignal;
}

export async function summarizeMeeting({
  meeting,
  template,
  segments,
  personalNotes,
  run,
  onProgress,
  signal,
}: SummarizeInput): Promise<MeetingNoteStructured> {
  const schema = meetingNotesJsonSchema();
  const chunks = chunkTranscript(segments);
  // Grows if the parts' notes turn out too long to combine in one request.
  let total = chunks.length + (chunks.length > 1 ? 1 : 0);
  let completed = 0;
  // `known` are the lines the prompt shows, or shows notes on: the answer may cite no others.
  const ask = async (prompt: { system: string; prompt: string }, known: ReadonlySet<number>) => {
    signal?.throwIfAborted();
    const notes = parseMeetingNotes(await run({ ...prompt, schema }), known);
    signal?.throwIfAborted();
    completed += 1;
    onProgress?.(completed, total);
    return notes;
  };
  const merge = (group: readonly MeetingNoteStructured[]) =>
    buildMergePrompt(meeting, template, group);
  onProgress?.(0, total);

  let parts: MeetingNoteStructured[] = [];
  for (const [index, lines] of chunks.entries())
    parts.push(
      await ask(
        buildMeetingNotesPrompt({
          meeting,
          template,
          lines,
          personalNotes,
          ...(chunks.length > 1 && { part: { index: index + 1, count: chunks.length } }),
        }),
        new Set(lines.map(lineId)),
      ),
    );
  while (parts.length > 1) {
    const combined: MeetingNoteStructured[] = [];
    const round = groups(fitting(parts, merge), merge);
    // This round's requests, and at least one more to combine what several groups give.
    total =
      completed + round.filter(({ length }) => length > 1).length + (round.length > 1 ? 1 : 0);
    for (const group of round) {
      const [only] = group;
      if (group.length === 1 && only) combined.push(only);
      else combined.push(await ask(merge(group), evidenceIn(group)));
    }
    parts = combined;
  }
  const [notes] = parts;
  if (!notes) throw new Error("There is no transcript to summarize.");
  return notes;
}
