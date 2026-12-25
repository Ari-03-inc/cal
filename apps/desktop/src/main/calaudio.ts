import { type ChildProcess, spawn } from "node:child_process";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";

export type AudioTrack = "mic" | "app";

export interface AudioPermissions {
  microphone: "notDetermined" | "authorized" | "denied" | "restricted";
  // Recording other apps needs macOS 14.2. macOS asks the first time and has no way to
  // tell whether it was allowed: a refused recording's app track is silent.
  systemAudioSupported: boolean;
  // Apple's on-device transcription needs macOS 26.
  speechAnalyzerSupported: boolean;
  osVersion: string;
}

export interface AudioApp {
  pid: number;
  bundleId: string;
  name: string;
  // A browser plays every tab through one process, so recording it records them all.
  isBrowser: boolean;
  audioActive: boolean;
}

export interface AudioInput {
  uid: string;
  name: string;
  isDefault: boolean;
  sampleRate: number;
}

export type RecordingTarget =
  | { kind: "app"; pid: number; bundleId?: string }
  | { kind: "all_mac_audio" };

export interface StartOptions {
  // A directory for this recording alone, inside the client's recordings directory.
  outputDir: string;
  // Whose sound to record beside the microphone; the microphone alone when absent.
  target?: RecordingTarget;
  // An AudioInput's uid; the Mac's default input, followed as it changes, when absent.
  micUid?: string;
  micMuted?: boolean;
}

export interface RecordingStatus {
  // "failed" once a recording's storage was given up on: `stop` ends it.
  state: "idle" | "recording" | "paused" | "failed";
  // Time recorded, not counting pauses.
  elapsedMs: number;
  micMuted: boolean;
  manifestPath?: string;
}

export interface SegmentRecord {
  track: AudioTrack;
  index: number;
  // The WAV file's name within the recording's directory.
  file: string;
  // On the recording's timeline, which both tracks share and pauses take no room on.
  startOffsetMs: number;
  endOffsetMs: number;
  durationMs: number;
  sampleCount: number;
}

// manifest.json in a recording's directory.
export interface RecordingManifest {
  version: 1;
  // "recording" also describes one whose process died; `recover` finishes it.
  state: "recording" | "stopped" | "recovered";
  sampleRate: number;
  startedAt: string;
  durationMs: number;
  tracks: AudioTrack[];
  pauses: { atMs: number; durationMs: number }[];
  segments: SegmentRecord[];
}

export interface AppleSpeechStatus {
  supported: boolean;
  available: boolean;
  // BCP 47 tags, e.g. "en-US".
  supportedLocales: string[];
  installedLocales: string[];
}

export interface AppleTranscriptSegment {
  text: string;
  startMs: number;
  endMs: number;
  // 0 to 1.
  confidence?: number;
}

export interface AppleTranscript {
  locale: string;
  segments: AppleTranscriptSegment[];
}

export type CalAudioEvent =
  | {
      event: "levels";
      // Loudness, 0 to 1.
      mic: number;
      app: number;
      elapsedMs: number;
      paused: boolean;
      micMuted: boolean;
    }
  | {
      event: "segment";
      track: AudioTrack;
      index: number;
      path: string;
      startMs: number;
      endMs: number;
    }
  // No audio arrives at all: the app isn't running or playing, or its device is gone. Sent
  // again if the reason changes.
  | { event: "stalled"; track: AudioTrack; reason: string }
  // Audio arrives with nothing in it. On the app track that can be a quiet call, or system
  // audio access having been refused, which macOS doesn't report. Never sent while muted.
  | { event: "silent"; track: AudioTrack; reason: string }
  // The end of a "stalled" or "silent".
  | { event: "recovered"; track: AudioTrack; kind: "silent" | "stalled" }
  // Audio lost because the Mac couldn't keep up, counted at the source's own sample rate.
  | { event: "overflow"; track: AudioTrack; droppedFrames: number }
  // "write_failed": the disk refuses writes; they are kept and retried. "storage_failed":
  // the recording has ended, and `recover` finishes what reached the disk.
  | {
      event: "error";
      code: "write_failed" | "storage_failed";
      manifestPath: string;
      message: string;
    }
  | { event: "routeChanged"; deviceName: string }
  | { event: "stopped"; manifestPath: string; durationMs: number }
  // The helper died, along with any recording. Sent by this client, not the helper.
  | { event: "exited" };

/*
 * A failure with calaudio's code for it, e.g. "microphone_denied" or "asset_unavailable", or
 * this client's own: "timeout", "cancelled", "exited", "closed" or "invalid_path".
 */
export class CalAudioError extends Error {
  override name = "CalAudioError";
  constructor(
    message: string,
    readonly code: string,
    // With "storage_failed": the manifest of what was saved, for `recover`.
    readonly manifestPath?: string,
  ) {
    super(message);
  }
}

