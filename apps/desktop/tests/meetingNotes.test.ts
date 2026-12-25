import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AiError, type AiRunRequest, type AiState } from "@cal/ai";
import { readProposalPayload } from "@cal/intents";
import { LocalStore, type SqlDatabase } from "@cal/sync";
import type { IpcMainInvokeEvent } from "electron";
import { openDatabase } from "../src/main/db";
import { createFixtureAudio, seedFixtureMeeting } from "../src/main/meetings/fixture";
import { registerMeetingsIpc } from "../src/main/meetings/ipc";
import { createPublisher } from "../src/main/meetings/publisher";
import { createRecordingManager } from "../src/main/meetings/recording";
import { createMeetingStore, type MeetingStore } from "../src/main/meetings/store";
import { createSummarizer, type SummarizerService } from "../src/main/meetings/summarizer";
import { createFixtureTranscription } from "../src/main/meetings/transcription/fixture";
import type { MeetingsReply, NotesState } from "../src/shared/meetings";

const START = Date.parse("2026-10-28T09:31:00-07:00");
const MODEL = {
  connectionId: "c",
  provider: "openai" as const,
  authKind: "api_key" as const,
  modelId: "gpt-smart",
  displayName: "Smart One",
  capabilities: {
    streaming: true,
    structuredOutputs: true,
    effortLevels: ["low", "high"],
    verified: true,
  },
  sortOrder: 0,
};
const AI: AiState = {
  enabled: true,
  refreshing: [],
  vaultAvailable: true,
  claudeAgentEnabled: false,
  chatGptOAuthEnabled: false,
  connections: [
    {
      id: "c",
      provider: "openai",
      authKind: "api_key",
      label: "OpenAI",
      status: "ready",
      modelCount: 1,
      createdAt: 0,
    },
  ],
  models: [MODEL, { ...MODEL, modelId: "gpt-other", displayName: "Other" }],
  preferences: {
    enabled: true,
    defaults: { smart: { model: { connectionId: "c", modelId: "gpt-smart" }, effort: "high" } },
    favorites: [],
    privacy: { includeEventTitles: false, includeEventNotes: false, shareAvailability: false },
  },
};

const wire = (titles: string[], over: object = {}) => ({
  overview: "We talked.",
  sections: [],
  decisions: [],
  openQuestions: [],
  actions: titles.map((title) => ({
    title,
    owner: "self",
    assigneeName: "",
    dueDate: "",
    estimateMin: 0,
    notes: "",
    // Ids aren't reused, so a second transcript's lines come after the first one's.
    evidenceSegmentIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 999],
  })),
  followUps: [],
  ...over,
});

let dir: string;
let db: SqlDatabase;
let store: MeetingStore;
let clock: number;
let aiState: AiState;
let answer: (request: AiRunRequest) => Promise<unknown>;
let sent: AiRunRequest[];
let canceled: string[];
let states: NotesState[];
let service: SummarizerService;
const file = () => join(dir, "meeting-notes.json");
const create = () =>
  createSummarizer({
    store,
    ai: {
      state: () => aiState,
      run: async (request) => {
        sent.push(request);
        const json = await answer(request);
        return { requestId: request.requestId, text: "", json, model: MODEL };
      },
      cancel: (id) => {
        canceled.push(id);
      },
    },
    settingsFile: file(),
    now: () => clock,
    timeZone: () => "America/Los_Angeles",
    onChange: (state) => states.push(state),
    onStored: () => undefined,
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cal-notes-"));
  clock = START;
  db = openDatabase(":memory:");
  store = createMeetingStore(db, () => clock);
  aiState = AI;
  answer = async () => wire(["Send the deck"]);
  sent = [];
  canceled = [];
  states = [];
  service = create();
  service.start();
});
afterEach(async () => {
  await service.dispose();
  rmSync(dir, { recursive: true, force: true });
});

const add = (...lines: string[]) => {
  const { id } = store.createMeeting({
    title: "Standup",
    startedAt: START,
    status: "recorded",
    targetKind: "microphone",
    personalNotes: "Ask about the beta",
  });
  if (lines.length > 0) say(id, ...lines);
  return id;
};
const say = (id: string, ...lines: string[]) =>
  store.replaceSegments(
    id,
    lines.map((text, index) => ({ speaker: "you" as const, startMs: index, endMs: index, text })),
  );
