import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  IDLE_RECORDING,
  isActive,
  type Meeting,
  type MeetingDetail,
  type MeetingEventHint,
  type MeetingPrefs,
  type MeetingsState,
  type PlannedEvent,
  type RecordingLevels,
  type RecordingState,
  type RecordingWarning,
  type StartRecordingInput,
} from "../../shared/meetings";
import { readJsonFile, writeJsonFile } from "../ai/files";
import type { CalAudio, CalAudioEvent, RecordingManifest } from "../calaudio";
import { deleteRecordingAudio } from "./audio";
import { codeOf, MeetingsError } from "./errors";
import { parsePrefs } from "./input";
import type { MeetingPatch, MeetingStore, NewMeeting, StoredMeeting } from "./store";

/*
 * Runs recordings: one at a time, through the calaudio helper, which writes the audio
 * itself. This keeps the state windows and the menu bar show, the meeting's row in step
 * with it, and finishes what a crash cut short.
 */

// What a recording needs of CalAudio, so a fixture launch can do without the helper.
export type AudioRecorder = Pick<
  CalAudio,
  | "permissions"
  | "requestMicAccess"
  | "listApps"
  | "listInputs"
  | "start"
  | "pause"
  | "resume"
  | "setMicMuted"
  | "stop"
  | "status"
  | "recover"
  | "onEvent"
  | "running"
  | "close"
  | "reopen"
>;

export interface RecordingOptions {
  audio: AudioRecorder;
  store: MeetingStore;
  // The directory CalAudio was given; each recording has one of its own in it.
  recordingsDir: string;
  prefsFile: string;
  now(): number;
  onChange(state: MeetingsState): void;
  onLevels(levels: RecordingLevels): void;
  // Opens System Settings where microphone access is given.
  openMicSettings(): void;
  // The model to transcribe a recording that is starting with.
  transcriptionModel?(): string;
  // What to use once it ends, when it started with `modelId`: the same one, or one on this
  // Mac if the user has turned away from the cloud meanwhile.
  modelAtEnd?(modelId: string): string;
  // A recording's transcript has been queued.
  onRecorded?(): void;
  // A meeting is about to be deleted; whatever is using its audio must stop.
  onDelete?(meetingId: string): void;
  // It is gone, along with its jobs.
  onDeleted?(meetingId: string): void;
  // Whose synced records this Mac holds, to say which notes have a copy among them.
  syncedAs?(): string | undefined;
}

interface Session {
  meetingId: string;
  // The meeting as it was planned, if it was, for a recording that never starts.
  planned?: StoredMeeting;
  dir: string;
  // The model chosen when it started: choosing a cloud one later doesn't upload this audio.
  modelId?: string;
  // Main's own copy of what windows see, less the derived parts.
  state: Omit<RecordingState, "warnings" | "paused">;
  warnings: Map<string, RecordingWarning>;
  // For the warnings that go away by themselves.
  timers: Map<string, NodeJS.Timeout>;
  scheduledEndAt?: number;
  // Whether the scheduled end has been brought up.
  asked: boolean;
  // The helper's answer to a `stop` under way, which a quit waits for too.
  stopping?: ReturnType<AudioRecorder["stop"]>;
  // Whether Cal has asked the helper to stop, answered or not.
  stopAsked: boolean;
  // How much was recorded, once the helper says it has finished. It can say so after the
  // `stop` that asked for it was given up on.
  finishedMs?: number;
  // What the meeting's row couldn't be given yet, to go with the next write.
  unsaved: MeetingPatch;
}

// How long news with no end of its own (a new microphone, lost audio) stays up.
const NEWS_MS = 10_000;
// How long a quit waits for the recording to be saved. The helper finishes it regardless.
const QUIT_MS = 5000;

const CUT_SHORT = "The recording was cut short. What was saved by then is kept.";
const UNRECOVERABLE = "The recording was cut short and couldn't be recovered.";
const NOTHING_SAVED = "Nothing was recorded.";
// Marks a recording to try again at the next launch: its audio is there, the helper wasn't.
const UNFINISHED =
  "Cal couldn't reach its audio recorder to finish this recording. It tries again when Cal next opens.";
