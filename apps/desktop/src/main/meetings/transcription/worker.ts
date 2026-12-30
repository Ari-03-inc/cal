import { setTimeout as sleep } from "node:timers/promises";
import {
  DEFAULT_TRANSCRIPTION_MODEL,
  mergeTranscriptTracks,
  type TranscriptChunk,
  type TranscriptionCall,
  type TranscriptionEngine,
  type TranscriptionEngineRegistry,
  type TranscriptionModelDescriptor,
} from "@cal/ai";
import type { TranscriptionState } from "../../../shared/meetings";
import { deleteRecordingAudio, isSilentWav, readAudioSegments } from "../audio";
import { MeetingsError, TranscriptionError } from "../errors";
import type { MeetingJob, MeetingStore } from "../store";

/*
 * Transcribes recordings in the background and deletes their audio after, one job at a
 * time from the queue in meetings.sqlite. A job interrupted by a quit starts over at the
 * next launch.
 */

const MAX_ATTEMPTS = 3;
// Before the second attempt; each one after waits four times as long.
const RETRY_MS = 30_000;
// Before each further try at uploading one file, so that a service that is busy for a moment
// doesn't cost a long recording what it has already sent.
const UPLOAD_RETRIES_MS = [2_000, 10_000, 30_000];
// The longest a service that asks to be left alone gets, before the whole job waits instead.
const MAX_WAIT_MS = 60_000;
// Shorter than any word, and than some services take. Stopping a recording can leave one.
const MIN_FILE_MS = 100;
// How long a recording that couldn't be transcribed keeps its audio, to try another model.
export const HOLD_MS = 24 * 60 * 60 * 1000;
// How often to look for jobs that have come due. Everything else wakes the worker itself.
const POLL_MS = 30_000;

export interface WorkerOptions {
  store: MeetingStore;
  registry: TranscriptionEngineRegistry;
  recordingsDir: string;
  installed(model: TranscriptionModelDescriptor): boolean;
  prefs(): { selectedModelId: string; autoDeleteAudio: boolean; locale: string | null };
  now(): number;
  // For tests, which don't wait.
  uploadRetriesMs?: readonly number[];
  // `active()` has changed.
  onProgress(): void;
  // A meeting's transcript, audio or job has changed.
  onStored(): void;
  // A meeting has a new transcript with something in it.
  onTranscribed?(meetingId: string): void;
}

export type TranscriptionWorker = ReturnType<typeof createTranscriptionWorker>;

