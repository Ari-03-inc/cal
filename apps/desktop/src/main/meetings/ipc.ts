import type { IpcMainInvokeEvent } from "electron";
import { channels } from "../../shared/api";
import type { MeetingsMethod, MeetingsReply } from "../../shared/meetings";
import { isObject } from "../ai/input";
import { MeetingsError, toMeetingsError } from "./errors";
import {
  apiKey,
  approvedSummary,
  customModel,
  eventHint,
  flag,
  id,
  notes,
  notesPrefsPatch,
  plannedEvent,
  prefsPatch,
  proposalPatch,
  proposalStatus,
  query,
  retryOptions,
  startInput,
  summarizeOptions,
  template,
  transcriptionPrefsPatch,
  transcriptRevision,
} from "./input";
import type { PublisherCalls } from "./publisher";
import type { RecordingManager } from "./recording";
import type { NotesCalls } from "./summarizer";
import type { TranscriptionCalls } from "./transcription";

type Args = readonly unknown[];

// Lets Cal's windows call the manager, the transcription service, the summarizer and the
// publisher.
// `handleFrom` refuses any page but Cal's own; every argument is checked here, so all of
// them can trust their types.
export function registerMeetingsIpc(
  handleFrom: (
    channel: string,
    fn: (event: IpcMainInvokeEvent, call: unknown) => Promise<MeetingsReply>,
  ) => void,
  meetings: RecordingManager,
  transcription: TranscriptionCalls,
  summarizer: NotesCalls,
  publisher: PublisherCalls,
) {
  const methods: Record<MeetingsMethod, (args: Args) => unknown> = {
    state: () => meetings.state(),
    permissions: () => meetings.permissions(),
    requestMicAccess: () => meetings.requestMicAccess(),
    listApps: () => meetings.listApps(),
    listInputs: () => meetings.listInputs(),
    start: ([input]) => meetings.start(startInput(input)),
    pause: () => meetings.pause(),
    resume: () => meetings.resume(),
    setMicMuted: ([muted]) => meetings.setMicMuted(flag(muted, "mute setting")),
    stop: () => meetings.stop(),
    continuePastEnd: () => meetings.continuePastEnd(),
    listMeetings: () => meetings.listMeetings(),
    getMeeting: ([meeting]) => meetings.getMeeting(id(meeting, "meeting")),
    findForEvent: ([event]) => meetings.findForEvent(eventHint(event)),
    planForEvent: ([event]) => meetings.planForEvent(plannedEvent(event)),
    updateNotes: ([meeting, text]) => meetings.updateNotes(id(meeting, "meeting"), notes(text)),
    deleteMeeting: ([meeting]) => meetings.deleteMeeting(id(meeting, "meeting")),
    searchTranscripts: ([text, meeting]) =>
      meetings.searchTranscripts(
        query(text),
        meeting === undefined ? undefined : id(meeting, "meeting"),
      ),
    setPrefs: ([patch]) => meetings.setPrefs(prefsPatch(patch)),
    transcriptionState: () => transcription.transcriptionState(),
    selectTranscriptionModel: ([model]) =>
      transcription.selectTranscriptionModel(id(model, "model")),
    downloadModel: ([model]) => transcription.downloadModel(id(model, "model")),
    pauseDownload: ([model]) => transcription.pauseDownload(id(model, "model")),
    cancelDownload: ([model]) => transcription.cancelDownload(id(model, "model")),
    deleteModel: ([model]) => transcription.deleteModel(id(model, "model")),
    registerCustomModel: ([input]) => transcription.registerCustomModel(customModel(input)),
    removeCustomModel: ([model]) => transcription.removeCustomModel(id(model, "model")),
    setTranscriptionKey: ([engine, key]) =>
      transcription.setTranscriptionKey(id(engine, "service"), apiKey(key)),
    retryTranscription: ([meeting, model, options]) =>
      transcription.retryTranscription(
        id(meeting, "meeting"),
        model === undefined ? undefined : id(model, "model"),
        options === undefined ? undefined : retryOptions(options),
      ),
    retryCleanup: ([meeting]) => transcription.retryCleanup(id(meeting, "meeting")),
    setTranscriptionPrefs: ([patch]) =>
      transcription.setTranscriptionPrefs(transcriptionPrefsPatch(patch)),
    notesState: () => summarizer.notesState(),
    summarizeMeeting: ([meeting, options]) =>
      summarizer.summarizeMeeting(
        id(meeting, "meeting"),
        options === undefined ? undefined : summarizeOptions(options),
      ),
    cancelSummary: ([meeting]) => summarizer.cancelSummary(id(meeting, "meeting")),
    saveTemplate: ([input]) => summarizer.saveTemplate(template(input)),
    resetTemplate: ([input]) => summarizer.resetTemplate(id(input, "template")),
    deleteTemplate: ([input]) => summarizer.deleteTemplate(id(input, "template")),
    setNotesPrefs: ([patch]) => summarizer.setNotesPrefs(notesPrefsPatch(patch)),
    setProposalStatus: ([proposal, status]) =>
      summarizer.setProposalStatus(id(proposal, "suggestion"), proposalStatus(status)),
    updateProposalPayload: ([proposal, patch]) =>
      summarizer.updateProposalPayload(id(proposal, "suggestion"), proposalPatch(patch)),
    publishSummary: ([meeting, note, revision, markdown]) =>
      publisher.publishSummary(
        id(meeting, "meeting"),
        id(note, "notes"),
        transcriptRevision(revision),
        approvedSummary(markdown),
      ),
    unpublishSummary: ([meeting, note]) =>
      publisher.unpublishSummary(id(meeting, "meeting"), id(note, "notes")),
    removeAllSyncedSummaries: () => publisher.removeAllSyncedSummaries(),
  };
  const isMethod = (name: unknown): name is MeetingsMethod =>
    typeof name === "string" && Object.hasOwn(methods, name);

  // Electron keeps only the message of an error thrown here, so errors go back as data.
  handleFrom(channels.meetings, async (_event, call) => {
    try {
      if (!isObject(call) || !Array.isArray(call.args) || !isMethod(call.method))
        throw new MeetingsError("invalid_input", "Unknown meetings call.");
      return { ok: true, value: await methods[call.method](call.args) };
    } catch (error) {
      return { ok: false, error: toMeetingsError(error) };
    }
  });
}
