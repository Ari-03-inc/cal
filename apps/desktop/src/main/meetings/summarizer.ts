import { randomUUID } from "node:crypto";
import {
  AiError,
  BUILTIN_MEETING_TEMPLATES,
  DEFAULT_MEETING_TEMPLATE,
  humanizeModelId,
  type MeetingTemplateInput,
  meetingTemplates,
  renderMeetingNotesMarkdown,
  resolveModelSelection,
  summarizeMeeting,
  toAiErrorInfo,
} from "@cal/ai";
import { toZonedDayKey } from "@cal/domain";
import { meetingProposals, readProposalPayload } from "@cal/intents";
import type {
  MeetingProposal,
  MeetingsBridge,
  NotesPrefs,
  NotesState,
  ProposalPatch,
  SummarizeOptions,
} from "../../shared/meetings";
import type { AiService } from "../ai";
import { readJsonFile, writeJsonFile } from "../ai/files";
import { MeetingsError } from "./errors";
import { parseNotesSettings } from "./input";
import type { MeetingJob, MeetingStore, SummaryRequest } from "./store";

/*
 * Turns transcripts into notes with the user's Meeting notes model, and keeps the templates and
 * preferences for that. It works through its own jobs in meetings.sqlite, apart from the
 * transcription worker, so with AI off, out of credit or slow, recordings are transcribed all
 * the same.
 */

// What windows may call, by the names MeetingsBridge gives them.
export type NotesCalls = Pick<
  MeetingsBridge,
  | "notesState"
  | "summarizeMeeting"
  | "cancelSummary"
  | "saveTemplate"
  | "resetTemplate"
  | "deleteTemplate"
  | "setNotesPrefs"
  | "setProposalStatus"
  | "updateProposalPayload"
>;

const MAX_ATTEMPTS = 3;
// Before the second attempt; each one after waits four times as long.
const RETRY_MS = 30_000;
const POLL_MS = 30_000;
const MAX_TEMPLATES = 50;
// Failures that may be gone in a moment. Anything else is for the user to put right.
const TRANSIENT = new Set([
  "rate_limited",
  "network",
  "timeout",
  "provider_error",
  "invalid_output",
]);

const AI_OFF = "Set up AI, or turn it on, in Settings > AI.";
const NO_MODEL = "Choose a model for Meeting notes in Settings > AI.";
const STOPPED = "The model's connection was closed before the notes were done.";
const NO_TRANSCRIPT = "This meeting has no transcript to make notes from.";

const isWaiting = ({ kind, status }: MeetingJob) => kind === "summarize" && status === "queued";

// Whether anything was said. A line can be all spaces, and says nothing.
const hasWords = (segments: readonly { text: string }[]) =>
  segments.some(({ text }) => text.trim());

// Why notes couldn't be made, for the user, by the codes of AiError.
function reasonFor(error: unknown): { code: string; message: string; retryAfterMs?: number } {
  if (error instanceof MeetingsError) return { code: error.code, message: error.message };
  if (error instanceof AiError)
    return error.code === "cancelled"
      ? { code: error.code, message: STOPPED }
      : toAiErrorInfo(error);
  console.error("Making meeting notes:", error);
  return { code: "provider_error", message: "Something went wrong making the notes." };
}

export type SummarizerService = ReturnType<typeof createSummarizer>;