export interface CallOptions {
  // How long to wait for the reply, instead of the method's usual time.
  timeoutMs?: number;
  // Gives up on the call, which then rejects with "cancelled".
  signal?: AbortSignal;
}

const QUICK = 10_000;
const SLOW = 30_000;
/*
 * How long each method may take before its call rejects with "timeout". The helper may
 * still carry out a call given up on, so check `status` before trying again.
 */
const TIMEOUTS = {
  permissions: QUICK,
  // Waits for the person to answer macOS.
  requestMicAccess: Number.POSITIVE_INFINITY,
  listApps: QUICK,
  listInputs: QUICK,
  start: SLOW,
  pause: QUICK,
  resume: QUICK,
  setMicMuted: QUICK,
  stop: SLOW,
  status: QUICK,
  recover: SLOW,
  appleSpeechStatus: QUICK,
  transcribeApple: 120_000,
};
type Method = keyof typeof TIMEOUTS;

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };
type Message = {
  id?: number;
  result?: unknown;
  error?: string;
  code?: string;
  manifestPath?: string;
};

const EVENTS: ReadonlySet<string> = new Set<CalAudioEvent["event"]>([
  "levels",
  "segment",
  "stalled",
  "silent",
  "recovered",
  "overflow",
  "error",
  "routeChanged",
  "stopped",
]);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isEvent = (message: object): message is CalAudioEvent =>
  "event" in message && typeof message.event === "string" && EVENTS.has(message.event);

/**
 * Meeting recording through the `calaudio` Swift helper (native/calaudio), which speaks
 * JSON lines over stdio like calkit. The helper writes audio to files itself; none of it
 * passes through here. It starts on first use and restarts if it exits.
 */
export class CalAudio {
  private readonly root: string;
  private child: ChildProcess | undefined;
  private closing: Promise<void> | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(event: CalAudioEvent) => void>();

  // Files outside `recordingsDir` are refused, as is any reached through a link inside it.
  // `timeouts` replaces the usual time for some methods.
  constructor(
    private readonly binary: string,
    recordingsDir: string,
    private readonly timeouts: Partial<Record<Method, number>> = {},
  ) {
    this.root = resolve(recordingsDir);
  }

  permissions(options?: CallOptions) {
    return this.call<AudioPermissions>("permissions", {}, options);
  }

  // Asks for the microphone if that hasn't been answered yet.
  requestMicAccess(options?: CallOptions) {
    return this.call<AudioPermissions>("requestMicAccess", {}, options);
  }

  listApps(options?: CallOptions) {
    return this.call<AudioApp[]>("listApps", {}, options);
  }

  listInputs(options?: CallOptions) {
    return this.call<AudioInput[]>("listInputs", {}, options);
  }

  async start(input: StartOptions, options?: CallOptions) {
    const place = { outputDir: this.inside(input.outputDir, true), rootDir: this.root };
    return this.call<RecordingStatus & { micDevice: string }>(
      "start",
      { ...input, ...place },
      options,
    );
  }

  pause(options?: CallOptions) {
    return this.call<RecordingStatus>("pause", {}, options);
  }

  resume(options?: CallOptions) {
    return this.call<RecordingStatus>("resume", {}, options);
  }

  // Muted time stays in the recording as silence.
  setMicMuted(muted: boolean, options?: CallOptions) {
    return this.call<RecordingStatus>("setMicMuted", { muted }, options);
  }

  stop(options?: CallOptions) {
    return this.call<{ manifestPath: string; durationMs: number }>("stop", {}, options);
  }

  status(options?: CallOptions) {
    return this.call<RecordingStatus>("status", {}, options);
  }

  // Finishes the manifest of a recording cut short by a crash.
  async recover(outputDir: string, options?: CallOptions) {
    const place = { outputDir: this.inside(outputDir), rootDir: this.root };
    return this.call<RecordingManifest>("recover", place, options);
  }

  appleSpeechStatus(options?: CallOptions) {
    return this.call<AppleSpeechStatus>("appleSpeechStatus", {}, options);
  }

  // `startOffsetMs` is added to the transcript's times: a segment's place in its recording.
  // Transcriptions run one at a time, and the time spent waiting counts.
  async transcribeApple(
    input: { wavPath: string; locale?: string; startOffsetMs?: number },
    options?: CallOptions,
  ) {
    const place = { wavPath: this.inside(input.wavPath), rootDir: this.root };
    return this.call<AppleTranscript>("transcribeApple", { ...input, ...place }, options);
  }

