import type {
  CustomModelInput,
  MeetingTemplate,
  MeetingTemplateInput,
  ModelRef,
  TranscriptionEngineInfo,
  TranscriptionModelDescriptor,
} from "@cal/ai";
import type {
  AudioApp,
  AudioInput,
  AudioPermissions,
  AudioTrack,
  RecordingTarget,
} from "../main/calaudio";

export type {
  AudioApp,
  AudioInput,
  AudioPermissions,
  AudioTrack,
  CustomModelInput,
  MeetingTemplate,
  MeetingTemplateInput,
};

/*
 * Meeting recordings as main and the window both see them (main/meetings). Everything here
 * stays on this Mac and is never synced. The one exception is a summary the user sends to
 * their other devices, a copy of which goes to the synced `meeting_notes` table. Times are
 * epoch ms, on the app's clock.
 */

// Which calendar event a recording belongs to. The ids are ExternalEvent's: hints, not keys.
export interface MeetingEventRef {
  externalId?: string;
  occurrenceDate?: string;
  itemId?: string;
  // ISO 8601, as in ExternalEvent.
  start: string;
  end: string;
}

export type MeetingEventHint = Omit<MeetingEventRef, "end"> & { title: string };

export type PlannedEvent = MeetingEventRef & { title: string };

// "planned" is one that hasn't been recorded: notes written for an event beforehand.
export type MeetingStatus = "planned" | "recording" | "paused" | "recorded" | "failed";

// What is recorded beside the microphone; "microphone" for nothing.
export type MeetingTargetKind = RecordingTarget["kind"] | "microphone";

export interface Meeting {
  id: string;
  title: string;
  eventExternalId?: string;
  eventOccurrenceDate?: string;
  eventItemId?: string;
  startedAt: number;
  endedAt?: number;
  scheduledEndAt?: number;
  // Time recorded, not counting pauses.
  durationMs: number;
  status: MeetingStatus;
  targetKind: MeetingTargetKind;
  targetAppName?: string;
  targetBundleId?: string;
  micName?: string;
  audioDeletedAt?: number;
  personalNotes: string;
  // What went wrong, in words for the user. A "recorded" meeting can have one too, when
  // only part of it was saved.
  errorMessage?: string;
  // Goes up each time its transcript is replaced. Notes and proposals keep the one they were
  // made from, and are out of date once it is another.
  transcriptRevision: number;
  createdAt: number;
  updatedAt: number;
}

export type Speaker = "you" | "remote";

export interface TranscriptSegment {
  // Never reused, even after a new transcript replaces this one.
  id: number;
  meetingId: string;
  speaker: Speaker;
  startMs: number;
  endMs: number;
  text: string;
  // 0 to 1, when the engine says.
  confidence?: number;
  segmentIndex: number;
}

export interface MeetingNotes {
  id: string;
  meetingId: string;
  templateId: string;
  markdown: string;
  // The notes as data, in the template's schema.
  structured?: unknown;
  modelLabel?: string;
  // The copy of these notes among the current account's synced records.
  syncedNoteUuid?: string;
  // Whether another account of the user's has one.
  syncedElsewhere?: boolean;
  transcriptRevision: number;
  createdAt: number;
  updatedAt: number;
}

export interface MeetingProposal {
  id: string;
  meetingId: string;
  kind: "task" | "event";
  // Whose commitment it is: the user's own, or another attendee's.
  owner: "self" | "other";
  title: string;
  payload: unknown;
  evidenceSegmentIds: number[];
  status: "pending" | "applied" | "dismissed";
  idempotencyKey: string;
  transcriptRevision: number;
  appliedAt?: number;
  createdAt: number;
}

export interface MeetingDetail extends Meeting {
  segments: TranscriptSegment[];
  notes: MeetingNotes[];
  proposals: MeetingProposal[];
}

export interface TranscriptMatch {
  meetingTitle: string;
  meetingStartedAt: number;
  segment: TranscriptSegment;
}

export interface RecordingWarning {
  // "write_failed" is the audio; "details_failed" is the meeting's row in Cal's database.
  kind:
    | "stalled"
    | "silent"
    | "overflow"
    | "routeChanged"
    | "write_failed"
    | "storage_failed"
    | "details_failed";
  // Absent for storage, which both tracks share.
  track?: AudioTrack;
  // calaudio's reason for a stalled or silent track, or the new microphone's name.
  detail?: string;
}