export function createSummarizer({
  store,
  ai,
  settingsFile,
  now,
  timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone,
  onChange,
  onStored,
}: {
  store: MeetingStore;
  ai: Pick<AiService, "state" | "run" | "cancel">;
  settingsFile: string;
  now(): number;
  timeZone?(): string;
  onChange(state: NotesState): void;
  // A meeting's notes or proposals have changed.
  onStored(): void;
}) {
  let { prefs, templates: saved } = parseNotesSettings(readJsonFile(settingsFile));
  const save = (next: { prefs?: NotesPrefs; templates?: MeetingTemplateInput[] }) => {
    const all = { prefs, templates: saved, ...next };
    writeJsonFile(settingsFile, all);
    prefs = all.prefs;
    saved = all.templates;
  };

  let running = false;
  let timer: NodeJS.Timeout | undefined;
  let loop: Promise<void> | undefined;
  let woken = false;
  let active: { status: NonNullable<NotesState["active"]>; abort: AbortController } | undefined;

  const templates = () => meetingTemplates(saved);
  // The template asked for, or the default if it is gone.
  const templateFor = (id = prefs.defaultTemplateId) => {
    const all = templates();
    const found =
      all.find((each) => each.id === id) ??
      all.find((each) => each.id === prefs.defaultTemplateId) ??
      all[0];
    if (!found) throw new Error("There are no templates.");
    return found;
  };

  const state = (): NotesState => ({
    prefs: { ...prefs, defaultTemplateId: templateFor().id },
    templates: templates(),
    ...(active && { active: active.status }),
    waiting: store.listQueued("summarize").map(({ meetingId, lastError, options }) => ({
      meetingId,
      ...(options?.modelLabel && { modelLabel: options.modelLabel }),
      ...(lastError && { error: lastError }),
    })),
    failed: store
      .listFailed("summarize")
      .map(({ originalModelId: _model, ...recording }) => recording),
  });
  const changed = async () => {
    const next = state();
    onChange(next);
    return next;
  };

  /*
   * `options` with everything settled that would otherwise be up to the defaults of the day
   * the notes are made: the model above all, which says who is sent the transcript.
   */
  const settle = ({ templateId, modelRef, effort }: SummarizeOptions): SummaryRequest => {
    const current = ai.state();
    if (!current.enabled) throw new AiError("disabled", AI_OFF);
    const selection = resolveModelSelection(current, "smart", {
      ...(modelRef && { model: modelRef }),
      ...(effort !== undefined && { effort }),
    });
    if (!selection) throw new AiError("model_not_found", NO_MODEL);
    const { connectionId, modelId, provider, displayName } = selection.model;
    return {
      templateId: templateFor(templateId).id,
      modelRef: { connectionId, modelId },
      // "" leaves it out, whatever the default becomes.
      effort: selection.effort ?? "",
      provider,
      modelLabel: displayName || humanizeModelId(modelId),
    };
  };

  // The model a request was settled on, or an error no retry gets past. Never another one:
  // only the user may choose who else is sent the transcript.
  const settledModel = ({ modelRef, provider, effort = "", modelLabel }: SummaryRequest) => {
    const current = ai.state();
    if (!current.enabled) throw new AiError("disabled", AI_OFF);
    const selection =
      modelRef && resolveModelSelection(current, "smart", { model: modelRef, effort });
    if (
      !selection ||
      selection.model.provider !== provider ||
      (effort !== "" && selection.effort !== effort)
    )
      throw new MeetingsError(
        "model_unavailable",
        `${modelLabel ?? "The model for these notes"} isn't available anymore. Choose a model and make the notes again.`,
      );
    return selection;
  };

  async function summarize(job: MeetingJob) {
    const { meetingId, options = {} } = job;
    const meeting = store.getMeeting(meetingId);
    if (!meeting) return;
    const abort = new AbortController();
    const { signal } = abort;
    const template = templateFor(options.templateId);
    const current = {
      abort,
      status: { meetingId, templateId: template.id, completed: 0, total: 1 },
    };
    active = current;
    onChange(state());
    try {
      const segments = store.listSegments(meetingId);
      if (!hasWords(segments)) throw new MeetingsError("no_transcript", NO_TRANSCRIPT);
      const { model, effort = "" } = settledModel(options);
      const zone = timeZone();
      const held = new Date(meeting.startedAt);
      const inWords = (format: Intl.DateTimeFormatOptions) =>
        new Intl.DateTimeFormat("en-US", { ...format, timeZone: zone }).format(held);
      const notes = await summarizeMeeting({
        meeting: {
          title: meeting.title,
          date: toZonedDayKey(meeting.startedAt, zone),
          weekday: inWords({ weekday: "long" }),
          timeZone: zone,
        },
        template,
        segments,
        personalNotes: meeting.personalNotes,
        signal,
        run: async (request) => {
          const requestId = `meeting-notes:${randomUUID()}`;
          const stop = () => ai.cancel(requestId);
          signal.addEventListener("abort", stop, { once: true });
          try {
            const { connectionId, modelId } = model;
            const result = await ai.run({
              requestId,
              role: "smart",
              model: { connectionId, modelId },
              effort,
              ...request,
            });
            return result.json;
          } finally {
            signal.removeEventListener("abort", stop);
          }
        },
        onProgress: (completed, total) => {
          current.status = { ...current.status, completed, total };
          onChange(state());
        },
      });
      signal.throwIfAborted();
      const { transcriptRevision } = meeting;
      store.commitSummary(
        job,
        {
          meetingId,
          templateId: template.id,
          markdown: renderMeetingNotesMarkdown(notes, segments, {
            title: meeting.title,
            when: inWords({ dateStyle: "long" }),
            templateName: template.name,
          }),
          structured: notes,
          modelLabel: model.displayName || humanizeModelId(model.modelId),
          // That of the transcript read above: if there is another by now, these are stale.
          transcriptRevision,
        },
        meetingProposals({ id: meetingId, transcriptRevision }, notes),
      );
    } catch (error) {
      // Stopped for a quit, a deletion or a new transcript. A canceled job has ended already.
      if (signal.aborted) return store.releaseJob(job.id);
      const { code, message, retryAfterMs = 0 } = reasonFor(error);
      const again = TRANSIENT.has(code) && job.attempts < MAX_ATTEMPTS;
      const wait = Math.max(RETRY_MS * 4 ** (job.attempts - 1), retryAfterMs);
      store.failJob(job.id, message, again ? now() + wait : undefined);
    } finally {
      active = undefined;
    }
  }

  async function drain() {
    while (running) {
      woken = false;
      const job = store.nextDueJob("summarize");
      if (!job) return;
      await summarize(job);
      onChange(state());
      onStored();
    }
  }

  function wake() {
    woken = true;
    if (!running || loop) return;
    loop = drain()
      // The database is busy or broken; the next poll tries again.
      .catch((error: unknown) => {
        woken = false;
        console.error("Meeting notes jobs:", error);
      })
      .finally(() => {
        loop = undefined;
        if (woken) wake();
      });
  }

  const stop = (meetingId: string) => {
    if (active?.status.meetingId === meetingId) active.abort.abort();
  };
  const proposalWith = (id: string): MeetingProposal => {
    const proposal = store.getProposal(id);
    if (!proposal) throw new MeetingsError("not_found", "That suggestion is no longer here.");
    return proposal;
  };

  const calls: NotesCalls = {
    notesState: async () => state(),

    async summarizeMeeting(meetingId, options = {}) {
      if (!store.getMeeting(meetingId))
        throw new MeetingsError("not_found", "That meeting is no longer here.");
      if (!hasWords(store.listSegments(meetingId)))
        throw new MeetingsError("no_transcript", NO_TRANSCRIPT);
      if (options.templateId && !templates().some(({ id }) => id === options.templateId))
        throw new MeetingsError("not_found", "That template is no longer here.");
      let request: SummaryRequest;
      try {
        request = settle(options);
      } catch (error) {
        // Said at once rather than as a failed job.
        const { code, message } = toAiErrorInfo(error);
        throw new MeetingsError(code, message);
      }
      if (!store.enqueueSummary(meetingId, request))
        throw new MeetingsError("busy", "Notes for this meeting are being made right now.");
      wake();
      return changed();
    },
    async cancelSummary(meetingId) {
      for (const job of store.listJobs(meetingId))
        if (job.kind === "summarize" && (job.status === "queued" || job.status === "running"))
          store.completeJob(job.id);
      stop(meetingId);
      return changed();
    },

    async saveTemplate(template) {
      const others = saved.filter(({ id }) => id !== template.id);
      if (others.length >= MAX_TEMPLATES)
        throw new MeetingsError("too_many", "Delete a template you don't use first.");
      // In its old place if it had one.
      const at = saved.findIndex(({ id }) => id === template.id);
      save({ templates: at < 0 ? [...saved, template] : saved.with(at, template) });
      return changed();
    },
    async resetTemplate(id) {
      if (!BUILTIN_MEETING_TEMPLATES.some((each) => each.id === id))
        throw new MeetingsError("not_found", "Only a built-in template can be reset.");
      save({ templates: saved.filter((each) => each.id !== id) });
      return changed();
    },
    async deleteTemplate(id) {
      if (BUILTIN_MEETING_TEMPLATES.some((each) => each.id === id))
        throw new MeetingsError("invalid_input", "Built-in templates can't be deleted.");
      save({
        templates: saved.filter((each) => each.id !== id),
        ...(prefs.defaultTemplateId === id && {
          prefs: { ...prefs, defaultTemplateId: DEFAULT_MEETING_TEMPLATE },
        }),
      });
      return changed();
    },
    async setNotesPrefs(patch) {
      const { defaultTemplateId } = patch;
      if (defaultTemplateId && !templates().some(({ id }) => id === defaultTemplateId))
        throw new MeetingsError("not_found", "That template is no longer here.");
      save({ prefs: { ...prefs, ...patch } });
      return changed();
    },

    async setProposalStatus(id, status) {
      const proposal = proposalWith(id);
      // So two clicks can't add it twice.
      if (status === "applied" && proposal.status === "applied")
        throw new MeetingsError("already_applied", "This is already in Cal.");
      store.setProposalStatus(id, status);
      onStored();
      return proposalWith(id);
    },
    async updateProposalPayload(id, patch) {
      const { kind, status, title, payload } = proposalWith(id);
      if (status !== "pending")
        throw new MeetingsError("not_pending", "This suggestion can't be changed anymore.");
      const { title: newTitle = title, ...details } = patch;
      const wrong = kind === "task" ? EVENT_DETAILS : TASK_DETAILS;
      if (wrong.some((name) => details[name] !== undefined))
        throw new MeetingsError("invalid_input", "Invalid suggestion.");
      const next = readProposalPayload({
        ...readProposalPayload(payload),
        // undefined would undo what isn't being changed; null is dropped as it is read.
        ...Object.fromEntries(Object.entries(details).filter(([, value]) => value !== undefined)),
        edited: true,
      });
      store.updateProposal(id, newTitle, next);
      onStored();
      return proposalWith(id);
    },
  };

  return {
    ...calls,
    current: state,

    // A meeting has a new transcript. Makes notes from it only if the user asked for that and
    // there is a model to do it.
    transcribed(meetingId: string) {
      // Notes being made from the old transcript start over with the new one.
      stop(meetingId);
      if (!prefs.autoSummarize) return;
      const current = ai.state();
      if (!current.enabled || !resolveModelSelection(current, "smart")) return;
      // Notes already waiting keep the model they were asked for with.
      const waiting = store.listJobs(meetingId).find((job) => isWaiting(job) && job.options);
      store.enqueueSummary(meetingId, waiting?.options ?? settle({}));
      wake();
      onChange(state());
    },

    start() {
      if (running) return;
      running = true;
      timer = setInterval(wake, POLL_MS).unref();
      wake();
    },
    wake,
    // Stops working on a meeting that is about to go.
    forget: stop,
    // Its jobs went with it, so windows stop showing them as waiting or failed.
    deleted: () => onChange(state()),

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

const TASK_DETAILS = [
  "assigneeName",
  "dueDate",
  "estimateMin",
] as const satisfies readonly (keyof ProposalPatch)[];
const EVENT_DETAILS = [
  "suggestedDate",
  "suggestedStartTime",
  "durationMin",
] as const satisfies readonly (keyof ProposalPatch)[];
