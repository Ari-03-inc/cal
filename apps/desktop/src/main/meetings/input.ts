import {
  type CustomModelInput,
  customModelInputSchema,
  DEFAULT_MEETING_TEMPLATE,
  type MeetingTemplateInput,
  type ModelRef,
  meetingTemplateInputSchema,
} from "@cal/ai";
import { MEETING_NOTE_MAX_BYTES } from "@cal/backend/sync";
import { isDayKey } from "@cal/domain";
import type {
  MeetingEventHint,
  MeetingEventRef,
  MeetingPrefs,
  MeetingProposal,
  MeetingTargetKind,
  NotesPrefs,
  PlannedEvent,
  ProposalPatch,
  RetryOptions,
  StartRecordingInput,
  SummarizeOptions,
  TranscriptionPrefs,
} from "../../shared/meetings";
import { isObject } from "../ai/input";
import { MeetingsError } from "./errors";

/*
 * Checks on what a window sends (and on the saved preferences). Each returns a value built
 * from the fields it knows, so nothing else a window sends gets any further.
 */

const invalid = (what: string) => new MeetingsError("invalid_input", `Invalid ${what}.`);

const TITLE_MAX = 1000;
// Ids and names from calendars and Core Audio.
const LABEL_MAX = 2000;
const QUERY_MAX = 1000;
const NOTES_MAX = 1_000_000;

export function text(value: unknown, what: string, max = LABEL_MAX): string {
  if (typeof value !== "string" || value.length > max) throw invalid(what);
  return value;
}
export function id(value: unknown, what: string): string {
  if (value === "") throw invalid(what);
  return text(value, what);
}
export function flag(value: unknown, what: string): boolean {
  if (typeof value !== "boolean") throw invalid(what);
  return value;
}
export const query = (value: unknown) => text(value, "search", QUERY_MAX);
export const notes = (value: unknown) => text(value, "notes", NOTES_MAX);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Whether `id` is one Cal gave a meeting, and so safe as the name of its directory.
export const isMeetingId = (id: string) => UUID.test(id);

const optional = <T>(value: unknown, read: (value: unknown) => T) =>
  value === undefined ? undefined : read(value);

function object(value: unknown, what: string) {
  if (!isObject(value)) throw invalid(what);
  return value;
}
function date(value: unknown, what: string) {
  const at = text(value, what);
  if (Number.isNaN(Date.parse(at))) throw invalid(what);
  return at;
}

const eventIds = ({ externalId, itemId, occurrenceDate }: Record<string, unknown>) => ({
  externalId: optional(externalId, (value) => id(value, "event id")),
  itemId: optional(itemId, (value) => id(value, "event item id")),
  occurrenceDate: optional(occurrenceDate, (value) => date(value, "event occurrence")),
});

export function eventHint(value: unknown): MeetingEventHint {
  const event = object(value, "event");
  return {
    ...eventIds(event),
    title: text(event.title, "event title", LABEL_MAX),
    start: date(event.start, "event start"),
  };
}

function eventRef(value: unknown): MeetingEventRef {
  const event = object(value, "event");
  return {
    ...eventIds(event),
    start: date(event.start, "event start"),
    end: date(event.end, "event end"),
  };
}

export function plannedEvent(value: unknown): PlannedEvent {
  const { title } = object(value, "event");
  return { ...eventRef(value), title: text(title, "event title", TITLE_MAX) };
}

function target(value: unknown): StartRecordingInput["target"] {
  const { kind, pid, bundleId, name } = object(value, "audio source");
  if (kind === "all_mac_audio") return { kind };
  if (kind !== "app" || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0)
    throw invalid("audio source");
  return {
    kind,
    pid,
    bundleId: optional(bundleId, (each) => id(each, "app")),
    name: text(name, "app name"),
  };
}

export function startInput(value: unknown): StartRecordingInput {
  const input = object(value, "recording");
  return {
    title: text(input.title, "title", TITLE_MAX),
    target: optional(input.target, target),
    micUid: optional(input.micUid, (each) => id(each, "microphone")),
    event: optional(input.event, eventRef),
    expectedModelId: optional(input.expectedModelId, (each) => id(each, "model")),
  };
}

export function retryOptions(value: unknown): RetryOptions {
  const { confirmCloudUpload } = object(value, "retry");
  return { confirmCloudUpload: optional(confirmCloudUpload, (each) => flag(each, "confirmation")) };
}

const TARGET_KINDS: readonly MeetingTargetKind[] = ["app", "all_mac_audio", "microphone"];

const nullable = (value: unknown, what: string) => (value === null ? null : id(value, what));