const until = async (what: () => boolean) => {
  for (let tries = 0; !what(); tries++) {
    if (tries > 300) throw new Error("It never happened.");
    await Bun.sleep(5);
  }
};
const idle = (id: string) =>
  until(() =>
    store
      .listJobs(id)
      .every(({ status, lastError }) => status !== "running" && (status !== "queued" || lastError)),
  );
const make = async (id: string, options = {}) => {
  await service.summarizeMeeting(id, options);
  await idle(id);
};
const code = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: { code?: string }) => error.code ?? String(error),
  );
const titles = (id: string) => store.listProposals(id).map((each) => [each.title, each.status]);

describe("making notes", () => {
  test("sends the transcript to the Meeting notes model and saves notes and proposals together", async () => {
    const id = add("I'll send the deck");
    await make(id);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      role: "smart",
      model: { connectionId: "c", modelId: "gpt-smart" },
      effort: "high",
      schema: { name: "meeting_notes" },
    });
    expect(sent[0]?.prompt).toContain("I'll send the deck");
    expect(sent[0]?.prompt).toContain("Ask about the beta");
    expect(sent[0]?.prompt).toContain("2026-10-28 (Wednesday)");
    const [notes] = store.listNotes(id);
    expect(notes).toMatchObject({
      templateId: "general",
      modelLabel: "Smart One",
      transcriptRevision: 1,
    });
    expect(notes?.markdown).toStartWith("# Standup\n");
    // Line 999 doesn't exist.
    expect(store.listProposals(id)).toMatchObject([
      { title: "Send the deck", evidenceSegmentIds: [1], transcriptRevision: 1 },
    ]);
    expect(states.some((state) => state.active?.meetingId === id)).toBe(true);
    expect(states.at(-1)?.active).toBeUndefined();
  });

  test("takes another template, model and effort when asked", async () => {
    const id = add("Hi");
    await make(id, {
      templateId: "standup",
      modelRef: { connectionId: "c", modelId: "gpt-other" },
      effort: "low",
    });
    expect(sent[0]).toMatchObject({ model: { modelId: "gpt-other" }, effort: "low" });
    expect(sent[0]?.system).toContain("Blockers");
    expect(store.listNotes(id)[0]?.templateId).toBe("standup");
  });

  test("again neither repeats a proposal nor brings back what the user settled", async () => {
    const id = add("Words");
    answer = async () => wire(["Applied", "Dismissed", "Edited", "Kept", "Gone"]);
    await make(id);
    const ids = new Map(store.listProposals(id).map((each) => [each.title, each.id]));
    const of = (title: string) => ids.get(title) ?? "";
    await service.setProposalStatus(of("Applied"), "applied");
    await service.setProposalStatus(of("Dismissed"), "dismissed");
    await service.updateProposalPayload(of("Edited"), { title: "Mine", estimateMin: 15 });
    answer = async () => wire(["applied!", "Dismissed", "Kept", "New"]);
    await make(id);
    const after = [
      ["Applied", "applied"],
      ["Dismissed", "dismissed"],
      ["Mine", "pending"],
      ["Kept", "pending"],
      ["New", "pending"],
    ];
    expect(titles(id)).toEqual(after);
    expect(store.listProposals(id)[3]?.id).toBe(of("Kept"));
    // From a new transcript, under new keys.
    say(id, "Other words");
    expect(store.getMeeting(id)?.transcriptRevision).toBe(2);
    expect(store.listNotes(id)[0]?.transcriptRevision).toBe(1);
    await make(id);
    expect(titles(id)).toEqual(after);
    expect(store.listNotes(id)).toHaveLength(1);
    expect(store.listNotes(id)[0]?.transcriptRevision).toBe(2);
  });

  test("is refused at once with nothing to do it with, or from", async () => {
    const id = add("Words");
    expect(await code(service.summarizeMeeting("nobody"))).toBe("not_found");
    expect(await code(service.summarizeMeeting(add()))).toBe("no_transcript");
    expect(await code(service.summarizeMeeting(id, { templateId: "gone" }))).toBe("not_found");
    aiState = { ...AI, enabled: false };
    expect(await code(service.summarizeMeeting(id))).toBe("disabled");
    aiState = { ...AI, connections: [], models: [] };
    expect(await code(service.summarizeMeeting(id))).toBe("model_not_found");
    expect(store.listJobs(id)).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("is tried again after a passing failure, and given up on after any other", async () => {
    const id = add("Words");
    answer = () => Promise.reject(new AiError("network"));
    await make(id);
    expect(store.listJobs(id)[0]).toMatchObject({ status: "queued", attempts: 1 });
    expect((await service.notesState()).waiting).toEqual([
      { meetingId: id, modelLabel: "Smart One", error: "Couldn't reach the provider." },
    ]);
    answer = () => Promise.reject(new AiError("quota_exceeded"));
    clock += 60_000;
    service.wake();
    await until(() => store.listJobs(id)[0]?.status === "failed");
    expect((await service.notesState()).failed).toMatchObject([
      { meetingId: id, title: "Standup", error: expect.stringContaining("credit") },
    ]);
    expect(sent).toHaveLength(2);
    // Asked for again, it starts afresh and the failure is forgotten.
    answer = async () => wire([]);
    await make(id);
    expect((await service.notesState()).failed).toEqual([]);
    expect(store.listNotes(id)).toHaveLength(1);
  });

  test("gives up on answers that can't be read after three, keeping the notes there were", async () => {
    const id = add("Words");
    await make(id);
    answer = async () => ({ nonsense: true });
    await service.summarizeMeeting(id);
    for (let tries = 0; tries < 3; tries++) {
      await until(() => sent.length === 2 + tries);
      await idle(id);
      clock += 60 * 60_000;
      service.wake();
    }
    await until(() => store.listJobs(id).at(-1)?.status === "failed");
    expect(sent).toHaveLength(4);
    expect(store.listNotes(id)[0]?.markdown).toContain("Send the deck");
  });
});

