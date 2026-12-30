import type { ExternalEvent } from "@cal/calendar-source";
import { eventToJoin, meetingOf } from "@cal/domain";
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  isActive,
  type MeetingEventRef,
  type MeetingPrefs,
  type MeetingsErrorInfo,
  type MeetingsState,
  type RecordingLevels,
  type RetryOptions,
  sameEvent,
  type TranscriptionPrefs,
  type TranscriptionState,
} from "../../../shared/meetings";
import { now } from "./clock";
import { editorStore } from "./events";
import { createStore } from "./store";
import { showToast } from "./toast";
import { openRecordSetup, type RecordSetupOptions, ui } from "./ui";

// Opens the call at `url` in its app or the browser, saying so when it can't.
export function openMeeting(url: string) {
  window.cal.joinMeeting(url).then(
    (opened) => {
      if (!opened) showToast("Cal doesn't know how to join that link.");
    },
    () => showToast("Couldn't open the call."),
  );
}

/**
 * The call a command means: the open event's as its fields stand, else the selected
 * event's, else the one on now or up next. A selected event without a call doesn't fall
 * through to another event's; `chosen` says there was one.
 */
function callToJoin(events: readonly ExternalEvent[], upcoming: readonly ExternalEvent[]) {
  const { editor } = editorStore.get();
  const { selection } = ui.get();
  const open = editor?.mode === "edit" ? editor.form : undefined;
  const selected =
    selection?.kind === "event"
      ? [...events, ...upcoming].find((event) => event.id === selection.id)
      : undefined;
  const chosen = open !== undefined || selection?.kind === "event";
  const target = selected ?? (chosen ? undefined : eventToJoin(upcoming, now()));
  const event = open ? editor?.event : target;
  const shown = open ?? target;
  const meeting = shown && meetingOf(shown);
  return { meeting, event, title: shown?.title ?? "", chosen };
}

const noCall = (chosen: boolean) =>
  showToast(chosen ? "That event has no call to join." : "No calls coming up.");

// Join Call (⌘J).
export function joinCall(events: readonly ExternalEvent[], upcoming: readonly ExternalEvent[]) {
  const { meeting, chosen } = callToJoin(events, upcoming);
  if (meeting) openMeeting(meeting.url);
  else noCall(chosen);
}

// Join & Transcribe (⇧⌘J): sets up a recording of the call ⌘J would join.
export function joinAndTranscribe(
  events: readonly ExternalEvent[],
  upcoming: readonly ExternalEvent[],
) {
  const { meeting, event, title, chosen } = callToJoin(events, upcoming);
  if (!meeting) noCall(chosen);
  else if (event && isRecordingEvent(meetingsState(), eventRef(event)))
    showToast("Already recording this call.");
  else openRecordSetup({ title, call: meeting, event: event && eventRef(event) });
}

export const eventRef = (event: ExternalEvent): MeetingEventRef => ({
  externalId: event.externalId,
  occurrenceDate: event.occurrenceDate,
  itemId: event.itemId,
  start: event.start,
  end: event.end,
});

// The setup for recording `event`.
export const eventRecording = (event: ExternalEvent): RecordSetupOptions => ({
  title: event.title,
  call: meetingOf(event),
  event: eventRef(event),
});

/*
 * Recording as this window sees it. Main keeps the state (main/meetings); here is one
 * copy of it, followed for as long as anything on screen uses it.
 */

const store = createStore<{ state: MeetingsState | null }>({ state: null });
let followers = 0;
let unfollow: (() => void) | undefined;

function follow() {
  // A change is newer than the answer to `state()`, so it wins even if it comes first.
  let settled = false;
  const stop = window.cal.meetings.onChange((state) => {
    settled = true;
    store.set({ state });
  });
  window.cal.meetings.state().then(
    (state) => {
      if (!settled) store.set({ state });
    },
    () => undefined,
  );
  return () => {
    settled = true;
    stop();
    store.set({ state: null });
  };
}

function subscribe(listener: () => void) {
  const stop = store.subscribe(listener);
  if (followers++ === 0) unfollow = follow();
  return () => {
    stop();
    if (--followers === 0) unfollow?.();
  };
}

// The state for a command to read; null until something on screen follows it.
export const meetingsState = () => store.get().state;

// The recording and its preferences, kept up to date; null until they have loaded.
export const useMeetingsState = () => useSyncExternalStore(subscribe, meetingsState);

// The two tracks' levels and the running time; null until the first ones come.
export function useRecordingLevels() {
  const [levels, setLevels] = useState<RecordingLevels | null>(null);
  useEffect(() => window.cal.meetings.onLevels(setLevels), []);
  return levels;
}

