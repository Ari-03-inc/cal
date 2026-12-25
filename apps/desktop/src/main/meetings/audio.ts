import { lstatSync, readFileSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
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

/**
 * Whether a WAV file holds nothing but zeros, as a muted track does, so there was nothing in
 * it to hear. False for one that can't be read as a WAV file, or has no samples: that says
 * nothing about what was said.
 */
export async function isSilentWav(wavPath: string): Promise<boolean> {
  const file = await open(wavPath, "r");
  try {
    const { size } = await file.stat();
    const read = async (at: number, length: number) => {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, at);
      return buffer.subarray(0, bytesRead);
    };
    const header = await read(0, 12);
    if (header.toString("latin1", 0, 4) !== "RIFF" || header.toString("latin1", 8) !== "WAVE")
      return false;
    for (let at = 12; at + 8 < size; ) {
      const chunk = await read(at, 8);
      const length = chunk.readUInt32LE(4);
      at += 8;
      if (chunk.toString("latin1", 0, 4) !== "data") {
        // Chunks are padded to an even length.
        at += length + (length % 2);
        continue;
      }
      // One whose writer never got to fill in the length runs to the end.
      const end = length === 0 ? size : Math.min(size, at + length);
      while (at < end) {
        const samples = await read(at, Math.min(SCAN_BYTES, end - at));
        if (samples.length === 0 || samples.some((byte) => byte !== 0)) return false;
        at += samples.length;
      }
      return true;
    }
    return false;
  } finally {
    await file.close();
  }
}