test("a transcript of nothing but spaces has nothing to make notes from", async () => {
  const id = add("  ", "\n");
  expect(await code(service.summarizeMeeting(id))).toBe("no_transcript");
  // Queued all the same, as after a transcription: it fails once, for good.
  await service.setNotesPrefs({ autoSummarize: true });
  service.transcribed(id);
  await until(() => store.listJobs(id)[0]?.status === "failed");
  expect(store.listJobs(id)[0]).toMatchObject({ attempts: 1 });
  expect((await service.notesState()).failed[0]?.error).toContain("no transcript");
  expect(sent).toEqual([]);
});

describe("deleting a meeting", () => {
  // Wired to the summarizer as main/index.ts does it.
  const recorder = () =>
    createRecordingManager({
      audio: createFixtureAudio(),
      store,
      recordingsDir: join(dir, "recordings"),
      prefsFile: join(dir, "prefs.json"),
      now: () => clock,
      onChange: () => undefined,
      onLevels: () => undefined,
      openMicSettings: () => undefined,
      onDelete: (id) => service.forget(id),
      onDeleted: () => service.deleted(),
    });

  test("takes its waiting and failed notes off every window", async () => {
    const failed = add("Words");
    answer = async () => {
      throw new AiError("auth_invalid");
    };
    await make(failed);
    const waiting = add("Words");
    answer = async () => {
      throw new AiError("network");
    };
    await make(waiting);
    await until(() => states.at(-1)?.waiting[0]?.error !== undefined);
    expect(states.at(-1)).toMatchObject({
      waiting: [{ meetingId: waiting }],
      failed: [{ meetingId: failed }],
    });
    const meetings = recorder();
    await meetings.deleteMeeting(waiting);
    expect(states.at(-1)?.waiting).toEqual([]);
    expect(states.at(-1)?.failed).toHaveLength(1);
    await meetings.deleteMeeting(failed);
    expect(states.at(-1)?.failed).toEqual([]);
  });

  test("stops notes under way first", async () => {
    const id = add("Words");
    answer = async () => {
      await until(() => canceled.length > 0);
      throw new AiError("cancelled");
    };
    await service.summarizeMeeting(id);
    await until(() => sent.length === 1);
    await recorder().deleteMeeting(id);
    expect(canceled).toEqual([sent[0]?.requestId ?? ""]);
  });
});