export function createTranscriptionWorker(options: WorkerOptions) {
  const { store, registry, recordingsDir, prefs, now } = options;
  const { uploadRetriesMs = UPLOAD_RETRIES_MS } = options;
  let running = false;
  let timer: NodeJS.Timeout | undefined;
  let loop: Promise<void> | undefined;
  // Something was queued since the loop last looked.
  let woken = false;
  let active:
    | { status: NonNullable<TranscriptionState["activeJob"]>; abort: AbortController }
    | undefined;

  // The model for `job`. One queued without a model, by a crash or an older Cal, was never
  // agreed to be uploaded, so it gets the user's choice only if that runs on this Mac.
  const modelIdOf = (job: MeetingJob) => {
    if (job.modelId !== undefined) return registry.currentModelId(job.modelId, now());
    const { selectedModelId } = prefs();
    return registry.getModel(selectedModelId)?.local
      ? selectedModelId
      : DEFAULT_TRANSCRIPTION_MODEL;
  };

  // What to transcribe `job` with, checked to be able to.
  async function resolveModel(job: MeetingJob) {
    const id = modelIdOf(job);
    // Kept through its retries.
    if (job.modelId !== id) store.setJobModel(job.id, id);
    const model = registry.getModel(id);
    const engine = model && registry.getEngine(model.engineId);
    if (!model || !engine)
      throw new TranscriptionError(
        "model_missing",
        "The model chosen for this recording is no longer in Cal. Choose another.",
      );
    // Audio is uploaded only by a model that says so, with an engine that agrees.
    if (model.local !== engine.local)
      throw new TranscriptionError("model_invalid", `${model.displayName} can't be used.`);
    if (!options.installed(model))
      throw new TranscriptionError(
        "model_missing",
        `${model.displayName} isn't on this Mac. Download it again, or choose another model.`,
      );
    const { available, reason } = await engine.availability(model);
    if (!available)
      throw new TranscriptionError(
        "engine_unavailable",
        `${model.displayName} isn't ready.${reason ? ` ${reason}` : ""}`,
      );
    return { model, engine };
  }

  // One file's text, trying again for a while when the service only can't take it right now.
  async function upload(engine: TranscriptionEngine, call: TranscriptionCall) {
    for (const wait of uploadRetriesMs)
      try {
        return await engine.transcribe(call);
      } catch (error) {
        if (!(error instanceof TranscriptionError && error.transient)) throw error;
        await sleep(Math.min(Math.max(wait, error.retryAfterMs ?? 0), MAX_WAIT_MS), undefined, {
          signal: call.signal,
        });
      }
    return engine.transcribe(call);
  }

  // What `engine` hears in each of `calls`, in turn.
  async function* hear(engine: TranscriptionEngine, calls: readonly TranscriptionCall[]) {
    if (engine.transcribeAll) yield* engine.transcribeAll(calls);
    else
      for (const call of calls) {
        call.signal?.throwIfAborted();
        yield await (engine.local ? engine.transcribe(call) : upload(engine, call));
      }
  }

  async function transcribe(job: MeetingJob) {
    const { meetingId } = job;
    const abort = new AbortController();
    const { signal } = abort;
    const current = {
      abort,
      status: { meetingId, completed: 0, total: 0, modelId: modelIdOf(job) },
    };
    active = current;
    let saved = false;
    try {
      const segments = readAudioSegments(recordingsDir, meetingId);
      current.status = { ...current.status, total: segments.length };
      options.onProgress();
      const { model, engine } = await resolveModel(job);
      const tracks: Record<TranscriptChunk["speaker"], TranscriptChunk[]> = { you: [], remote: [] };
      const { locale } = prefs();
      const calls = segments
        .filter(({ durationMs }) => durationMs >= MIN_FILE_MS)
        .map(
          ({ track, wavPath, startOffsetMs, durationMs }): TranscriptionCall => ({
            model,
            wavPath,
            speaker: track === "mic" ? "you" : "remote",
            startOffsetMs,
            durationMs,
            ...(locale !== null && { locale }),
            signal,
          }),
        );
      let completed = segments.length - calls.length;
      for await (const said of hear(engine, calls)) {
        for (const each of said) tracks[each.speaker].push(each);
        current.status = { ...current.status, completed: ++completed };
        options.onProgress();
      }
      signal.throwIfAborted();
      const merged = mergeTranscriptTracks(tracks.you, tracks.remote);
      // No words from audio that isn't silent is more likely the engine's failure than the
      // truth, and saving that would delete the only copy of what was said.
      if (merged.length === 0) {
        for (const { wavPath } of segments)
          if (!(await isSilentWav(wavPath)))
            throw new TranscriptionError(
              "empty_transcript",
              "No speech was recognized. Try another model or retry.",
            );
        signal.throwIfAborted();
      }
      saved = store.commitTranscript(job, merged, prefs().autoDeleteAudio) && merged.length > 0;
    } catch (error) {
      // Stopped for a quit, a deletion or another model, which isn't the recording's fault.
      if (signal.aborted) return store.releaseJob(job.id);
      const known = error instanceof MeetingsError;
      if (!known) console.error("Transcribing:", error);
      const message = known ? error.message : "Something went wrong with the transcription.";
      const transient = error instanceof TranscriptionError ? error.transient : !known;
      if (transient && job.attempts < MAX_ATTEMPTS)
        store.failJob(job.id, message, now() + RETRY_MS * 4 ** (job.attempts - 1));
      else
        store.failTranscript(job, message, prefs().autoDeleteAudio ? now() + HOLD_MS : undefined);
    } finally {
      active = undefined;
    }
    // Out here, so nothing that goes wrong with it can count against the transcription.
    if (saved)
      try {
        options.onTranscribed?.(meetingId);
      } catch (error) {
        console.error("After transcribing:", error);
      }
  }

  function cleanUp(job: MeetingJob) {
    const last = store.listJobs(job.meetingId).findLast(({ kind }) => kind === "transcribe");
    const waiting = last?.status === "queued" || last?.status === "running";
    // Turned off since, or being transcribed again, which queues its own cleanup.
    if (!prefs().autoDeleteAudio || !last || waiting) return store.completeJob(job.id);
    if (last.status === "failed" && now() < last.updatedAt + HOLD_MS)
      return store.failJob(job.id, "", last.updatedAt + HOLD_MS);
    try {
      deleteRecordingAudio(recordingsDir, job.meetingId);
      store.completeCleanup(job);
    } catch (error) {
      console.error("Deleting a recording's audio:", error);
      const retryAt = job.attempts < MAX_ATTEMPTS ? now() + RETRY_MS : undefined;
      store.failJob(job.id, "The audio couldn't be deleted.", retryAt);
    }
  }

  async function drain() {
    while (running) {
      woken = false;
      // Cleanups first: they are quick, and audio due to go mustn't wait out a backlog.
      const job = store.nextDueJob("cleanup_audio") ?? store.nextDueJob("transcribe");
      if (!job) return;
      if (job.kind === "transcribe") await transcribe(job);
      else cleanUp(job);
      options.onStored();
    }
  }

  function wake() {
    woken = true;
    if (!running || loop) return;
    loop = drain()
      // The database is busy or broken; the next poll tries again.
      .catch((error: unknown) => {
        woken = false;
        console.error("Transcription jobs:", error);
      })
      .finally(() => {
        loop = undefined;
        if (woken) wake();
      });
  }

  return {
    start() {
      if (running) return;
      running = true;
      timer = setInterval(wake, POLL_MS).unref();
      wake();
    },
    // Looks for work now.
    wake,
    active: () => active?.status,
    // Stops working on a meeting that is about to go.
    forget(meetingId: string) {
      if (active?.status.meetingId === meetingId) active.abort.abort();
    },

    // Stops an upload under way, putting its job back in the queue.
    stopUpload() {
      if (active && !registry.getModel(active.status.modelId)?.local) active.abort.abort();
    },

    /**
     * Transcribes a recording (again) with `modelId`, as long as its audio is still here.
     * The model must be able to run now, so a wrong choice is said at once.
     */
    async retry(meetingId: string, modelId: string) {
      const model = registry.getModel(modelId);
      const engine = model && registry.getEngine(model.engineId);
      if (!model || !engine) throw new MeetingsError("not_found", "That model is no longer here.");
      if (!options.installed(model))
        throw new MeetingsError("model_missing", `Download ${model.displayName} first.`);
      const { available, reason } = await engine.availability(model);
      if (!available)
        throw new MeetingsError(
          "engine_unavailable",
          reason ?? `${model.displayName} isn't ready to use.`,
        );
      const meeting = store.getMeeting(meetingId);
      if (!meeting) throw new MeetingsError("not_found", "That meeting is no longer here.");
      if (meeting.status !== "recorded")
        throw new MeetingsError("not_recorded", "This meeting has no finished recording.");
      if (meeting.audioDeletedAt !== undefined)
        throw new MeetingsError(
          "audio_deleted",
          "This recording's audio has been deleted, so it can't be transcribed again.",
        );
      readAudioSegments(recordingsDir, meetingId);
      if (!store.enqueueTranscription(meetingId, modelId))
        throw new MeetingsError("busy", "This recording is being transcribed right now.");
      wake();
    },

    // Stops for a quit. Resolves once the job under way has been put back; `start` undoes it.
    async dispose() {
      running = false;
      woken = false;
      clearInterval(timer);
      active?.abort.abort();
      await loop;
    },
  };
}