// The row is left as it was, as "recording", which has the next launch finish it.
const UNFILED =
  "The recording has ended, but Cal couldn't save its details. Cal finishes saving it when it next opens.";
const LOST_STORAGE =
  "The recording ended because it couldn't be saved. What was saved by then is kept.";
const LATE_START =
  "Cal's audio recorder took too long to start, so the recording was ended. What was recorded by then is kept.";
const UNREACHABLE = new Set(["timeout", "exited"]);

// `promise`, or a rejection once `ms` have gone by without it.
function within<T>(ms: number, promise: Promise<T>) {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`No answer in ${ms} ms`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

const key = ({ kind, track }: Pick<RecordingWarning, "kind" | "track">) => `${kind}:${track ?? ""}`;

export type RecordingManager = ReturnType<typeof createRecordingManager>;

export function createRecordingManager(options: RecordingOptions) {
  const { audio, store, prefsFile, now } = options;
  const recordingsDir = resolve(options.recordingsDir);
  mkdirSync(recordingsDir, { recursive: true, mode: 0o700 });
  // One made by other hands, or under another umask. A link's target isn't Cal's to change.
  if (lstatSync(recordingsDir).isDirectory()) chmodSync(recordingsDir, 0o700);

  let prefs = parsePrefs(readJsonFile(prefsFile));
  let session: Session | undefined;
  let revision = 0;
  let closing: Promise<void> | undefined;

  // Checked after every wait: once a quit has begun, `dispose` alone finishes the recording.
  const refuseIfClosing = () => {
    if (closing) throw new MeetingsError("closed", "Cal is quitting.");
  };

  // The warnings to show. A muted microphone is meant to be silent.
  const shownWarnings = ({ warnings, state }: Session) =>
    [...warnings.values()].filter(
      ({ kind, track }) => !(state.micMuted && track === "mic" && kind === "silent"),
    );
  const recording = (): RecordingState =>
    session
      ? {
          ...session.state,
          paused: session.state.status === "paused",
          warnings: shownWarnings(session),
        }
      : IDLE_RECORDING;
  const state = (): MeetingsState => ({ recording: recording(), prefs, revision });
  const publish = () => options.onChange(state());
  // After any change to a stored meeting.
  const stored = () => {
    revision++;
    publish();
  };

  const savePrefs = (patch: Partial<MeetingPrefs>) => {
    const next = { ...prefs, ...patch };
    writeJsonFile(prefsFile, next);
    prefs = next;
  };

  // Commands run one after another, so a double click or the menu bar and the pill at once
  // can't cross.
  let queue: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  const run = <T>(task: () => Promise<T>): Promise<T> => {
    waiting++;
    const result = queue
      .then(() => {
        refuseIfClosing();
        return task();
      })
      .finally(() => {
        waiting--;
      });
    queue = result.catch(() => undefined);
    return result;
  };

  const warn = (current: Session, warning: RecordingWarning, lasting = true) => {
    const id = key(warning);
    const before = current.warnings.get(id);
    if (!before || before.detail !== warning.detail) {
      current.warnings.set(id, warning);
      publish();
    }
    if (lasting) return;
    clearTimeout(current.timers.get(id));
    const timer = setTimeout(() => {
      if (current.warnings.delete(id) && session === current) publish();
    }, NEWS_MS);
    current.timers.set(id, timer.unref());
  };
  const clearWarnings = (current: Session, ...ids: string[]) => {
    const cleared = ids.filter((id) => current.warnings.delete(id));
    if (cleared.length > 0) publish();
  };

  // Updates the row of a recording under way. The audio doesn't depend on it, so a failure
  // is only a warning, and what it missed goes with the next write.
  const persist = (current: Session, patch: MeetingPatch) => {
    current.unsaved = { ...current.unsaved, ...patch };
    try {
      store.updateMeeting(current.meetingId, current.unsaved);
      current.unsaved = {};
      clearWarnings(current, key({ kind: "details_failed" }));
    } catch {
      warn(current, { kind: "details_failed" });
    }
  };

  const deleteAudio = (id: string) => deleteRecordingAudio(recordingsDir, id);

  /*
   * Closes a meeting's row on what reached the disk, and queues its transcript when that
   * is anything. `message` says why it ended, when it wasn't by the user.
   */
  const settle = (
    id: string,
    result: { durationMs: number; endedAt: number; saved: boolean },
    message?: string,
  ) => {
    const current = session?.meetingId === id ? session : undefined;
    const patch = {
      ...current?.unsaved,
      durationMs: result.durationMs,
      endedAt: result.endedAt,
      errorMessage: message ?? (result.saved ? null : NOTHING_SAVED),
    };
    if (result.saved) {
      // One a crash cut short has no model any more; the worker gives it one on this Mac.
      const started = current?.modelId;
      const modelId = started && (options.modelAtEnd?.(started) ?? started);
      store.finalizeRecording(id, patch, modelId);
      options.onRecorded?.();
    } else store.updateMeeting(id, { ...patch, status: "failed" });
  };

  // Has the helper finish a recording it didn't get to `stop`, then closes its row. Resolves
  // with what to tell the user: `message` when anything was saved. Undefined when Cal is
  // quitting, which leaves the row for the next launch.
  const salvage = async (
    { id, startedAt, dir }: { id: string; startedAt: number; dir: string },
    message: string,
  ) => {
    let manifest: RecordingManifest;
    try {
      manifest = await audio.recover(dir);
    } catch (error) {
      if (closing || codeOf(error) === "closed") return undefined;
      // Keeps its manifest path, so the audio can still be found.
      const errorMessage = UNREACHABLE.has(codeOf(error)) ? UNFINISHED : UNRECOVERABLE;
      try {
        store.updateMeeting(id, { status: "failed", errorMessage });
      } catch {
        // Still "recording", so the next launch tries again.
      }
      return errorMessage;
    }
    if (closing) return undefined;
    const saved = manifest.segments.length > 0;
    const paused = manifest.pauses.reduce((total, pause) => total + pause.durationMs, 0);
    try {
      settle(
        id,
        {
          durationMs: manifest.durationMs,
          endedAt: startedAt + manifest.durationMs + paused,
          saved,
        },
        saved ? message : undefined,
      );
    } catch {
      return UNFILED;
    }
    return saved ? message : NOTHING_SAVED;
  };

  // Shows a recording as ended by itself, until the user puts it away.
  const fail = (current: Session, error: string) => {
    current.state = { ...current.state, status: "failed", scheduledEndPrompt: false, error };
    for (const id of [...current.warnings.keys()])
      if (id !== key({ kind: "storage_failed" })) current.warnings.delete(id);
    stored();
  };

  // Ends a recording that stopped by itself. What was saved is kept, and the state says
  // "failed" until the user puts it away.
  const lose = async (current: Session, message: string) => {
    const { meetingId, dir, state: shown } = current;
    const error = await salvage(
      { id: meetingId, startedAt: shown.startedAt ?? now(), dir },
      message,
    );
    if (error === undefined || closing || session !== current) return;
    fail(current, error);
  };
  // Ends a recording the helper has finished, with `durationMs` of audio on disk.
  const finish = (current: Session, durationMs: number, message?: string) => {
    try {
      settle(current.meetingId, { durationMs, endedAt: now(), saved: durationMs > 0 }, message);
    } catch {
      return fail(current, UNFILED);
    }
    if (session === current) session = undefined;
    stored();
  };
  const loseSoon = (current: Session, before: () => Promise<unknown>, message: string) =>
    void run(async () => {
      // The command that was waiting may have dealt with it already.
      if (session !== current || current.state.status === "failed") return;
      await before();
      await lose(current, message);
    }).catch(() => undefined);

  const onEvent = (event: CalAudioEvent) => {
    const current = session;
    if (!current || closing || current.state.status === "failed") return;
    switch (event.event) {
      case "levels": {
        const { status } = current.state;
        if (status !== "recording" && status !== "paused") return;
        current.state.elapsedMs = event.elapsedMs;
        options.onLevels({ mic: event.mic, app: event.app, elapsedMs: event.elapsedMs });
        // A command given up on can still go through; the helper has the last word.
        const actual = event.paused ? "paused" : "recording";
        if (waiting === 0 && (actual !== status || event.micMuted !== current.state.micMuted)) {
          current.state = { ...current.state, status: actual, micMuted: event.micMuted };
          stored();
          persist(current, { status: actual });
        }
        // Asked once, and nothing else: the recording goes on until the user ends it.
        const { scheduledEndAt } = current;
        if (!current.asked && scheduledEndAt !== undefined && now() >= scheduledEndAt) {
          current.asked = true;
          current.state.scheduledEndPrompt = true;
          publish();
        }
        return;
      }
      case "stalled":
      case "silent":
        return warn(current, { kind: event.event, track: event.track, detail: event.reason });
      case "recovered":
        return clearWarnings(
          current,
          key({ kind: event.kind, track: event.track }),
          key({ kind: "overflow", track: event.track }),
        );
      case "overflow":
        return warn(current, { kind: "overflow", track: event.track }, false);
      case "routeChanged":
        current.state.micName = event.deviceName;
        warn(current, { kind: "routeChanged", track: "mic", detail: event.deviceName }, false);
        return persist(current, { micName: event.deviceName });
      case "error":
        warn(current, { kind: event.code });
        if (event.code === "write_failed") return;
        clearWarnings(current, key({ kind: "write_failed" }));
        // Has the helper let go of it, so it can be recovered.
        return loseSoon(current, () => audio.stop().catch(() => undefined), LOST_STORAGE);
      case "segment":
        // The helper lists a segment once it is safely on disk, so writes work again.
        return clearWarnings(current, key({ kind: "write_failed" }));
      case "stopped": {
        // The recording's directory is named after it.
        if (basename(dirname(event.manifestPath)) !== current.meetingId) return;
        current.finishedMs = event.durationMs;
        // Nothing left to do when a command under way deals with it. Otherwise this answers
        // a `stop` given up on, or the helper finished by itself.
        return void run(async () => {
          if (session !== current || current.state.status === "failed") return;
          if (current.stopAsked) finish(current, event.durationMs);
          else await lose(current, CUT_SHORT);
        }).catch(() => undefined);
      }
      case "exited":
        return loseSoon(current, () => Promise.resolve(), CUT_SHORT);
    }
  };
  audio.onEvent(onEvent);

  // Puts a planned meeting back as it was. Its notes may have changed since, so they stay.
  const unstart = ({ id, title, startedAt, scheduledEndAt }: StoredMeeting) =>
    store.updateMeeting(id, {
      title,
      startedAt,
      scheduledEndAt: scheduledEndAt ?? null,
      status: "planned",
      targetKind: "microphone",
      targetAppName: null,
      targetBundleId: null,
      manifestPath: null,
      originalModelId: null,
    });

  /*
   * Clears up after a start that failed, and returns what to tell the user. One given up on
   * may be running after all: it is stopped, and what it recorded is kept. If the helper
   * won't answer to that either it is shut down, so nothing is ever recorded unseen.
   */
  const abandonStart = async (current: Session, error: unknown): Promise<unknown> => {
    const { meetingId: id, dir } = current;
    const discard = () => {
      try {
        // The notes written for it beforehand stay, for the next try.
        if (current.planned) unstart(current.planned);
        else store.deleteMeeting(id);
        deleteAudio(id);
      } catch {
        // An empty recording is left behind, for the next launch to close.
      }
      session = undefined;
      stored();
      return error;
    };
    if (codeOf(error) === "exited" && existsSync(join(dir, "manifest.json"))) {
      await lose(current, CUT_SHORT);
      return error;
    }
    if (codeOf(error) !== "timeout") return discard();

    const late = new MeetingsError("timeout", LATE_START);
    current.state.status = "stopping";
    current.stopAsked = true;
    publish();
    try {
      current.stopping = audio.stop();
      const { durationMs } = await current.stopping;
      refuseIfClosing();
      if (durationMs <= 0) return discard();
      finish(current, durationMs, LATE_START);
      return late;
    } catch (failure) {
      if (closing) return error;
      const { finishedMs } = current;
      if (finishedMs !== undefined && finishedMs > 0) {
        finish(current, finishedMs, LATE_START);
        return late;
      }
      if (finishedMs === 0 || codeOf(failure) === "not_recording") return discard();
      if (!["storage_failed", "exited"].includes(codeOf(failure))) {
        try {
          // Waits until the helper is gone, killing it if need be.
          await audio.close(QUIT_MS);
        } catch {
          // It may still be listening, so it stays in view, with Stop.
          if (closing) return error;
          current.stopping = undefined;
          current.state.status = "recording";
          publish();
          return error;
        }
        // Quitting meanwhile keeps it closed.
        if (closing) return error;
        await audio.reopen();
        audio.onEvent(onEvent);
      }
      await lose(current, LATE_START);
      return error;
    }
  };

  const start = (input: StartRecordingInput) =>
    run(async () => {
      if (session && isActive(session.state))
        throw new MeetingsError("already_recording", "Something is already being recorded.");
      const { target, event, micUid, expectedModelId } = input;
      const modelId = options.transcriptionModel?.();
      // The window told the user what becomes of the audio; require a matching model id
      // whenever transcription is configured so an undisclosed cloud model can never run.
      if (modelId !== undefined && expectedModelId !== modelId)
        throw new MeetingsError(
          "model_changed",
          "The transcription model has changed. Check what it does with your audio, then start again.",
        );
      const title = input.title.trim() || "Untitled Meeting";
      // One planned for this event becomes the recording, with the notes written for it.
      const known = event && store.findMeetingForEvent({ ...event, title });
      const planned = known?.status === "planned" ? known : undefined;
      const id = planned?.id ?? randomUUID();
      const dir = join(recordingsDir, id);
      const startedAt = now();
      const end = event && Date.parse(event.end);
      // One started after its event's end has nothing left to ask about.
      const scheduledEndAt = end !== undefined && end > startedAt ? end : undefined;
      const appName =
        target?.kind === "app"
          ? target.name
          : target?.kind === "all_mac_audio"
            ? "All Mac audio"
            : undefined;
      const bundleId = target?.kind === "app" ? target.bundleId : undefined;
      // Saved before the helper starts, so a crash at any point after leaves a row to
      // recover from.
      const details: Omit<NewMeeting, "id"> = {
        title,
        startedAt,
        status: "recording",
        targetKind: target?.kind ?? "microphone",
        targetAppName: appName,
        targetBundleId: bundleId,
        eventExternalId: event?.externalId,
        eventOccurrenceDate: event?.occurrenceDate,
        eventItemId: event?.itemId,
        scheduledEndAt: end,
        manifestPath: join(dir, "manifest.json"),
        originalModelId: modelId,
      };
      if (planned) store.updateMeeting(id, details);
      else store.createMeeting({ id, ...details });
      const current: Session = {
        meetingId: id,
        planned,
        dir,
        modelId,
        state: {
          status: "starting",
          meetingId: id,
          title,
          event,
          targetAppName: appName,
          startedAt,
          elapsedMs: 0,
          micMuted: false,
          scheduledEndPrompt: false,
        },
        warnings: new Map(),
        timers: new Map(),
        scheduledEndAt,
        asked: false,
        stopAsked: false,
        unsaved: {},
      };
      session = current;
      publish();
      try {
        const reply = await audio.start({
          outputDir: dir,
          micUid,
          target:
            target?.kind === "app"
              ? { kind: "app", pid: target.pid, bundleId: target.bundleId }
              : target,
        });
        refuseIfClosing();
        current.state = {
          ...current.state,
          status: "recording",
          elapsedMs: reply.elapsedMs,
          micName: reply.micDevice,
        };
      } catch (error) {
        if (closing) throw error;
        const reason = await abandonStart(current, error);
        refuseIfClosing();
        throw reason;
      }
      try {
        savePrefs({
          consentSeen: true,
          lastTargetKind: target?.kind ?? "microphone",
          ...(bundleId !== undefined && { lastBundleId: bundleId }),
          lastMicUid: micUid ?? null,
        });
      } catch {
        // Only the next setup's defaults are lost; the recording is under way.
      }
      // Shown before anything else is saved: it is listening, so Stop must be in reach.
      stored();
      persist(current, { micName: current.state.micName });
      return state();
    });

  // The recording a command is for, which must be running.
  const running = () => {
    if (!session || !["recording", "paused"].includes(session.state.status))
      throw new MeetingsError("not_recording", "Nothing is being recorded.");
    return session;
  };

  const setPaused = (paused: boolean) =>
    run(async () => {
      const current = running();
      const status = paused ? "paused" : "recording";
      if (current.state.status === status) return state();
      const { elapsedMs } = await (paused ? audio.pause() : audio.resume());
      refuseIfClosing();
      current.state = { ...current.state, status, elapsedMs };
      stored();
      persist(current, { status });
      return state();
    });

  const setMicMuted = (muted: boolean) =>
    run(async () => {
      const current = running();
      await audio.setMicMuted(muted);
      refuseIfClosing();
      current.state.micMuted = muted;
      publish();
      return state();
    });

  const stop = () =>
    run(async () => {
      const current = session;
      if (!current) return state();
      const { status } = current.state;
      if (status === "failed") {
        session = undefined;
        publish();
        return state();
      }
      current.state.status = "stopping";
      current.state.scheduledEndPrompt = false;
      current.stopAsked = true;
      publish();
      let durationMs: number;
      try {
        current.stopping = audio.stop();
        ({ durationMs } = await current.stopping);
      } catch (error) {
        if (closing) throw error;
        const timedOut = codeOf(error) === "timeout";
        const actual = timedOut ? await audio.status().catch(() => undefined) : undefined;
        refuseIfClosing();
        if (current.finishedMs !== undefined) {
          finish(current, current.finishedMs);
          return state();
        }
        // With no answer it may still be listening, so don't say otherwise. If it does stop
        // after all, "stopped" ends it then.
        if (timedOut && actual?.state !== "idle") {
          current.stopping = undefined;
          current.state.status = status;
          publish();
          throw error;
        }
        const failed = codeOf(error) === "storage_failed";
        if (failed) warn(current, { kind: "storage_failed" });
        await lose(current, failed ? LOST_STORAGE : CUT_SHORT);
        refuseIfClosing();
        return state();
      }
      refuseIfClosing();
      finish(current, durationMs);
      return state();
    });

  // Whether `dir` is somewhere below the recordings directory. CalAudio checks for links.
  const inRecordings = (dir: string) => {
    const below = relative(recordingsDir, dir);
    return below !== "" && below !== ".." && !below.startsWith(`..${sep}`) && !isAbsolute(below);
  };

  /**
   * Finishes the recordings an unclean exit left behind, and queues their transcripts. For
   * startup; recordings asked for meanwhile wait until it is done.
   */
  const recoverOrphaned = () =>
    run(async () => {
      const orphans = store
        .listMeetings()
        .filter(
          (meeting) =>
            meeting.id !== session?.meetingId &&
            (meeting.status === "recording" ||
              meeting.status === "paused" ||
              (meeting.status === "failed" && meeting.errorMessage === UNFINISHED)),
        );
      for (const { id, startedAt, manifestPath } of orphans) {
        if (manifestPath === undefined)
          store.updateMeeting(id, { status: "failed", errorMessage: NOTHING_SAVED });
        else {
          // `recover` takes the recording's directory, not its manifest.
          const dir = dirname(manifestPath);
          if (!inRecordings(dir))
            store.updateMeeting(id, { status: "failed", errorMessage: UNRECOVERABLE });
          else if ((await salvage({ id, startedAt, dir }, CUT_SHORT)) === undefined) return;
          if (closing) return;
        }
        stored();
      }
    });

  const publicMeeting = ({
    manifestPath: _path,
    originalModelId: _model,
    ...meeting
  }: StoredMeeting): Meeting => meeting;
  const found = (meeting: StoredMeeting | undefined) => {
    if (!meeting) throw new MeetingsError("not_found", "That meeting is no longer here.");
    return publicMeeting(meeting);
  };

  return {
    state,
    permissions: () => audio.permissions(),
    async requestMicAccess() {
      const before = await audio.permissions();
      if (before.microphone === "notDetermined") return audio.requestMicAccess();
      // macOS asks only once; after a no, only System Settings can change it.
      if (before.microphone === "denied") options.openMicSettings();
      return before;
    },
    listApps: () => audio.listApps(),
    listInputs: () => audio.listInputs(),
    start,
    pause: () => setPaused(true),
    resume: () => setPaused(false),
    setMicMuted,
    stop,
    async continuePastEnd() {
      if (session?.state.scheduledEndPrompt) {
        session.state.scheduledEndPrompt = false;
        publish();
      }
      return state();
    },

    async listMeetings() {
      return store.listMeetings().map(publicMeeting);
    },
    async getMeeting(id: string): Promise<MeetingDetail | undefined> {
      const meeting = store.getMeeting(id);
      return (
        meeting && {
          ...publicMeeting(meeting),
          segments: store.listSegments(id),
          notes: store.listNotes(id, options.syncedAs?.()),
          proposals: store.listProposals(id),
        }
      );
    },
    async findForEvent(event: MeetingEventHint) {
      const meeting = store.findMeetingForEvent(event);
      return meeting && publicMeeting(meeting);
    },
    // The meeting of an event, made to write notes for if there is none yet.
    async planForEvent(event: PlannedEvent) {
      const existing = store.findMeetingForEvent(event);
      const details = {
        title: event.title.trim() || "Untitled Meeting",
        startedAt: Date.parse(event.start),
        scheduledEndAt: Date.parse(event.end),
      };
      const meeting = !existing
        ? store.createMeeting({
            ...details,
            status: "planned",
            targetKind: "microphone",
            eventExternalId: event.externalId,
            eventOccurrenceDate: event.occurrenceDate,
            eventItemId: event.itemId,
          })
        : // The event may have been moved or renamed since it was planned.
          (existing.status === "planned" && store.updateMeeting(existing.id, details)) || existing;
      // Others that were opened and left without a word.
      store.deleteEmptyPlans(meeting.id);
      stored();
      return publicMeeting(meeting);
    },
    async updateNotes(id: string, personalNotes: string) {
      const meeting = found(store.updateMeeting(id, { personalNotes }));
      stored();
      return meeting;
    },
    deleteMeeting: (id: string) =>
      run(async () => {
        const meeting = store.getMeeting(id);
        if (!meeting) return;
        if (session?.meetingId === id) {
          if (session.state.status !== "failed")
            throw new MeetingsError("already_recording", "Stop the recording before deleting it.");
        }
        options.onDelete?.(id);
        // The audio first: if it can't go, the meeting stays, to delete again.
        deleteAudio(meeting.id);
        store.deleteMeeting(id);
        if (session?.meetingId === id) session = undefined;
        options.onDeleted?.(id);
        stored();
      }),
    async searchTranscripts(query: string, meetingId?: string) {
      return store.searchTranscripts(query, meetingId);
    },
    async setPrefs(patch: Partial<MeetingPrefs>) {
      savePrefs(patch);
      publish();
      return state();
    },

    recoverOrphaned,
    // For whoever else changes stored meetings: tells the windows to read them again.
    changed: stored,

    // Whether quitting has anything to wait for: a recording, or just the helper.
    needsClosing: () => audio.running() || (session !== undefined && isActive(session.state)),

    /**
     * Saves any recording and shuts the helper down when Cal quits. A recording
     * that can't be saved in time is finished by the helper, and its row by the next launch.
     */
    dispose() {
      closing ??= (async () => {
        const current = session;
        if (current && isActive(current.state)) {
          try {
            // A stop already under way is waited for, not asked for twice.
            const { durationMs } = await (current.stopping
              ? within(QUIT_MS, current.stopping)
              : audio.stop({ timeoutMs: QUIT_MS }));
            settle(current.meetingId, { durationMs, endedAt: now(), saved: durationMs > 0 });
          } catch {
            // Left as it is for `recoverOrphaned`.
          }
        }
        await audio.close(QUIT_MS);
        session = undefined;
      })();
      return closing;
    },

    /**
     * Undoes `dispose`, for an update that failed to install after closing the recorder:
     * Cal carries on, and what couldn't be saved in time is finished now.
     */
    async reopen() {
      const closed = closing;
      if (!closed) return;
      await closed.catch(() => undefined);
      await audio.reopen();
      // Another call got here first.
      if (closing !== closed) return;
      closing = undefined;
      audio.onEvent(onEvent);
      publish();
      await recoverOrphaned();
    },
  };
}