const PREFS: { [K in keyof MeetingPrefs]: (value: unknown) => MeetingPrefs[K] } = {
  consentSeen: (value) => flag(value, "consentSeen"),
  lastTargetKind: (value) => {
    const kind = TARGET_KINDS.find((each) => each === value);
    if (value !== null && !kind) throw invalid("lastTargetKind");
    return kind ?? null;
  },
  lastBundleId: (value) => nullable(value, "lastBundleId"),
  lastMicUid: (value) => nullable(value, "lastMicUid"),
  showFloatingPill: (value) => flag(value, "showFloatingPill"),
};

export function prefsPatch(value: unknown): Partial<MeetingPrefs> {
  const patch = object(value, "preferences");
  if (Object.keys(patch).some((name) => !Object.hasOwn(PREFS, name))) throw invalid("preferences");
  const read = <K extends keyof MeetingPrefs>(name: K) =>
    patch[name] === undefined ? {} : { [name]: PREFS[name](patch[name]) };
  return {
    ...read("consentSeen"),
    ...read("lastTargetKind"),
    ...read("lastBundleId"),
    ...read("lastMicUid"),
    ...read("showFloatingPill"),
  };
}

// The saved preferences; any that are missing or damaged start over.
export function parsePrefs(saved: unknown): MeetingPrefs {
  const from = isObject(saved) ? saved : {};
  const read = <K extends keyof MeetingPrefs>(name: K, initial: MeetingPrefs[K]) => {
    try {
      return PREFS[name](from[name]);
    } catch {
      return initial;
    }
  };
  return {
    consentSeen: read("consentSeen", false),
    lastTargetKind: read("lastTargetKind", null),
    lastBundleId: read("lastBundleId", null),
    lastMicUid: read("lastMicUid", null),
    showFloatingPill: read("showFloatingPill", true),
  };
}

// A model the user describes in Settings. Main checks the files themselves.
export function customModel(value: unknown): CustomModelInput {
  const parsed = customModelInputSchema.safeParse(value);
  // The schema's own messages are for the user.
  if (!parsed.success)
    throw new MeetingsError(
      "invalid_input",
      parsed.error.issues[0]?.message ?? "Check the model's details.",
    );
  return parsed.data;
}

// null removes the key. The error never quotes it.
export function deepgramKey(value: unknown): string | null {
  if (value === null) return null;
  const key = text(value, "API key").trim();
  // Anything else can't go in a header.
  if (!/^[\x21-\x7e]{8,500}$/.test(key))
    throw new MeetingsError("invalid_input", "That doesn't look like a Deepgram API key.");
  return key;
}

function locale(value: unknown): string | null {
  if (value === null) return null;
  try {
    const [tag] = Intl.getCanonicalLocales(id(value, "language"));
    if (tag) return tag;
  } catch {
    // Not a language tag.
  }
  throw invalid("language");
}

const TRANSCRIPTION_PREFS: {
  [K in keyof TranscriptionPrefs]: (value: unknown) => TranscriptionPrefs[K];
} = {
  autoDeleteAudio: (value) => flag(value, "autoDeleteAudio"),
  locale,
};

export function transcriptionPrefsPatch(value: unknown): Partial<TranscriptionPrefs> {
  const patch = object(value, "preferences");
  if (Object.keys(patch).some((name) => !Object.hasOwn(TRANSCRIPTION_PREFS, name)))
    throw invalid("preferences");
  const { autoDeleteAudio, locale: language } = patch;
  return {
    ...(autoDeleteAudio !== undefined && {
      autoDeleteAudio: TRANSCRIPTION_PREFS.autoDeleteAudio(autoDeleteAudio),
    }),
    ...(language !== undefined && { locale: TRANSCRIPTION_PREFS.locale(language) }),
  };
}

// The saved preferences and chosen model. Any that are missing or damaged start over: audio
// deleted once transcribed, and `defaultModel`, which must be one that runs on this Mac.
export function parseTranscriptionPrefs(
  saved: unknown,
  defaultModel: string,
): TranscriptionPrefs & { selectedModelId: string } {
  const from = isObject(saved) ? saved : {};
  const read = <T>(parse: () => T, initial: T) => {
    try {
      return parse();
    } catch {
      return initial;
    }
  };
  return {
    selectedModelId: read(() => id(from.selectedModelId, "model"), defaultModel),
    autoDeleteAudio: read(() => flag(from.autoDeleteAudio, "autoDeleteAudio"), true),
    locale: read(() => locale(from.locale), null),
  };
}

function modelRef(value: unknown): ModelRef {
  const { connectionId, modelId } = object(value, "model");
  return { connectionId: id(connectionId, "model"), modelId: id(modelId, "model") };
}

