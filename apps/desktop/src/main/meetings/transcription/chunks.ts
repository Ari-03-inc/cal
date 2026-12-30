import type { TranscriptChunk, TranscriptionCall } from "@cal/ai";
import { isObject } from "../../ai/input";
import { TranscriptionError } from "../errors";

// Reading what engines answer, checked to be what it should be.

export const cancelled = () =>
  new TranscriptionError("cancelled", "The transcription was stopped.");
export const unreadable = () =>
  new TranscriptionError("invalid_output", "The transcription engine's answer couldn't be read.");

const isTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const time = (value: unknown, scale: number) => {
  if (!isTime(value)) throw unreadable();
  return Math.round(value * scale);
};

/**
 * One line of a transcript, moved to its place in the recording. `scale` turns the engine's
 * times into milliseconds. Throws when its times or text aren't what they should be.
 */
export function chunk(
  { speaker, startOffsetMs }: TranscriptionCall,
  said: { start: unknown; end: unknown; text: unknown; confidence?: unknown },
  scale = 1,
): TranscriptChunk {
  const { start, end, text, confidence } = said;
  if (typeof text !== "string") throw unreadable();
  return {
    speaker,
    startMs: startOffsetMs + time(start, scale),
    endMs: startOffsetMs + time(end, scale),
    text,
    ...(typeof confidence === "number" && confidence >= 0 && confidence <= 1 && { confidence }),
  };
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw unreadable();
  }
}
export const list = (value: unknown): Record<string, unknown>[] => {
  if (!Array.isArray(value) || !value.every(isObject)) throw unreadable();
  return value;
};

// "en" for "en-US".
export const languageOf = (tag: string) => tag.split("-")[0]?.toLowerCase() ?? tag;

// Text without any times spans the file.
export const whole = (call: TranscriptionCall, text: unknown) =>
  chunk(call, { start: 0, end: call.durationMs, text });

// Its lines with times, or its whole text when it gave that without any.
export function linesOrWhole(call: TranscriptionCall, lines: TranscriptChunk[], text: unknown) {
  if (lines.some((line) => line.text.trim())) return lines;
  if (typeof text !== "string") throw unreadable();
  return text.trim() ? [whole(call, text)] : [];
}

// A silence this long between two words starts a new line of the transcript.
const PAUSE_MS = 800;
/**
 * `text` in lines that end with a sentence or before a pause, going by the times of its words.
 * Each line is cut out of the text itself, so none of it is lost or spaced differently when a
 * word has no times or isn't spelled the way it is in the text.
 */
export function linesOf(
  call: TranscriptionCall,
  { text, words }: Record<string, unknown>,
  scale: number,
): TranscriptChunk[] {
  if (typeof text !== "string") throw unreadable();
  const lines: { from: number; start: number; end: number }[] = [];
  let at = 0;
  for (const word of list(words ?? [])) {
    const said = typeof word.text === "string" ? word.text.trim() : "";
    const found = said === "" ? -1 : text.indexOf(said, at);
    if (found < 0 || !isTime(word.start) || !isTime(word.end)) continue;
    const start = word.start * scale;
    const end = word.end * scale;
    const line = lines.at(-1);
    const sentenceOver = /[.!?…。！？]["'”’)\]]*\s*$/.test(text.slice(line?.from, found));
    if (!line || sentenceOver || start - line.end > PAUSE_MS)
      lines.push({ from: found, start, end });
    else line.end = Math.max(line.end, end);
    at = found + said.length;
  }
  if (lines.length === 0) return [whole(call, text)];
  return lines.map(({ from, start, end }, index) =>
    chunk(call, { start, end, text: text.slice(index === 0 ? 0 : from, lines[index + 1]?.from) }),
  );
}