export interface RecordingState {
  // "failed" once a recording ended by itself; `stop` puts it away.
  status: "idle" | "starting" | "recording" | "paused" | "stopping" | "failed";
  meetingId?: string;
  title?: string;
  event?: MeetingEventRef;
  targetAppName?: string;
  micName?: string;
  startedAt?: number;
  // As of this state; `onLevels` has the running time.
  elapsedMs: number;
  paused: boolean;
  micMuted: boolean;
  warnings: RecordingWarning[];
  // The event's end has come. The recording goes on until the user answers.
  scheduledEndPrompt: boolean;
  // Why it is "failed".
  error?: string;
}

export interface MeetingPrefs {
  // The user has started a recording, past the reminder to tell the others.
  consentSeen: boolean;
  lastTargetKind: MeetingTargetKind | null;
  lastBundleId: string | null;
  // null for the Mac's default input.
  lastMicUid: string | null;
  showFloatingPill: boolean;
}

export interface MeetingsState {
  recording: RecordingState;
  prefs: MeetingPrefs;
  // Goes up whenever a stored meeting changes, for views that list them.
  revision: number;
}

export interface RecordingLevels {
  // Loudness, 0 to 1.
  mic: number;
  app: number;
  elapsedMs: number;
}

export interface StartRecordingInput {
  title: string;
  // The microphone alone when absent. `name` is the app's, to show.
  target?:
    | { kind: "app"; pid: number; bundleId?: string; name: string }
    | { kind: "all_mac_audio" };
  micUid?: string;
  event?: MeetingEventRef;
  // The transcription model the user was shown, which says whether their audio is uploaded.
  // Refused with "model_changed" when it is no longer the one chosen.
  expectedModelId?: string;
}

// A speech model with where it stands on this Mac. Where its files are stays in main.
export interface TranscriptionModelStatus extends Omit<TranscriptionModelDescriptor, "download"> {
  // Whether its weights are Cal's to download and delete.
  downloadable: boolean;
  // Whether there is nothing (more) to download.
  installed: boolean;
  downloading: boolean;
  // Part of it is here, to carry on from; `progress` says how much.
  paused: boolean;
  progress?: { bytesReceived: number; totalBytes: number };
  // Whether it could transcribe right now.
  available: boolean;
  // What its engine is missing, in words for the user.
  availabilityReason?: string;
}

export interface TranscriptionPrefs {
  // Delete a recording's audio once its transcript is saved.
  autoDeleteAudio: boolean;
  // The language spoken, as a BCP 47 tag; null leaves it to the engine.
  locale: string | null;
}

// A recording that needs the user, with why in words for them.
export interface RecordingProblem {
  meetingId: string;
  title: string;
  startedAt: number;
  error: string;
}

export interface FailedTranscription extends RecordingProblem {
  // The engine (`TranscriptionEngineInfo.id`) the user agreed to upload this recording to as
  // they made it. Absent for one that was to stay on this Mac.
  uploadsTo?: string;
}

export interface RetryOptions {
  // The user has just agreed to upload this recording to the chosen model's provider.
  confirmCloudUpload?: boolean;
}

export interface TranscriptionState extends TranscriptionPrefs {
  selectedModelId: string;
  engines: readonly TranscriptionEngineInfo[];
  models: readonly TranscriptionModelStatus[];
  activeJob?: { meetingId: string; completed: number; total: number; modelId: string };
  // Recordings that couldn't be transcribed and still have their audio, to try again.
  failed: readonly FailedTranscription[];
  // Recordings whose audio was to be deleted but couldn't be.
  cleanupFailed: readonly RecordingProblem[];
  // The engines with `keyFrom: "own"` that have their key.
  connectedEngines: readonly string[];
}

export interface NotesPrefs {
  // Make notes as soon as a recording is transcribed. That sends the transcript to the
  // provider of the Meeting notes model, so it is off until the user turns it on.
  autoSummarize: boolean;
  defaultTemplateId: string;
  // Offer to send a summary to the user's other devices. Off until the user turns it on, and
  // even then each summary is sent only by their own click.
  syncSummaries: boolean;
}

export interface NotesState {
  prefs: NotesPrefs;
  templates: readonly MeetingTemplate[];
  // The notes being made now, with how many of the requests they take are done.
  active?: { meetingId: string; templateId: string; completed: number; total: number };
  // Waiting their turn. `error` is why the last try failed, for one about to be tried again.
  waiting: readonly { meetingId: string; modelLabel?: string; error?: string }[];
  // Meetings whose notes couldn't be made.
  failed: readonly RecordingProblem[];
}

export interface SummarizeOptions {
  templateId?: string;
  // Instead of the Meeting notes model chosen in Settings.
  modelRef?: ModelRef;
  effort?: string;
}