describe("notes under way", () => {
  // Answers only when told to, or fails when canceled, as the AI service does.
  const held = () => {
    let release = (_value: unknown) => {};
    answer = () =>
      new Promise((resolve, reject) => {
        release = resolve;
        const timer = setInterval(() => {
          if (canceled.length === 0) return;
          clearInterval(timer);
          reject(new AiError("cancelled"));
        }, 1);
      });
    return (value: unknown) => release(value);
  };

  test("stop for a quit, and are made at the next launch", async () => {
    const id = add("Words");
    held();
    await service.summarizeMeeting(id);
    await until(() => sent.length === 1);
    expect(await code(service.summarizeMeeting(id))).toBe("busy");
    await service.dispose();
    expect(canceled).toEqual([sent[0]?.requestId ?? ""]);
    expect(store.listJobs(id)[0]).toMatchObject({ status: "queued", attempts: 0 });
    answer = async () => wire([]);
    service = create();
    service.start();
    await until(() => store.listNotes(id).length === 1);
  });

  test("stop with a deleted meeting, and when the user cancels", async () => {
    const id = add("Words");
    held();
    await service.summarizeMeeting(id);
    await until(() => sent.length === 1);
    service.forget(id);
    store.deleteMeeting(id);
    await until(() => states.at(-1)?.active === undefined);
    expect(store.listJobs(id)).toEqual([]);

    canceled = [];
    const other = add("Words");
    held();
    await service.summarizeMeeting(other);
    await until(() => sent.length === 2);
    await service.cancelSummary(other);
    await until(() => states.at(-1)?.active === undefined);
    expect(store.listJobs(other)[0]?.status).toBe("done");
    expect(store.listNotes(other)).toEqual([]);
    expect((await service.notesState()).failed).toEqual([]);
  });

  test("start over when a new transcript arrives", async () => {
    const id = add("Old words");
    held();
    await service.summarizeMeeting(id, { templateId: "standup" });
    await until(() => sent.length === 1);
    say(id, "New words");
    answer = async () => wire([]);
    service.transcribed(id);
    await until(() => store.listNotes(id).length === 1);
    expect(sent[1]?.prompt).toContain("New words");
    expect(store.listNotes(id)[0]).toMatchObject({ templateId: "standup", transcriptRevision: 2 });
  });
});

describe("after a transcription", () => {
  test("notes are made only with the switch on, AI on and a model to use", async () => {
    const id = add("Words");
    service.transcribed(id);
    expect(store.listJobs(id)).toEqual([]);
    await service.setNotesPrefs({ autoSummarize: true });
    aiState = { ...AI, enabled: false };
    service.transcribed(id);
    aiState = { ...AI, connections: [], models: [] };
    service.transcribed(id);
    expect(store.listJobs(id)).toEqual([]);
    aiState = AI;
    service.transcribed(id);
    await until(() => store.listNotes(id).length === 1);
  });
});