  onEvent(listener: (event: CalAudioEvent) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // Whether the helper is running. It starts on first use.
  running() {
    return this.child !== undefined;
  }

  /**
   * Shuts the helper down when Cal quits, for good unless `reopen` follows. Closing its stdin has it finish any
   * recording and exit, which it does even if Cal is gone by then; it is killed if it
   * hasn't within `timeoutMs`.
   */
  close(timeoutMs = 5000) {
    this.closing ??= this.shutDown(timeoutMs);
    return this.closing;
  }

  // Undoes `close` once it is done, for a quit that was called off. Listeners were dropped,
  // so they have to be added again.
  async reopen() {
    await this.closing;
    this.closing = undefined;
  }

  private async shutDown(timeoutMs: number) {
    const child = this.child;
    if (child) {
      const gone = new Promise<void>((resolve) => child.once("close", () => resolve()));
      child.stdin?.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
      await gone;
      clearTimeout(timer);
    }
    this.listeners.clear();
  }

  /*
   * `path` if it is spelled plainly and lies within the recordings directory, with no links
   * on the way there. The helper checks again as it opens each part, since any of this may
   * change in between. `creating` makes the recordings directory itself if need be.
   */
  private inside(path: string, creating = false) {
    const { root } = this;
    const refuse = (why: string) => new CalAudioError(`${path} ${why}`, "invalid_path");
    const below = relative(root, path);
    const plain = isAbsolute(path) && !path.includes("\0") && resolve(path) === path;
    if (!plain || !below || below === ".." || below.startsWith(`..${sep}`))
      throw refuse(`is not in ${root}`);
    try {
      if (creating) mkdirSync(root, { recursive: true, mode: 0o700 });
      if (!lstatSync(root).isDirectory()) throw refuse("is reached through a link");
      // The part of the path that exists already must really be where it says.
      const real = realpathSync(root);
      let current = "";
      for (const name of below.split(sep)) {
        current = join(current, name);
        if (!lstatSync(join(root, current), { throwIfNoEntry: false })) break;
        if (realpathSync(join(root, current)) !== join(real, current))
          throw refuse("is reached through a link");
      }
    } catch (error) {
      if (error instanceof CalAudioError) throw error;
      throw refuse(`can't be used: ${error instanceof Error ? error.message : error}`);
    }
    return path;
  }

  // The helper's reply to `method`, typed by the caller to match calaudio's JSON.
  private async call<T>(
    method: Method,
    params: Record<string, unknown>,
    { signal, timeoutMs = this.timeouts[method] ?? TIMEOUTS[method] }: CallOptions = {},
  ) {
    if (this.closing) throw new CalAudioError("calaudio is closed", "closed");
    const cancelled = () => new CalAudioError(`${method} was cancelled`, "cancelled");
    if (signal?.aborted) throw cancelled();
    const child = this.launch();
    const id = this.nextId++;
    const send = (message: object) => child.stdin?.write(`${JSON.stringify(message)}\n`);
    let timer: NodeJS.Timeout | undefined;
    let abort: (() => void) | undefined;
    try {
      return await new Promise<T>((resolve, reject) => {
        const giveUp = (error: CalAudioError) => {
          this.pending.delete(id);
          // Only a transcription can be stopped part-way; a late reply is ignored.
          send({ method: "cancel", params: { id } });
          reject(error);
        };
        this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
        if (Number.isFinite(timeoutMs))
          timer = setTimeout(() => {
            giveUp(new CalAudioError(`${method} got no answer in ${timeoutMs} ms`, "timeout"));
          }, timeoutMs);
        abort = () => giveUp(cancelled());
        signal?.addEventListener("abort", abort, { once: true });
        send({ id, method, params });
      });
    } finally {
      clearTimeout(timer);
      if (abort) signal?.removeEventListener("abort", abort);
    }
  }

  private launch() {
    if (this.child) return this.child;
    const child = spawn(this.binary, [], { stdio: ["pipe", "pipe", "inherit"] });
    this.child = child;
    createInterface({ input: child.stdout }).on("line", (line) => this.receive(line));
    // A write that lost the race with an exit; "close" rejects its request.
    child.stdin.on("error", () => {});
    child.on("error", (error) => this.gone(child, error.message));
    // Unlike "exit", this waits for the last lines of output.
    child.on("close", () => this.gone(child, "calaudio exited"));
    return child;
  }

  private gone(child: ChildProcess, message: string) {
    if (this.child !== child) return;
    this.child = undefined;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const { reject } of pending) reject(new CalAudioError(message, "exited"));
    if (!this.closing) this.emit({ event: "exited" });
  }

  private emit(event: CalAudioEvent) {
    for (const listener of this.listeners) listener(event);
  }

  private receive(line: string) {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!isObject(message)) return;
    if (isEvent(message)) {
      this.emit(message);
      return;
    }
    const { id, result, error, code, manifestPath }: Message = message;
    const pending = id === undefined ? undefined : this.pending.get(id);
    if (!pending || id === undefined) return;
    this.pending.delete(id);
    if (error !== undefined)
      pending.reject(new CalAudioError(error, code ?? "failed", manifestPath));
    else pending.resolve(result);
  }
}