// What the user may change on a proposal before adding it. null clears; the first three
// details are a task's and the next three an event's.
export interface ProposalPatch {
  title?: string;
  notes?: string | null;
  assigneeName?: string | null;
  dueDate?: string | null;
  estimateMin?: number | null;
  suggestedDate?: string | null;
  suggestedStartTime?: string | null;
  durationMin?: number | null;
}

export interface MeetingsErrorInfo {
  // calaudio's code (see CalAudioError), or "invalid_input", "not_found",
  // "already_recording", "not_recording" or "failed"; or one of main/meetings/transcription.
  code: string;
  // Written for the user.
  message: string;
}

/*
 * Recording meetings (main/meetings). A call that fails rejects with a plain
 * MeetingsErrorInfo; it isn't an Error.
 */
export interface MeetingsBridge {
  state(): Promise<MeetingsState>;
  permissions(): Promise<AudioPermissions>;
  // Asks macOS for the microphone; opens its settings when it was already refused.
  requestMicAccess(): Promise<AudioPermissions>;
  listApps(): Promise<AudioApp[]>;
  listInputs(): Promise<AudioInput[]>;
  start(input: StartRecordingInput): Promise<MeetingsState>;
  pause(): Promise<MeetingsState>;
  resume(): Promise<MeetingsState>;
  setMicMuted(muted: boolean): Promise<MeetingsState>;
  // Ends the recording and saves it, or puts a failed one away.
  stop(): Promise<MeetingsState>;
  // Answers `scheduledEndPrompt`: still in the meeting. It isn't asked again.
  continuePastEnd(): Promise<MeetingsState>;
  // Newest first.
  listMeetings(): Promise<Meeting[]>;
  getMeeting(id: string): Promise<MeetingDetail | undefined>;
  findForEvent(event: MeetingEventHint): Promise<Meeting | undefined>;
  // The event's meeting; without one, a planned one to write notes for before it is recorded.
  // These stay on this Mac, apart from the event's own notes in the calendar. Recording the
  // event carries on with the same meeting.
  planForEvent(event: PlannedEvent): Promise<Meeting>;
  updateNotes(id: string, personalNotes: string): Promise<Meeting>;
  // Its audio goes too, and the copies of its notes on other devices: those sent from another
  // account once that one is signed in again.
  deleteMeeting(id: string): Promise<void>;
  searchTranscripts(query: string, meetingId?: string): Promise<TranscriptMatch[]>;
  setPrefs(patch: Partial<MeetingPrefs>): Promise<MeetingsState>;
  transcriptionState(): Promise<TranscriptionState>;
  // The model for recordings from now on. Refused unless it could run now.
  selectTranscriptionModel(modelId: string): Promise<TranscriptionState>;
  // Resolves once the model is on this Mac and checked, carrying on from a paused download if
  // there is one. Rejects with "paused" or "cancelled" when told to stop.
  downloadModel(modelId: string): Promise<TranscriptionState>;
  // Stops a download, keeping what has come so far.
  pauseDownload(modelId: string): Promise<TranscriptionState>;
  // Stops a download, or gives up a paused one, keeping nothing.
  cancelDownload(modelId: string): Promise<TranscriptionState>;
  // Deletes a downloaded model's weights. It can be downloaded again.
  deleteModel(modelId: string): Promise<TranscriptionState>;
  registerCustomModel(input: CustomModelInput): Promise<TranscriptionState>;
  // Forgets a custom model; its files stay where they are.
  removeCustomModel(modelId: string): Promise<TranscriptionState>;
  // For an engine with `keyFrom: "own"`. null removes the key.
  setTranscriptionKey(engineId: string, apiKey: string | null): Promise<TranscriptionState>;
  /**
   * Transcribes a recording again while it has audio, with `modelId` or else the model it was
   * recorded for. Refused with "cloud_confirmation_required" when that would upload it
   * somewhere the user didn't agree to when recording, unless they do now.
   */
  retryTranscription(
    meetingId: string,
    modelId?: string,
    options?: RetryOptions,
  ): Promise<TranscriptionState>;
  // Tries again to delete the audio of a recording in `cleanupFailed`.
  retryCleanup(meetingId: string): Promise<TranscriptionState>;
  setTranscriptionPrefs(patch: Partial<TranscriptionPrefs>): Promise<TranscriptionState>;
  onTranscriptionChange(listener: (state: TranscriptionState) => void): () => void;
  notesState(): Promise<NotesState>;
  // Makes notes from a meeting's transcript, over those it has from the same template. Resolves
  // once queued; `onNotesChange` says how it goes.
  summarizeMeeting(meetingId: string, options?: SummarizeOptions): Promise<NotesState>;
  cancelSummary(meetingId: string): Promise<NotesState>;
  // Adds a template, or changes the one with its id, built-in ones included.
  saveTemplate(template: MeetingTemplateInput): Promise<NotesState>;
  // Puts a built-in template back as it came.
  resetTemplate(id: string): Promise<NotesState>;
  // Deletes one of the user's own.
  deleteTemplate(id: string): Promise<NotesState>;
  setNotesPrefs(patch: Partial<NotesPrefs>): Promise<NotesState>;
  // Refused with "already_applied" for one that is applied and to be applied again.
  setProposalStatus(id: string, status: MeetingProposal["status"]): Promise<MeetingProposal>;
  // Changes a pending proposal. Making the notes again leaves it alone from then on.
  updateProposalPayload(id: string, patch: ProposalPatch): Promise<MeetingProposal>;
  /**
   * Sends the summary in these notes to the user's other devices, over the copy that is there.
   * `approvedMarkdown` is the text the user was shown (`syncedSummaryMarkdown`): refused with
   * "changed" when it isn't what would be sent, and with "sync_off" or "signed_out".
   */
  publishSummary(
    meetingId: string,
    noteId: string,
    expectedTranscriptRevision: number,
    approvedMarkdown: string,
  ): Promise<MeetingNotes>;
  // Removes the copies of these notes, from every account they were sent from.
  unpublishSummary(meetingId: string, noteId: string): Promise<MeetingNotes>;
  // Removes every synced summary. Resolves with how many the current account had.
  removeAllSyncedSummaries(): Promise<number>;
  onNotesChange(listener: (state: NotesState) => void): () => void;
  onChange(listener: (state: MeetingsState) => void): () => void;
  // About ten times a second while recording, apart from `onChange` so meters stay cheap.
  onLevels(listener: (levels: RecordingLevels) => void): () => void;
}