export function summarizeOptions(value: unknown): SummarizeOptions {
  const input = object(value, "notes options");
  const templateId = optional(input.templateId, (each) => id(each, "template"));
  const ref = optional(input.modelRef, modelRef);
  const effort = optional(input.effort, (each) => text(each, "effort", 50));
  return {
    ...(templateId !== undefined && { templateId }),
    ...(ref && { modelRef: ref }),
    ...(effort !== undefined && { effort }),
  };
}

export function template(value: unknown): MeetingTemplateInput {
  const parsed = meetingTemplateInputSchema.safeParse(value);
  if (!parsed.success)
    throw new MeetingsError(
      "invalid_input",
      "A template needs a name and at least one section, each on one line and under 80 characters.",
    );
  return parsed.data;
}

const NOTES_PREFS: { [K in keyof NotesPrefs]: (value: unknown) => NotesPrefs[K] } = {
  autoSummarize: (value) => flag(value, "autoSummarize"),
  defaultTemplateId: (value) => id(value, "defaultTemplateId"),
  syncSummaries: (value) => flag(value, "syncSummaries"),
};

export function notesPrefsPatch(value: unknown): Partial<NotesPrefs> {
  const patch = object(value, "preferences");
  if (Object.keys(patch).some((name) => !Object.hasOwn(NOTES_PREFS, name)))
    throw invalid("preferences");
  const read = <K extends keyof NotesPrefs>(name: K) =>
    patch[name] === undefined ? {} : { [name]: NOTES_PREFS[name](patch[name]) };
  return { ...read("autoSummarize"), ...read("defaultTemplateId"), ...read("syncSummaries") };
}

// The saved preferences and templates. Any that are missing or damaged start over: nothing
// made, or offered to be synced, without the user's asking.
export function parseNotesSettings(saved: unknown): {
  prefs: NotesPrefs;
  templates: MeetingTemplateInput[];
} {
  const { prefs, templates } = isObject(saved) ? saved : {};
  const from = isObject(prefs) ? prefs : {};
  return {
    prefs: {
      autoSummarize: from.autoSummarize === true,
      defaultTemplateId:
        typeof from.defaultTemplateId === "string"
          ? from.defaultTemplateId
          : DEFAULT_MEETING_TEMPLATE,
      syncSummaries: from.syncSummaries === true,
    },
    templates: (Array.isArray(templates) ? templates : []).flatMap((each: unknown) => {
      const parsed = meetingTemplateInputSchema.safeParse(each);
      return parsed.success ? [parsed.data] : [];
    }),
  };
}

export function proposalStatus(value: unknown): MeetingProposal["status"] {
  if (value !== "pending" && value !== "applied" && value !== "dismissed") throw invalid("status");
  return value;
}

const day = (value: unknown) => {
  const key = text(value, "date", 10);
  if (!isDayKey(key)) throw invalid("date");
  return key;
};
const minutes = (value: unknown) => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 1440)
    throw invalid("length");
  return value;
};
const PROPOSAL_DETAILS: {
  [K in Exclude<keyof ProposalPatch, "title">]-?: (value: unknown) => NonNullable<ProposalPatch[K]>;
} = {
  notes: (value) => text(value, "notes", 10_000),
  assigneeName: (value) => text(value, "name", 200),
  dueDate: day,
  estimateMin: minutes,
  suggestedDate: day,
  suggestedStartTime: (value) => {
    const time = text(value, "time", 5);
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw invalid("time");
    return time;
  },
  durationMin: minutes,
};

export function proposalPatch(value: unknown): ProposalPatch {
  const { title, ...patch } = object(value, "suggestion");
  if (Object.keys(patch).some((name) => !Object.hasOwn(PROPOSAL_DETAILS, name)))
    throw invalid("suggestion");
  const read = <K extends keyof typeof PROPOSAL_DETAILS>(name: K) => {
    const field = patch[name];
    if (field === undefined) return {};
    return { [name]: field === null ? null : PROPOSAL_DETAILS[name](field) };
  };
  const name = optional(title, (each) => text(each, "title", 500).trim());
  if (name === "") throw new MeetingsError("invalid_input", "Give it a title.");
  return {
    ...(name !== undefined && { title: name }),
    ...read("notes"),
    ...read("assigneeName"),
    ...read("dueDate"),
    ...read("estimateMin"),
    ...read("suggestedDate"),
    ...read("suggestedStartTime"),
    ...read("durationMin"),
  };
}

export function transcriptRevision(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw invalid("transcript");
  return value;
}

// A synced summary is at most this many bytes, so never more characters.
export const approvedSummary = (value: unknown) => text(value, "summary", MEETING_NOTE_MAX_BYTES);