describe("who is sent the transcript", () => {
  const OTHER = { ...MODEL, connectionId: "b", provider: "anthropic" as const, modelId: "claude" };
  const [connection] = AI.connections;
  if (!connection) throw new Error("No connection");
  // Another provider, connected and made the default.
  const switched = (over: Partial<AiState> = {}): AiState => ({
    ...AI,
    connections: [...AI.connections, { ...connection, id: "b", provider: "anthropic" }],
    models: [...AI.models, OTHER],
    preferences: {
      ...AI.preferences,
      defaults: { smart: { model: { connectionId: "b", modelId: "claude" }, effort: "low" } },
    },
    ...over,
  });
  const first = { model: { connectionId: "c", modelId: "gpt-smart" }, effort: "high" };

  test("is settled as notes are asked for, for a retry and after a restart too", async () => {
    const id = add("Words");
    answer = () => Promise.reject(new AiError("network"));
    await make(id);
    expect(store.listJobs(id)[0]?.options).toEqual({
      templateId: "general",
      modelRef: first.model,
      effort: "high",
      provider: "openai",
      modelLabel: "Smart One",
    });
    aiState = switched();
    clock += 60 * 60_000;
    service.wake();
    await until(() => sent.length === 2);
    await idle(id);
    await service.dispose();
    answer = async () => wire([]);
    clock += 60 * 60_000;
    service = create();
    service.start();
    await until(() => store.listNotes(id).length === 1);
    expect(sent).toHaveLength(3);
    for (const request of sent) expect(request).toMatchObject(first);
    expect(store.listNotes(id)[0]?.modelLabel).toBe("Smart One");
  });

  test("fails when a queued effort is no longer supported by the model", async () => {
    const id = add("Words");
    answer = () => Promise.reject(new AiError("network"));
    await make(id);
    expect(sent).toHaveLength(1);
    aiState = {
      ...AI,
      models: AI.models.map((each) =>
        each.modelId === "gpt-smart"
          ? { ...each, capabilities: { ...each.capabilities, effortLevels: ["low"] } }
          : each,
      ),
    };
    clock += 60 * 60_000;
    service.wake();
    await until(() => store.listJobs(id)[0]?.status === "failed");
    expect(sent).toHaveLength(1);
    expect((await service.notesState()).failed[0]?.error).toContain("isn't available anymore");
  });

  test("is settled for automatic notes as they are queued, and not again by a new transcript", async () => {
    await service.dispose();
    const id = add("Words");
    service = create();
    await service.setNotesPrefs({ autoSummarize: true });
    service.transcribed(id);
    aiState = switched();
    say(id, "Other words");
    service.transcribed(id);
    service.start();
    await until(() => store.listNotes(id).length === 1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject(first);
    expect(sent[0]?.prompt).toContain("Other words");
  });

  test.each([
    ["its model is gone", () => switched({ models: [OTHER] })],
    [
      "its connection is another provider's now",
      () =>
        switched({
          connections: [{ ...connection, provider: "anthropic" }],
          models: [{ ...MODEL, provider: "anthropic" }],
        }),
    ],
    ["AI is off", () => switched({ enabled: false })],
  ])("is nobody once %s, until the user chooses again", async (_, next) => {
    await service.dispose();
    const id = add("Words");
    service = create();
    await service.summarizeMeeting(id);
    aiState = next();
    service.start();
    await until(() => store.listJobs(id)[0]?.status === "failed");
    // Not for a retry to get past.
    expect(store.listJobs(id)[0]?.attempts).toBe(1);
    expect((await service.notesState()).failed).toHaveLength(1);
    expect(sent).toEqual([]);
    aiState = switched();
    clock += 60 * 60_000;
    service.wake();
    await Bun.sleep(20);
    expect(sent).toEqual([]);
    const { connectionId, modelId } = OTHER;
    await make(id, { modelRef: { connectionId, modelId } });
    expect(sent).toMatchObject([{ model: { connectionId: "b", modelId: "claude" } }]);
  });

  test("is nobody for a job from before that was kept", async () => {
    await service.dispose();
    const id = add("Words");
    store.enqueueSummary(id, {});
    service = create();
    service.start();
    await until(() => store.listJobs(id)[0]?.status === "failed");
    expect((await service.notesState()).failed[0]?.error).toContain("Choose a model");
    expect(sent).toEqual([]);
  });
});

describe("templates and preferences", () => {
  const own = { id: "mine", name: "Mine", description: "", sections: ["A"], instructions: "x" };

  test("send and share nothing until the user says so", async () => {
    expect((await service.notesState()).prefs).toEqual({
      autoSummarize: false,
      defaultTemplateId: "general",
      syncSummaries: false,
    });
    writeFileSync(
      file(),
      JSON.stringify({ prefs: { syncSummaries: "yes", autoSummarize: 1 }, templates: [{}, own] }),
    );
    const state = await create().notesState();
    expect(state.prefs).toMatchObject({ syncSummaries: false, autoSummarize: false });
    expect(state.templates).toHaveLength(6);
  });

  test("are kept in a private file; built-ins reset and only the user's own are deleted", async () => {
    const [general] = (await service.notesState()).templates;
    if (!general) throw new Error("No templates");
    const { builtIn: _builtIn, ...input } = general;
    await service.saveTemplate({ ...input, name: "Everything" });
    await service.saveTemplate(own);
    await service.setNotesPrefs({ defaultTemplateId: "mine", syncSummaries: true });
    expect(statSync(file()).mode & 0o777).toBe(0o600);
    const again = await create().notesState();
    expect(again.templates[0]).toMatchObject({ name: "Everything", builtIn: true });
    expect(again.prefs).toMatchObject({ defaultTemplateId: "mine", syncSummaries: true });

    expect(await code(service.deleteTemplate("general"))).toBe("invalid_input");
    expect(await code(service.resetTemplate("mine"))).toBe("not_found");
    expect(await code(service.setNotesPrefs({ defaultTemplateId: "gone" }))).toBe("not_found");
    expect((await service.resetTemplate("general")).templates[0]?.name).toBe("General");
    const last = await service.deleteTemplate("mine");
    expect(last.templates).toHaveLength(5);
    expect(last.prefs.defaultTemplateId).toBe("general");
    expect(readFileSync(file(), "utf8")).not.toContain("Mine");
  });
});

describe("proposals", () => {
  test("can be added once, taken back by undo, and edited only while pending", async () => {
    const id = add("Words");
    await make(id);
    const proposal = store.listProposals(id)[0]?.id ?? "";
    await service.updateProposalPayload(proposal, { dueDate: "2026-10-30", notes: "a" });
    const edited = await service.updateProposalPayload(proposal, { notes: null, estimateMin: 30 });
    expect(edited.payload).toEqual({ dueDate: "2026-10-30", estimateMin: 30, edited: true });
    expect(await code(service.updateProposalPayload(proposal, { durationMin: 30 }))).toBe(
      "invalid_input",
    );
    expect((await service.setProposalStatus(proposal, "applied")).appliedAt).toBe(clock);
    expect(await code(service.setProposalStatus(proposal, "applied"))).toBe("already_applied");
    expect(await code(service.updateProposalPayload(proposal, { title: "b" }))).toBe("not_pending");
    expect((await service.setProposalStatus(proposal, "pending")).appliedAt).toBeUndefined();
    expect(await code(service.setProposalStatus("gone", "applied"))).toBe("not_found");
  });

  test("settled for one person or day leave another's alone, from a new transcript too", async () => {
    const id = add("Words");
    const lines = [1, 2, 3, 4, 5];
    const [base] = wire(["Send the list"]).actions;
    const from = (assigneeName: string) => ({ ...base, owner: "other", assigneeName });
    const on = (suggestedDate: string, suggestedStartTime = "") => ({
      title: "Beta planning",
      suggestedDate,
      suggestedStartTime,
      durationMin: 0,
      notes: "",
      evidenceSegmentIds: lines,
    });
    answer = async () =>
      wire([], {
        actions: [from("Sam"), from("Alex")],
        followUps: [on("2026-10-30", "09:00"), on("2026-10-30", "14:00")],
      });
    await make(id);
    const [sam, alex, morning, afternoon] = store.listProposals(id);
    expect([sam, alex].map((each) => readProposalPayload(each?.payload).assigneeName)).toEqual([
      "Sam",
      "Alex",
    ]);
    await service.setProposalStatus(sam?.id ?? "", "applied");
    await service.setProposalStatus(morning?.id ?? "", "dismissed");
    say(id, "Other words");
    await make(id);
    const after = store.listProposals(id);
    expect(after.map(({ status }) => status).sort()).toEqual([
      "applied",
      "dismissed",
      "pending",
      "pending",
    ]);
    const pending = after.filter(({ status }) => status === "pending");
    expect(pending.map(({ payload }) => payload)).toEqual([
      expect.objectContaining({ assigneeName: "Alex" }),
      expect.objectContaining({ suggestedStartTime: "14:00" }),
    ]);
    expect(afternoon?.status).toBe("pending");
  });
});

test("a version 3 database gains what notes were asked for with, keeping its jobs", () => {
  const { id } = store.createMeeting({
    title: "Old",
    startedAt: START,
    status: "recorded",
    targetKind: "microphone",
  });
  store.enqueueJob(id, "summarize");
  db.run("ALTER TABLE local_meeting_jobs DROP COLUMN options_json");
  db.run("PRAGMA user_version = 3");
  const upgraded = createMeetingStore(db, () => clock);
  expect(upgraded.listJobs(id)[0]).toMatchObject({ kind: "summarize", options: undefined });
  expect(upgraded.enqueueSummary(id, { templateId: "standup" })?.options).toEqual({
    templateId: "standup",
  });
});

describe("calls from a window", () => {
  let call: (call: unknown) => Promise<MeetingsReply>;
  beforeEach(() => {
    seedFixtureMeeting(store);
    registerMeetingsIpc(
      (_channel, fn) => {
        call = (each) => fn({} as IpcMainInvokeEvent, each);
      },
      createRecordingManager({
        audio: createFixtureAudio(),
        store,
        recordingsDir: join(dir, "recordings"),
        prefsFile: join(dir, "prefs.json"),
        now: () => clock,
        onChange: () => undefined,
        onLevels: () => undefined,
        openMicSettings: () => undefined,
        transcriptionModel: () => "apple",
        modelAtEnd: (id) => id,
        onRecorded: () => undefined,
      }),
      createFixtureTranscription(() => undefined),
      service,
      createPublisher({
        store,
        synced: new LocalStore(openDatabase(":memory:")),
        account: () => undefined,
        notes: service.current,
        onStored: () => undefined,
      }),
    );
  });
  const refused = async (method: string, ...args: unknown[]) => {
    const reply = await call({ method, args });
    return reply.ok ? "allowed" : reply.error.code;
  };

  test("with the wrong shape are refused", async () => {
    const template = { id: "a", name: "A", description: "", sections: ["B"], instructions: "" };
    const bad: Record<string, unknown[][]> = {
      summarizeMeeting: [
        [],
        [""],
        ["id", null],
        ["id", { templateId: 4 }],
        ["id", { modelRef: "gpt" }],
        ["id", { modelRef: { connectionId: "c" } }],
        ["id", { effort: {} }],
      ],
      cancelSummary: [[], [4]],
      saveTemplate: [
        [],
        [{ ...template, id: "../a" }],
        [{ ...template, name: "" }],
        [{ ...template, name: "a\nb" }],
        [{ ...template, sections: [] }],
        [{ ...template, instructions: "x".repeat(5000) }],
        [{ ...template, builtIn: true }],
      ],
      resetTemplate: [[], [""]],
      deleteTemplate: [[], [{}]],
      setNotesPrefs: [[], [{ syncSummaries: 1 }], [{ other: true }]],
      setProposalStatus: [[], ["id"], ["id", "done"]],
      updateProposalPayload: [
        ["id"],
        ["id", { title: " " }],
        ["id", { dueDate: "2026-02-30" }],
        ["id", { estimateMin: 0 }],
        ["id", { suggestedStartTime: "25:00" }],
        ["id", { edited: true }],
      ],
      publishSummary: [
        ["id"],
        ["id", "note", 1],
        ["id", "note", "1", "text"],
        ["id", "note", -1, "text"],
        ["id", "note", 1, "a".repeat(32 * 1024 + 1)],
        [null, "note", 1, "text"],
      ],
      unpublishSummary: [["id"], [null, "note"], ["id", ""]],
      planForEvent: [
        [],
        [{ title: "A" }],
        [{ start: "2026-10-28T10:00:00Z", end: "2026-10-28T11:00:00Z" }],
        [{ title: "A", start: "today", end: "2026-10-28T11:00:00Z" }],
      ],
    };
    for (const [method, calls] of Object.entries(bad))
      for (const args of calls)
        expect([method, args, await refused(method, ...args)]).toEqual([
          method,
          args,
          "invalid_input",
        ]);
    for (const method of ["transcribed", "flush", "current", "setSyncedNoteUuid"])
      expect(await refused(method, "id", "note")).toBe("invalid_input");
  });

  test("with the right one are answered, the fixture's notes included", async () => {
    const [meeting] = store.listMeetings();
    const reply = await call({ method: "getMeeting", args: [meeting?.id] });
    expect(reply).toMatchObject({
      ok: true,
      value: {
        notes: [{ templateId: "general", transcriptRevision: 1 }],
        proposals: [
          { kind: "task", owner: "self" },
          { kind: "task", owner: "self" },
          { kind: "task", owner: "other" },
          { kind: "event", owner: "self" },
        ],
      },
    });
    expect(await refused("setNotesPrefs", { syncSummaries: true })).toBe("allowed");
    expect(await call({ method: "notesState", args: [] })).toMatchObject({
      ok: true,
      value: { prefs: { syncSummaries: true } },
    });
  });
});
