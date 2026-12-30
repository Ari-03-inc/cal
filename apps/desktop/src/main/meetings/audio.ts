import { lstatSync, readFileSync, rmSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isObject } from "../ai/input";
import type { AudioTrack } from "../calaudio";
import { MeetingsError, TranscriptionError } from "./errors";
import { isMeetingId } from "./input";

/*
 * A recording's own directory of audio, named by its meeting's id. Everything here goes by
 * that id and never by a stored path, so a damaged row, or a link in the way, can't lead
 * anywhere else.
 */

/**
 * The directory of meeting `id`'s audio, a real directory directly inside a real
 * `recordingsDir`; undefined when there is none. Throws whatever `refuse` makes for
 * anything else.
 */
function recordingDir(recordingsDir: string, id: string, refuse: () => Error) {
  const root = resolve(recordingsDir);
  const dir = join(root, id);
  if (!isMeetingId(id) || dirname(dir) !== root) throw refuse();
  for (const each of [root, dir]) {
    const found = lstatSync(each, { throwIfNoEntry: false });
    if (!found) return undefined;
    // False for a link, even one to a directory.
    if (!found.isDirectory()) throw refuse();
  }
  return dir;
}

// Deletes a recording's directory, and never anything else.
export function deleteRecordingAudio(recordingsDir: string, id: string) {
  const dir = recordingDir(
    recordingsDir,
    id,
    () => new MeetingsError("invalid_path", "Cal couldn't safely delete this recording's audio."),
  );
  if (dir) rmSync(dir, { recursive: true, force: true });
}

export interface AudioSegment {
  track: AudioTrack;
  wavPath: string;
  startOffsetMs: number;
  durationMs: number;
}

const MANIFEST_MAX = 20_000_000;

const gone = () => new TranscriptionError("audio_missing", "This recording's audio is gone.");
const damaged = () =>
  new TranscriptionError("audio_damaged", "This recording's audio files can't be read.");

const isTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

// The audio files of meeting `id`, as its manifest lists them, each checked to be a plain
// file right there. Throws a TranscriptionError when any is missing, or none are listed: only a
// recording with audio is ever given a manifest to read.
export function readAudioSegments(recordingsDir: string, id: string): AudioSegment[] {
  const dir = recordingDir(recordingsDir, id, damaged);
  if (!dir) throw gone();
  const file = join(dir, "manifest.json");
  const listing = lstatSync(file, { throwIfNoEntry: false });
  if (!listing) throw gone();
  // Not a plain file for a link, even one to a manifest.
  if (!listing.isFile() || listing.size > MANIFEST_MAX) throw damaged();
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw damaged();
  }
  if (!isObject(manifest) || manifest.version !== 1 || !Array.isArray(manifest.segments))
    throw damaged();
  if (manifest.segments.length === 0) throw damaged();
  return manifest.segments.map((segment: unknown): AudioSegment => {
    if (!isObject(segment)) throw damaged();
    const { track, file: name, startOffsetMs, durationMs } = segment;
    if (track !== "mic" && track !== "app") throw damaged();
    // A name alone: no separators, and nothing hidden.
    if (typeof name !== "string" || !/^\w[\w.-]*\.wav$/.test(name)) throw damaged();
    if (!isTime(startOffsetMs) || !isTime(durationMs)) throw damaged();
    const wavPath = join(dir, name);
    const found = lstatSync(wavPath, { throwIfNoEntry: false });
    if (!found) throw gone();
    if (!found.isFile()) throw damaged();
    return { track, wavPath, startOffsetMs, durationMs };
  });
}

const SCAN_BYTES = 1 << 20;

// Where a WAV file's samples are, or undefined for one that can't be read as a WAV file.
async function findSamples(file: FileHandle) {
  const { size } = await file.stat();
  const header = await readAt(file, 0, 12);
  if (header.toString("latin1", 0, 4) !== "RIFF" || header.toString("latin1", 8) !== "WAVE")
    return undefined;
  for (let at = 12; at + 8 < size; ) {
    const chunk = await readAt(file, at, 8);
    const length = chunk.readUInt32LE(4);
    at += 8;
    // One whose writer never got to fill in the length runs to the end.
    if (chunk.toString("latin1", 0, 4) === "data")
      return { start: at, end: length === 0 ? size : Math.min(size, at + length) };
    // Chunks are padded to an even length.
    at += length + (length % 2);
  }
  return undefined;
}

async function readAt(file: FileHandle, at: number, length: number) {
  const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, at);
  return buffer.subarray(0, bytesRead);
}

/**
 * Whether a WAV file holds nothing but zeros, as a muted track does, so there was nothing in
 * it to hear. False for one that can't be read as a WAV file, or has no samples: that says
 * nothing about what was said.
 */
export async function isSilentWav(wavPath: string): Promise<boolean> {
  const file = await open(wavPath, "r");
  try {
    const found = await findSamples(file);
    if (!found) return false;
    for (let at = found.start; at < found.end; ) {
      const samples = await readAt(file, at, Math.min(SCAN_BYTES, found.end - at));
      if (samples.length === 0 || samples.some((byte) => byte !== 0)) return false;
      at += samples.length;
    }
    return true;
  } finally {
    await file.close();
  }
}

// 20 ms of calaudio's 16 kHz mono 16-bit audio.
const FRAME = 320;
// Speech lasts for more frames than this, and a click doesn't.
const SPOKEN_FRAMES = 5;
// Two ways to measure a frame, since each misses something: how loud it is, which rumble
// drowns, and how much it changes from sample to sample, which hiss does. `audible` is the
// least for speech: the faintest tried was at 33 and 16, and a silent microphone's own noise at
// 1. `standsOut` is how far it is above the quietest tenth of the frames, its own pauses
// included: the hardest speech tried was at 2.7 and 2.1, and the noise of a room at 2.3 and 1.2.
const MEASURES = [
  { of: (samples: Int16Array, at: number) => samples[at] ?? 0, audible: 10, standsOut: 2.5 },
  {
    of: (samples: Int16Array, at: number) => (samples[at] ?? 0) - (samples[at - 1] ?? 0),
    audible: 4,
    standsOut: 1.6,
  },
];
// Shorter files may have no pauses to compare with.
const PAUSES_FRAMES = 250;

/**
 * Whether one of calaudio's files has any sound in it that could be speech. Models that run
 * here make up whole sentences for silence, a click or the noise of a room. True for a file
 * that can't be read, which is for its engine to say.
 */
export async function mayHaveSpeech(wavPath: string): Promise<boolean> {
  const file = await open(wavPath, "r");
  try {
    const found = await findSamples(file);
    if (!found) return true;
    const bytes = await readAt(file, found.start, found.end - found.start);
    const samples = new Int16Array(bytes.length >> 1);
    for (let i = 0; i < samples.length; i++) samples[i] = bytes.readInt16LE(i * 2);
    return MEASURES.some(({ of, audible, standsOut }) => {
      const levels: number[] = [];
      for (let from = 0; from + FRAME <= samples.length; from += FRAME) {
        let energy = 0;
        for (let at = from + 1; at < from + FRAME; at++) energy += of(samples, at) ** 2;
        levels.push(Math.sqrt(energy / FRAME));
      }
      levels.sort((a, b) => a - b);
      const loud = levels.at(-SPOKEN_FRAMES) ?? 0;
      const quiet =
        levels.length < PAUSES_FRAMES ? 0 : (levels[Math.floor(levels.length / 10)] ?? 0);
      return loud > Math.max(audible, quiet * standsOut);
    });
  } finally {
    await file.close();
  }
}