type MeetingsMethods = Omit<
  MeetingsBridge,
  "onChange" | "onLevels" | "onTranscriptionChange" | "onNotesChange"
>;
export type MeetingsMethod = keyof MeetingsMethods;
export type MeetingsReply = { ok: true; value: unknown } | { ok: false; error: MeetingsErrorInfo };

export const IDLE_RECORDING: RecordingState = {
  status: "idle",
  elapsedMs: 0,
  paused: false,
  micMuted: false,
  warnings: [],
  scheduledEndPrompt: false,
};

// Whether a recording is under way, or about to start or end.
export const isActive = ({ status }: Pick<RecordingState, "status">) =>
  status !== "idle" && status !== "failed";

const SOURCE_REASONS: Record<string, string> = {
  app_not_running: "The app isn't running.",
  app_has_no_audio: "The app isn't playing anything yet.",
  app_ambiguous: "More than one copy of the app is running.",
};

// A warning in words, for the pill, the menu bar and notifications.
export function warningText({ kind, track, detail = "" }: RecordingWarning): string {
  const remote = track === "app";
  switch (kind) {
    case "silent":
      return remote
        ? "Remote audio is silent. If others are talking, check System Audio Recording permission in System Settings."
        : "Your microphone is silent. Check that it isn't muted or unplugged.";
    case "stalled":
      return remote
        ? `Remote audio track stalled. ${SOURCE_REASONS[detail] ?? "No audio is arriving from the app."}`
        : "Microphone track stalled. No audio is arriving.";
    case "overflow":
      return "Some audio was lost because this Mac couldn't keep up.";
    case "routeChanged":
      return detail ? `Now recording from ${detail}.` : "The microphone changed.";
    case "write_failed":
      return "Audio can't be saved right now. Cal keeps recording and tries again.";
    case "storage_failed":
      return "Storage error. Cal is saving what it can.";
    case "details_failed":
      return "Cal can't save this recording's details right now. The audio is still being recorded.";
  }
}

/**
 * Whether two references name the same occurrence of the same event. Events can share an
 * external id, so the item id decides when both have one.
 */
export function sameEvent(a: MeetingEventRef, b: MeetingEventRef) {
  const same =
    a.itemId && b.itemId
      ? a.itemId === b.itemId
      : a.externalId !== undefined && a.externalId === b.externalId;
  return (
    same && Date.parse(a.occurrenceDate ?? a.start) === Date.parse(b.occurrenceDate ?? b.start)
  );
}

// "04:09", or "1:04:09" from an hour on.
export function elapsedText(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const two = (value: number) => String(value).padStart(2, "0");
  const hours = Math.floor(seconds / 3600);
  const rest = `${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
  return hours > 0 ? `${hours}:${rest}` : rest;
}