// The speech models and what is being transcribed, kept up to date; null until loaded, with
// `error` in words for the user when that failed.
export function useTranscription() {
  const [state, setState] = useState<TranscriptionState | null>(null);
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another attempt loads it again.
  useEffect(() => {
    // As in `follow`: a change is newer than the answer.
    let settled = false;
    const stop = window.cal.meetings.onTranscriptionChange((next) => {
      settled = true;
      setState(next);
      setError(undefined);
    });
    window.cal.meetings.transcriptionState().then(
      (next) => {
        if (!settled) setState(next);
      },
      () => {
        if (!settled) setError("Cal couldn't load its transcription settings.");
      },
    );
    return () => {
      settled = true;
      stop();
    };
  }, [attempt]);
  const reload = () => {
    setError(undefined);
    setAttempt((count) => count + 1);
  };
  return { transcription: state, error, reload };
}

// Said wherever a model that runs the user's own program is chosen or shown.
export const CUSTOM_RUNNER_NOTE =
  "Audio is passed to your custom local program. Cal does not restrict its network access.";

export const isRecordingEvent = (state: MeetingsState | null, event: MeetingEventRef) =>
  state !== null &&
  isActive(state.recording) &&
  state.recording.event !== undefined &&
  sameEvent(state.recording.event, event);

const isErrorInfo = (error: unknown): error is MeetingsErrorInfo =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  "message" in error &&
  typeof error.message === "string";

// What to tell the user. Main writes its messages for them; anything else isn't quoted.
export const meetingsErrorMessage = (error: unknown) =>
  isErrorInfo(error) ? error.message : "Something went wrong with the recording. Try again.";

// Runs a change, with a toast if it fails. Resolves with whether it worked; the new state
// arrives through `onChange`.
export const attempt = (change: Promise<unknown>) =>
  change.then(
    () => true,
    (error: unknown) => {
      showToast(meetingsErrorMessage(error));
      return false;
    },
  );

export const meetingsActions = {
  pause: () => attempt(window.cal.meetings.pause()),
  resume: () => attempt(window.cal.meetings.resume()),
  togglePaused: () =>
    meetingsState()?.recording.paused ? meetingsActions.resume() : meetingsActions.pause(),
  toggleMuted: () => attempt(window.cal.meetings.setMicMuted(!meetingsState()?.recording.micMuted)),
  async stop() {
    const id = meetingsState()?.recording.meetingId;
    const state = await window.cal.meetings.stop().catch((error: unknown) => {
      showToast(meetingsErrorMessage(error));
      return undefined;
    });
    if (!state) return false;
    // One that couldn't be saved whole says so in the pill instead.
    if (id === undefined || state.recording.status !== "idle") return true;
    // Stopped at once, it may have had nothing to save.
    const meeting = await window.cal.meetings.getMeeting(id).catch(() => undefined);
    if (meeting?.status === "recorded") showToast("Recording saved on this Mac.");
    else if (meeting?.status === "failed")
      showToast(meeting.errorMessage ?? "Nothing was recorded.");
    return true;
  },
  // Puts a recording that ended by itself away.
  dismiss: () => attempt(window.cal.meetings.stop()),
  keepRecording: () => attempt(window.cal.meetings.continuePastEnd()),
  setPrefs: (patch: Partial<MeetingPrefs>) => attempt(window.cal.meetings.setPrefs(patch)),
  showPill: () => attempt(window.cal.meetings.setPrefs({ showFloatingPill: true })),
};

export const transcriptionActions = {
  select: (modelId: string) => attempt(window.cal.meetings.selectTranscriptionModel(modelId)),
  // Stopping it is the user's own doing, so it isn't reported as a failure.
  download: (modelId: string) =>
    attempt(
      window.cal.meetings.downloadModel(modelId).catch((error: unknown) => {
        if (!isErrorInfo(error) || !["cancelled", "paused"].includes(error.code)) throw error;
      }),
    ),
  pauseDownload: (modelId: string) => attempt(window.cal.meetings.pauseDownload(modelId)),
  cancelDownload: (modelId: string) => attempt(window.cal.meetings.cancelDownload(modelId)),
  deleteModel: (modelId: string) => attempt(window.cal.meetings.deleteModel(modelId)),
  removeCustom: (modelId: string) => attempt(window.cal.meetings.removeCustomModel(modelId)),
  removeKey: (engineId: string) => attempt(window.cal.meetings.setTranscriptionKey(engineId, null)),
  // With `modelId`, or the model the recording was made for.
  retry: (meetingId: string, modelId?: string, options?: RetryOptions) =>
    attempt(window.cal.meetings.retryTranscription(meetingId, modelId, options)),
  retryCleanup: (meetingId: string) => attempt(window.cal.meetings.retryCleanup(meetingId)),
  setPrefs: (patch: Partial<TranscriptionPrefs>) =>
    attempt(window.cal.meetings.setTranscriptionPrefs(patch)),
};

// Whether a pause, mute or stop has a recording to act on.
export const canControl = () => {
  const status = meetingsState()?.recording.status;
  return status === "recording" || status === "paused";
};
