import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AiRunRequest, AiState } from "@cal/ai";
import { accountDefaults, type Cal, storeSource } from "@cal/app-core";
import type { EventInput, ExternalEvent } from "@cal/calendar-source";
import { FIXTURE_NOW } from "@cal/fixtures";
import { LocalStore } from "@cal/sync";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactElement } from "react";
import type { Root } from "react-dom/client";
import { openDatabase } from "../src/main/db";
import { createFixtureAudio, seedFixtureMeeting } from "../src/main/meetings/fixture";
import { createPublisher } from "../src/main/meetings/publisher";
import { createRecordingManager, type RecordingManager } from "../src/main/meetings/recording";
import { createMeetingStore, type MeetingStore } from "../src/main/meetings/store";
import { createSummarizer, type SummarizerService } from "../src/main/meetings/summarizer";
import type { AuthState, SyncStatus } from "../src/shared/api";
import type {
  FailedTranscription,
  MeetingsBridge,
  MeetingsState,
  NotesState,
  TranscriptionState,
} from "../src/shared/meetings";
import { IDLE_RECORDING } from "../src/shared/meetings";

/*
 * Meeting Notes, its way in from an event, and its settings, rendered into a real (happy-dom)
 * page over the real store and summarizer, with a model that answers from here.
 */
type Renderer = typeof import("./meetingNotesUiModules");
let ui: Renderer;
let root: Root;
let dir: string;
let cal: Cal;
let store: MeetingStore;
let summarizer: SummarizerService;
let recorder: RecordingManager;
let publisher: ReturnType<typeof createPublisher>;
let synced: LocalStore;
let revision: number;
let calls: [string, ...unknown[]][];
let changed: Set<(state: MeetingsState) => void>;
let noted: Set<(state: NotesState) => void>;
let transcription: TranscriptionState;
let sent: AiRunRequest[];
let answer: () => Promise<unknown>;
let events: (EventInput & { id: string })[];
let calendarsReadable: boolean;
let account: { auth: AuthState; sync: SyncStatus };
let closing: Set<() => Promise<void>>;

const SIGNED_IN = {
  auth: { status: "signedIn" as const, userId: "u", email: "me@example.com" },
  sync: { pending: 0, connected: true, needsSignIn: false },
};

const MODEL = {
  connectionId: "c",
  provider: "openai" as const,
  authKind: "api_key" as const,
  modelId: "gpt-smart",
  displayName: "Smart One",
  capabilities: { streaming: true, structuredOutputs: true, effortLevels: [], verified: true },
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
  models: [MODEL],
  preferences: {
    enabled: true,
    defaults: {},
    favorites: [],
    privacy: { includeEventTitles: false, includeEventNotes: false, shareAvailability: false },
  },
};
let ai: AiState;

const state = (): MeetingsState => ({
  recording: IDLE_RECORDING,
  prefs: {
    consentSeen: true,
    lastTargetKind: null,
    lastBundleId: null,
    lastMicUid: null,
    showFloatingPill: true,
  },
  revision,
});
const stored = () => {
  revision++;
  for (const listener of changed) listener(state());
};
const listenTo =
  <T>(listeners: () => Set<(value: T) => void>) =>
  (listener: (value: T) => void) => {
    const set = listeners();
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  };
const bridge = {
  state: async () => state(),
  onChange: listenTo(() => changed),
  listMeetings: async () => store.listMeetings(),
  getMeeting: async (id) => {
    const found = store.getMeeting(id);
    return (
      found && {
        ...found,
        segments: store.listSegments(id),
        notes: store.listNotes(id, synced.user),
        proposals: store.listProposals(id),
      }
    );
  },
  findForEvent: async (event) => store.findMeetingForEvent(event),
  updateNotes: async (id, text) => {
    calls.push(["updateNotes", id, text]);
    store.updateMeeting(id, { personalNotes: text });
    stored();
    const meeting = store.getMeeting(id);
    if (!meeting) throw { code: "not_found", message: "Gone." };
    return meeting;
  },
  deleteMeeting: async (id) => {
    store.deleteMeeting(id);
    publisher.flush();
    stored();
  },
  searchTranscripts: async (query, id) => store.searchTranscripts(query, id),
  transcriptionState: async () => transcription,
  onTranscriptionChange: () => () => undefined,
  retryTranscription: async (...args) => {
    calls.push(["retryTranscription", ...args]);
    return transcription;
  },
  notesState: () => summarizer.notesState(),
  summarizeMeeting: (...args) => {
    calls.push(["summarizeMeeting", ...args]);
    return summarizer.summarizeMeeting(...args);
  },
  cancelSummary: (id) => summarizer.cancelSummary(id),
  saveTemplate: (template) => summarizer.saveTemplate(template),
  resetTemplate: (id) => summarizer.resetTemplate(id),
  deleteTemplate: (id) => summarizer.deleteTemplate(id),
  setNotesPrefs: (patch) => summarizer.setNotesPrefs(patch),
  setProposalStatus: (id, status) => summarizer.setProposalStatus(id, status),
  updateProposalPayload: (id, patch) => summarizer.updateProposalPayload(id, patch),
  planForEvent: (event) => recorder.planForEvent(event),
  publishSummary: (...args) => {
    calls.push(["publishSummary", ...args]);
    return publisher.publishSummary(...args);
  },
  unpublishSummary: (...args) => publisher.unpublishSummary(...args),
  removeAllSyncedSummaries: () => publisher.removeAllSyncedSummaries(),
  onNotesChange: listenTo(() => noted),
} satisfies Partial<MeetingsBridge>;

const calendar = {
  access: async () => "fullAccess" as const,
  calendars: async () => [
    { id: "work", title: "Work", color: "#3b82f6", account: "me", writable: true },
  ],
  events: async () => {
    if (!calendarsReadable) throw new Error("No access");
    return [];
  },
  createEvent: async (input: EventInput) => {
    const event = { ...input, id: `event-${events.length}` };
    events.push(event);
    return event;
  },
  deleteEvent: async (id: string) => {
    events = events.filter((each) => each.id !== id);
  },
};

beforeAll(async () => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.assign(window, {
    cal: {
      platform: "darwin",
      config: {},
      meetings: bridge,
      calendar,
      ai: { state: async () => ai, onChange: () => () => undefined },
      onClosing: listenTo(() => closing),
    },
  });
  ui = await import("./meetingNotesUiModules");
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});
beforeEach(() => {
  Object.assign(window, { cal: { ...window.cal, meetings: bridge, calendar } });
  dir = mkdtempSync(join(tmpdir(), "cal-notes-ui-"));
  revision = 0;
  calls = [];
  sent = [];
  events = [];
  calendarsReadable = true;
  account = SIGNED_IN;
  closing = new Set();
  ai = AI;
  changed = new Set();
  noted = new Set();
  transcription = {
    selectedModelId: "local",
    autoDeleteAudio: true,
    locale: null,
    engines: [{ id: "cloud", displayName: "Deepgram", local: false }],
    models: [],
    failed: [],
    cleanupFailed: [],
    deepgramConnected: false,
  };
  answer = async () => ({
    overview: "Made just now.",
    sections: [],
    decisions: [],
    openQuestions: [],
    actions: [],
    followUps: [],
  });
  store = createMeetingStore(openDatabase(":memory:"), () => FIXTURE_NOW.getTime());
  seedFixtureMeeting(store);
  summarizer = createSummarizer({
    store,
    ai: {
      state: () => ai,
      run: async (request) => {
        sent.push(request);
        return { requestId: request.requestId, text: "", json: await answer(), model: MODEL };
      },
      cancel: () => undefined,
    },
    settingsFile: join(dir, "meeting-notes.json"),
    now: () => FIXTURE_NOW.getTime(),
    onChange: (next) => {
      for (const listener of noted) listener(next);
    },
    onStored: stored,
  });
  summarizer.start();
  synced = new LocalStore(openDatabase(":memory:"));
  synced.setUser("u");
  recorder = createRecordingManager({
    audio: createFixtureAudio(),
    store,
    recordingsDir: join(dir, "recordings"),
    prefsFile: join(dir, "prefs.json"),
    now: () => FIXTURE_NOW.getTime(),
    onChange: stored,
    onLevels: () => undefined,
    openMicSettings: () => undefined,
  });
  publisher = createPublisher({
    store,
    synced,
    account: () =>
      account.auth.status === "signedIn" && !account.sync.needsSignIn
        ? account.auth.userId
        : undefined,
    notes: summarizer.current,
    onStored: stored,
  });
  cal = ui.createCal(storeSource(synced));
  const host = document.createElement("div");
  document.body.append(host);
  root = ui.createRoot(host);
});
afterEach(async () => {
  await ui.act(async () => {
    root.unmount();
    ui.closeOverlay();
    ui.closeEditor();
    ui.toasts.set({ toast: null });
  });
  await summarizer.dispose();
  rmSync(dir, { recursive: true, force: true });
  document.body.replaceChildren();
});

const show = async (element: ReactElement) => {
  const app = {
    calendars: [{ id: "work", title: "Work", color: "#3b82f6", account: "me", writable: true }],
    hidden: [],
    palette: new Map(),
    data: { tasks: [], blocks: [], projects: [], habits: [] },
    account: accountDefaults,
    device: cal.settings.device,
    refreshEvents: async () => undefined,
    today: "2026-10-28",
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  } as unknown as import("./meetingNotesUiModules").AppState;
  await ui.act(async () =>
    root.render(
      ui.createElement(ui.CalProvider, {
        cal,
        children: ui.createElement(ui.AppContext.Provider, { value: app }, element),
      }),
    ),
  );
  await settle();
};
const settle = (ms = 5) => ui.act(async () => void (await Bun.sleep(ms)));
/** The window, keyed as App keys it. */
function KeyedNotes() {
  return ui.createElement(ui.MeetingNotes, {
    key: ui.useUi((each) => each.meetingNotesKey),
    account,
  });
}
const open = async (options?: Parameters<Renderer["openMeetingNotes"]>[0]) => {
  await ui.act(async () => ui.openMeetingNotes(options));
  await show(ui.createElement(KeyedNotes));
};
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const one = (selector: string) => {
  const [found] = all(selector);
  if (!found) throw new Error(`Nothing matches ${selector}`);
  return found;
};
const findButton = (name: string) =>
  all("button").find(
    (each) => each.getAttribute("aria-label") === name || each.textContent?.trim() === name,
  );
const click = async (name: string | HTMLElement) => {
  const element = typeof name === "string" ? findButton(name) : name;
  if (!element) throw new Error(`No button "${name}"`);
  await ui.act(async () => element.click());
  await settle();
};
const type = async (label: string, value: string) => {
  const field =
    all(`input[aria-label="${label}"], textarea[aria-label="${label}"]`)[0] ??
    all("label")
      .find((each) => each.firstElementChild?.textContent === label)
      ?.querySelector<HTMLElement>("input, textarea");
  if (!field) throw new Error(`No field "${label}"`);
  await ui.act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const press = (key: string, target: EventTarget) =>
  ui.act(
    async () =>
      void target.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      ),
  );
const panel = (name: string) => one(`section[aria-label="${name}"]`);
const card = (title: string) => one(`[data-proposal][aria-label="${title}"]`);
const toast = () => ui.toasts.get().toast?.message;
const rows = <T extends "tasks" | "time_blocks" | "meeting_notes">(table: T) =>
  cal.source.list(table);
const meeting = () => {
  const [found] = store.listMeetings();
  if (!found) throw new Error("No meeting");
  return found;
};
const undo = async () => {
  await ui.act(async () => cal.history.undo());
  await settle();
};
// The notes made again, saying something else.
const saveNotes = (overview: string) => {
  const { id, transcriptRevision } = meeting();
  const structured = {
    overview,
    sections: [],
    decisions: [],
    openQuestions: [],
    actions: [{ title: "Raw action", owner: "self", evidenceSegmentIds: [1] }],
    followUps: [],
  };
  store.saveNotes({
    meetingId: id,
    templateId: "general",
    markdown: overview,
    structured,
    transcriptRevision,
  });
};
const sync = async (button = "Sync summary to iPhone") => {
  await click(button);
  await click("Send summary");
};
const another = (title: string, ...lines: string[]) => {
  const { id } = store.createMeeting({
    title,
    startedAt: FIXTURE_NOW.getTime() - 86_400_000,
    durationMs: 60_000,
    status: "recorded",
    targetKind: "microphone",
  });
  store.replaceSegments(
    id,
    lines.map((text, index) => ({
      speaker: "remote" as const,
      startMs: index * 1000,
      endMs: index * 1000 + 900,
      text,
    })),
  );
  return id;
};

describe("Meeting Notes", () => {
  test("shows the newest meeting in four panels", async () => {
    another("Retro", "We shipped it.");
    await open();
    expect(one("[aria-current]").textContent).toContain("Standup");
    expect(panel("Summary and decisions").textContent).toContain("A short check-in.");
    expect(panel("Summary and decisions").textContent).toContain("Plan the beta on Friday at 2 PM");
    expect(panel("Your action items").querySelectorAll("[data-proposal]")).toHaveLength(2);
    expect(panel("Waiting on others").querySelectorAll("[data-proposal]")).toHaveLength(1);
    expect(panel("Follow-up meetings").textContent).toContain("Beta planning");
    expect(all("[data-segment]")).toHaveLength(5);
    expect((one('textarea[aria-label="Your notes"]') as HTMLTextAreaElement).value).toBe(
      "Ask about the beta list.",
    );
  });

  test("opened for one meeting, the list waits behind a button", async () => {
    const id = another("Retro", "We shipped it.");
    await open({ meetingId: id });
    expect(one("[data-meeting]").dataset.meeting).toBe(id);
    expect(all("[data-meeting-list]")).toEqual([]);
    await click("All Meetings");
    expect(all("[data-meeting-list] button")).toHaveLength(2);
  });

  test("opened again while open, shows what it was opened for", async () => {
    const id = another("Retro", "We shipped it.");
    await open();
    expect(one("[data-meeting]").dataset.meeting).toBe(meeting().id);
    await ui.act(async () => ui.openMeetingNotes({ meetingId: id }));
    await settle();
    expect(one("[data-meeting]").dataset.meeting).toBe(id);
    expect(all("[data-meeting-list]")).toEqual([]);
    await ui.act(async () => ui.openMeetingNotes());
    await settle();
    expect(all("[data-meeting-list]")).toHaveLength(1);
  });

  test("Escape in the open template list closes the list alone", async () => {
    await open();
    const trigger = findButton("Template") as HTMLElement;
    await click(trigger);
    const option = one("[role=option]");
    await ui.act(async () => option.focus());
    await press("Escape", option);
    expect(all("[role=listbox]")).toEqual([]);
    expect(ui.ui.get().overlay).toBe("meetingNotes");
    expect(document.activeElement === trigger).toBe(true);
    await press("Escape", trigger);
    expect(ui.ui.get().overlay).toBeNull();
  });

  test("searches titles and transcripts, and opens a line where it was said", async () => {
    const id = another("Retro", "We shipped it.", "The beta comes next.");
    await open();
    await type("Search all meetings", "beta");
    await settle(200);
    expect(all("[data-meeting-list] mark").length).toBeGreaterThan(0);
    const hit = all("[data-hit]").find((each) => each.textContent?.includes("comes next"));
    await click(hit as HTMLElement);
    expect(one("[data-meeting]").dataset.meeting).toBe(id);
    expect(one("[data-segment][data-current]").textContent).toContain("The beta comes next.");
    await type("Search all meetings", "retr");
    await settle(200);
    expect(all("[data-meeting-list] button").map((each) => each.textContent)).toEqual([
      expect.stringContaining("Retro"),
    ]);
  });

  test("a time goes to its line in the transcript", async () => {
    await open();
    const badge = one("[data-evidence]");
    await click(badge);
    const line = one(`[data-segment="${badge.dataset.evidence}"]`);
    expect(line.dataset.current).toBe("true");
    expect(document.activeElement === line).toBe(true);
  });

  test("the transcript has a search of its own, stepped through with Enter", async () => {
    await open();
    await type("Search this transcript", "friday");
    await settle(200);
    expect(all("[data-segment] mark").map((each) => each.textContent)).toEqual([
      "Friday",
      "Friday",
    ]);
    const current = () => one("[data-segment][data-current]").dataset.segment;
    const first = current();
    await press("Enter", one('[aria-label="Search this transcript"]'));
    expect(current()).not.toBe(first);
    await press("Enter", one('[aria-label="Search this transcript"]'));
    expect(current()).toBe(first);
  });

  test("Escape closes an open card first, then the window", async () => {
    await open();
    await click("Edit Send the beta invite");
    await press("Escape", one("form input"));
    expect(all("form")).toEqual([]);
    expect(ui.ui.get().overlay).toBe("meetingNotes");
    await press("Escape", one("[role=dialog]"));
    expect(ui.ui.get().overlay).toBeNull();
  });

  test("deleting a meeting takes a second click, and its synced summary goes too", async () => {
    await summarizer.setNotesPrefs({ syncSummaries: true });
    await open();
    await sync();
    expect(await rows("meeting_notes")).toHaveLength(1);
    await click("Delete Standup");
    expect(store.listMeetings()).toHaveLength(1);
    await click("Delete recording and notes Standup");
    expect(store.listMeetings()).toEqual([]);
    expect(await rows("meeting_notes")).toEqual([]);
  });
});

describe("making notes", () => {
  test("saves the user's own notes first, and says where the transcript goes", async () => {
    await open();
    expect(panel("Summary and decisions").textContent).toContain(
      "Sends the transcript and your notes to OpenAI.",
    );
    await type("Your notes", "Remember the budget");
    await click("Regenerate");
    expect(calls.map(([name]) => name)).toEqual(["updateNotes", "summarizeMeeting"]);
    await settle(20);
    expect(sent[0]?.prompt).toContain("Remember the budget");
    expect(panel("Summary and decisions").textContent).toContain("Made just now.");
  });

  test("another template has notes of its own", async () => {
    await open();
    await click("Template");
    await click(all("[role=option]").find((each) => each.textContent === "Standup") as HTMLElement);
    expect(panel("Summary and decisions").textContent).toContain(
      "No notes from the Standup template yet.",
    );
    await click("Generate notes");
    // With the model on screen, so another default can't take its place.
    expect(calls.at(-1)).toEqual([
      "summarizeMeeting",
      meeting().id,
      {
        templateId: "standup",
        modelRef: { connectionId: "c", modelId: "gpt-smart" },
        effort: "",
      },
    ]);
  });

  test("notes from an older transcript say so", async () => {
    await open();
    expect(panel("Summary and decisions").textContent).not.toContain("has changed since");
    await ui.act(async () => {
      store.replaceSegments(meeting().id, [
        { speaker: "you", startMs: 0, endMs: 1, text: "Said differently." },
      ]);
      stored();
    });
    await settle();
    expect(panel("Summary and decisions").textContent).toContain("has changed since");
    // The old lines are gone, so nothing points at them.
    expect(all("[data-evidence]")).toEqual([]);
  });

  test("a saved model gone from its list: names and uses the one that runs", async () => {
    const saved = { model: { connectionId: "c", modelId: "retired-1" }, effort: "high" };
    ai = { ...AI, preferences: { ...AI.preferences, defaults: { smart: saved } } };
    await open();
    const shown = () =>
      one("button[aria-label^='Model for these notes']").getAttribute("aria-label");
    expect(shown()).toContain(MODEL.displayName);
    await click("Regenerate");
    expect(calls.at(-1)).toMatchObject([
      "summarizeMeeting",
      meeting().id,
      { modelRef: { connectionId: "c", modelId: MODEL.modelId }, effort: "" },
    ]);
  });

  test("a saved model whose account is gone isn't swapped for another account's", async () => {
    const saved = { model: { connectionId: "gone", modelId: "retired-1" } };
    ai = { ...AI, preferences: { ...AI.preferences, defaults: { smart: saved } } };
    await open();
    const label = one("button[aria-label^='Model for these notes']").getAttribute("aria-label");
    expect(label).not.toContain(MODEL.displayName);
    expect(panel("Summary and decisions").textContent).toContain("Choose a model first.");
  });

  test("with AI off, says what is needed", async () => {
    ai = { ...AI, enabled: false };
    await open();
    expect(findButton("Regenerate")).toBeUndefined();
    await click("Open AI settings");
    expect(ui.ui.get()).toMatchObject({ overlay: "settings", settingsSection: "ai" });
  });

  test("the user's notes are saved on closing", async () => {
    await open();
    await type("Your notes", "Late thought");
    await show(ui.createElement("div"));
    expect(meeting().personalNotes).toBe("Late thought");
  });
});

describe("the user's notes", () => {
  const saves = () => calls.filter(([name]) => name === "updateNotes");

  test("are saved before the window closes", async () => {
    await open();
    expect(closing.size).toBe(1);
    await type("Your notes", "Last words");
    await ui.act(async () => void (await Promise.all([...closing].map((save) => save()))));
    expect(meeting().personalNotes).toBe("Last words");
    await show(ui.createElement("div"));
    expect(closing.size).toBe(0);
    expect(saves()).toHaveLength(1);
  });

  test("go with a deleted meeting, without an error", async () => {
    await open();
    await click("Delete Standup");
    await type("Your notes", "Never mind");
    await click("Delete recording and notes Standup");
    expect(store.listMeetings()).toEqual([]);
    expect(all('textarea[aria-label="Your notes"]')).toEqual([]);
    expect(saves()).toEqual([]);
    expect(toast()).toBeUndefined();
  });

  test("are kept when the meeting couldn't be deleted", async () => {
    const meetings = {
      ...bridge,
      deleteMeeting: () => Promise.reject({ code: "failed", message: "Couldn't delete it." }),
    };
    Object.assign(window, { cal: { ...window.cal, meetings } });
    await open();
    await click("Delete Standup");
    await type("Your notes", "Still here");
    await click("Delete recording and notes Standup");
    expect(toast()).toBe("Couldn't delete it.");
    expect(meeting().personalNotes).toBe("Still here");
  });
});

describe("cards", () => {
  test("add a to-do, once, and ⌘Z offers it again", async () => {
    await open();
    const button = findButton("Add to Cal: Send the beta invite") as HTMLElement;
    await ui.act(async () => {
      button.click();
      button.click();
    });
    await settle();
    expect(await rows("tasks")).toMatchObject([
      { title: "Send the beta invite", notes: 'From "Standup" at 00:24' },
    ]);
    expect(card("Send the beta invite").dataset.status).toBe("applied");
    expect(toast()).toBe("Added to Inbox");
    await undo();
    expect(await rows("tasks")).toEqual([]);
    expect(card("Send the beta invite").dataset.status).toBe("pending");
  });

  test("offer Undo for what they added alone", async () => {
    await open();
    await click("Add to Cal: Send the beta invite");
    const offered = ui.toasts.get().toast?.action;
    expect(offered?.label).toBe("Undo");
    // Another step takes the offer away, and one that was held on to does nothing.
    await click("Add to Cal: Share the billing changes");
    await ui.act(async () => offered?.run());
    await settle();
    expect(await rows("tasks")).toHaveLength(2);
    const latest = ui.toasts.get().toast?.action;
    await undo();
    expect(toast()).toBeUndefined();
    await ui.act(async () => latest?.run());
    await settle();
    expect(await rows("tasks")).toMatchObject([{ title: "Send the beta invite" }]);
    // The button itself.
    await undo();
    await click("Add to Cal: Send the beta invite");
    await ui.act(async () => ui.toasts.get().toast?.action?.run());
    await settle();
    expect(await rows("tasks")).toEqual([]);
    expect(card("Send the beta invite").dataset.status).toBe("pending");
  });

  test("what someone else does is waited for, and can't be scheduled", async () => {
    await open();
    expect(findButton("Add & Schedule: Share the billing changes")).toBeUndefined();
    await click("Add to Cal: Share the billing changes");
    expect(await rows("tasks")).toMatchObject([
      { title: "Waiting on others: Share the billing changes" },
    ]);
  });

  test("schedule a to-do in free time", async () => {
    await open();
    await click("Add & Schedule: Send the beta invite");
    expect(toast()).toStartWith("Scheduled: ");
    const [task] = await rows("tasks");
    expect(await rows("time_blocks")).toMatchObject([{ task_uuid: task?.uuid }]);
    expect(toast()).toStartWith("Scheduled: ");
    await undo();
    expect([await rows("tasks"), await rows("time_blocks")]).toEqual([[], []]);
  });

  test("schedule nothing over calendars that can't be read", async () => {
    calendarsReadable = false;
    await open();
    await click("Add & Schedule: Send the beta invite");
    expect(await rows("tasks")).toEqual([]);
    expect(card("Send the beta invite").dataset.status).toBe("pending");
    expect(toast()).toContain("can't see your calendars");
  });

  test("add a follow-up to the calendar, as shown on the card", async () => {
    await open();
    expect(card("Beta planning").textContent).toContain("Fri, Oct 30");
    await click("Add to Cal: Beta planning");
    expect(events).toMatchObject([{ title: "Beta planning", calendarId: "work", allDay: false }]);
    expect(events[0]?.start).toContain("2026-10-30T14:00");
    expect(card("Beta planning").dataset.status).toBe("applied");
    await undo();
    expect(events).toEqual([]);
    expect(card("Beta planning").dataset.status).toBe("pending");
  });

  test("are changed in place before they are added", async () => {
    await open();
    await click("Edit Review the billing pull request");
    await type("Title", "Review billing");
    await type("Minutes", "");
    await click("Save");
    expect(card("Review billing").textContent).toContain("Due Today");
    expect(card("Review billing").textContent).not.toContain("30m");
    await click("Add to Cal: Review billing");
    expect(await rows("tasks")).toMatchObject([{ title: "Review billing" }]);
    expect(await rows("tasks")).not.toMatchObject([{ estimate_min: 30 }]);
  });

  test("are dismissed and brought back", async () => {
    await open();
    await click("Dismiss Beta planning");
    expect(all('[data-proposal][aria-label="Beta planning"]')).toEqual([]);
    await click("Show 1 dismissed");
    await click("Restore Beta planning");
    expect(card("Beta planning").dataset.status).toBe("pending");
  });
});

describe("transcribing again", () => {
  const cloud = {
    id: "nova",
    engineId: "cloud",
    family: "cloud",
    displayName: "Nova",
    languages: ["en"],
    speedTier: "fast",
    supportsStreaming: false,
    local: false,
    downloadable: false,
    installed: true,
    downloading: false,
    paused: false,
    available: true,
  } as const;
  const failed = (id: string, over: Partial<FailedTranscription> = {}) => ({
    meetingId: id,
    title: "Retro",
    startedAt: 0,
    error: "The model stopped.",
    ...over,
  });

  test("isn't offered once the audio is gone", async () => {
    await open();
    expect(all("[data-retry]")).toEqual([]);
  });

  test("a recording made for this Mac is uploaded only after a yes", async () => {
    const id = another("Retro");
    transcription = {
      ...transcription,
      models: [cloud],
      selectedModelId: "nova",
      failed: [failed(id)],
    };
    await open({ meetingId: id });
    expect(panel("Transcript").textContent).toContain("The model stopped.");
    await click("Retry with Deepgram…: Retro");
    expect(calls).toEqual([]);
    expect(one("[data-retry]").textContent).toContain("Upload this local recording to Deepgram?");
    await click("Upload Retro to Deepgram");
    expect(calls).toEqual([["retryTranscription", id, "nova", { confirmCloudUpload: true }]]);
  });

  test("one with a transcript and its audio still asks, and promises no other model", async () => {
    const id = another("Retro", "We shipped it.");
    transcription = { ...transcription, models: [cloud], selectedModelId: "nova" };
    await open({ meetingId: id });
    expect(findButton("Retry on This Mac: Retro")).toBeUndefined();
    await click("Retry with Deepgram…: Retro");
    expect(one("[data-retry]").textContent).toContain("Upload this recording to Deepgram?");
    expect(calls).toEqual([]);
  });
});

describe("summaries on other devices", () => {
  test("are off until turned on, and then sent only by a click", async () => {
    await open();
    expect(findButton("Sync summary to iPhone")).toBeUndefined();
    await ui.act(async () => summarizer.setNotesPrefs({ syncSummaries: true }));
    expect(await rows("meeting_notes")).toEqual([]);
    await click("Dismiss Beta planning");
    await click("Sync summary to iPhone");
    // Nothing goes before the user has seen all of it.
    expect(await rows("meeting_notes")).toEqual([]);
    const shown = (one("[data-approval]") as HTMLTextAreaElement).value;
    await click("Cancel");
    expect(await rows("meeting_notes")).toEqual([]);
    await sync();
    const [row] = await rows("meeting_notes");
    expect(row).toMatchObject({ title: "Standup", template_name: "General" });
    expect(row?.markdown).toBe(shown);
    expect(shown).toContain("A short check-in.");
    // None of the transcript, the user's own notes, or what is on the cards.
    for (const text of [
      "on the export screen today",
      "Ask about the beta list",
      "Send the beta invite",
      "Share the billing changes",
      "Beta planning",
      "action items",
      "Follow-up",
    ])
      expect(row?.markdown).not.toContain(text);
    expect(one("[data-synced]").textContent).toBe("Synced");
  });

  test("are shown as cut and cleaned as they are sent, updated in place, and removed", async () => {
    await summarizer.setNotesPrefs({ syncSummaries: true });
    saveNotes(
      `Join https://us02web.zoom.us/j/81234567890 or https://example.com/doc\n${"é line\n".repeat(9000)}`,
    );
    await open();
    await click("Sync summary to iPhone");
    const shown = (one("[data-approval]") as HTMLTextAreaElement).value;
    await click("Send summary");
    const [row] = await rows("meeting_notes");
    expect(row?.markdown).toBe(shown);
    expect(new TextEncoder().encode(shown).length).toBeLessThanOrEqual(32 * 1024);
    for (const text of ["81234567890", "example.com", "Raw action"])
      expect(shown).not.toContain(text);
    await ui.act(async () => {
      saveNotes("Shorter");
      stored();
    });
    await settle();
    expect(one("[data-synced]").textContent).toBe("An older copy is synced");
    await sync("Update the synced summary");
    expect(await rows("meeting_notes")).toMatchObject([
      { uuid: row?.uuid, markdown: expect.stringContaining("Shorter") },
    ]);
    // Turned off, a copy that is out there can still be taken back.
    await ui.act(async () => summarizer.setNotesPrefs({ syncSummaries: false }));
    await click("Remove the synced summary");
    expect(await rows("meeting_notes")).toEqual([]);
    expect(store.listNotes(meeting().id, "u")[0]?.syncedNoteUuid).toBeUndefined();
  });

  test("aren't sent when the notes changed while they were being read", async () => {
    await summarizer.setNotesPrefs({ syncSummaries: true });
    await open();
    await click("Sync summary to iPhone");
    await ui.act(async () => {
      saveNotes("Made again meanwhile");
      stored();
    });
    await click("Send summary");
    expect(toast()).toContain("have changed");
    expect(await rows("meeting_notes")).toEqual([]);
  });

  test("sent from another account are named as that, and removed from it later", async () => {
    await summarizer.setNotesPrefs({ syncSummaries: true });
    await open();
    await sync();
    await ui.act(async () => synced.setUser("v"));
    account = { ...SIGNED_IN, auth: { ...SIGNED_IN.auth, userId: "v" } };
    await open();
    expect(one("[data-synced]").textContent).toBe("Synced to another account");
    expect(findButton("Sync summary to iPhone")).toBeDefined();
    await click("Remove the synced summary");
    expect(toast()).toContain("another account");
    expect(all("[data-synced]")).toEqual([]);
    synced.setUser("u");
    expect(await rows("meeting_notes")).toEqual([]);
  });
});

describe("summaries and the account", () => {
  const SIGNED_OUT = {
    auth: { status: "signedOut" as const },
    sync: { pending: 0, connected: true, needsSignIn: false },
  };
  const EXPIRED = { ...SIGNED_IN, sync: { ...SIGNED_IN.sync, needsSignIn: true } };
  // One sent earlier, while signed in.
  const sentBefore = async () => {
    await summarizer.setNotesPrefs({ syncSummaries: true });
    await open();
    await sync();
    await show(ui.createElement("div"));
  };

  test.each([
    ["signed out", SIGNED_OUT],
    ["with an expired session", EXPIRED],
  ])("%s, nothing is sent or queued, and signing in is offered", async (_, who) => {
    account = who;
    await summarizer.setNotesPrefs({ syncSummaries: true });
    await open();
    expect(findButton("Sync summary to iPhone")).toBeUndefined();
    await click("Sign in to sync");
    expect(ui.ui.get().overlay).toBe("signIn");
    expect(await rows("meeting_notes")).toEqual([]);
    expect(toast()).toBeUndefined();
  });

  test.each([
    ["signed out", SIGNED_OUT],
    ["with an expired session", EXPIRED],
  ])("%s, one sent before isn't called synced, and can't be updated", async (_, who) => {
    await sentBefore();
    saveNotes("New");
    account = who;
    await open();
    expect(all("[data-synced]")).toEqual([]);
    expect(findButton("Sign in to sync")).toBeDefined();
    expect(findButton("Update the synced summary")).toBeUndefined();
    await click("Remove the synced summary");
    expect(await rows("meeting_notes")).toEqual([]);
    expect(toast()).toContain("Sign in to remove it");
  });

  test("signed in, one is synced only once nothing waits to upload", async () => {
    await sentBefore();
    expect(toast()).toBe("Sending the summary to your iPhone and iPad.");
    account = { ...SIGNED_IN, sync: { pending: 1, connected: true, needsSignIn: false } };
    await open();
    expect(one("[data-synced]").textContent).toBe("Queued to sync");
    account = SIGNED_IN;
    await open();
    expect(one("[data-synced]").textContent).toBe("Synced");
  });

  test("offline, one is queued and said to be", async () => {
    account = { ...SIGNED_IN, sync: { pending: 0, connected: false, needsSignIn: false } };
    await sentBefore();
    expect(await rows("meeting_notes")).toHaveLength(1);
    expect(toast()).toStartWith("Queued.");
    account = { ...account, sync: { ...account.sync, pending: 1 } };
    saveNotes("New");
    await open();
    expect(one("[data-synced]").textContent).toBe("An older copy is queued");
    await click("Remove the synced summary");
    expect(toast()).toContain("once you're back online");
  });

  test("Settings says that syncing them needs signing in", async () => {
    const section = () => show(ui.createElement(ui.MeetingsSection, { account }));
    await section();
    expect(findButton("Sign in…")).toBeUndefined();
    for (const who of [SIGNED_OUT, EXPIRED]) {
      account = who;
      await section();
      expect(document.body.textContent).toContain("Syncing summaries needs you to be signed in.");
      await click("Sign in…");
      expect(ui.ui.get().overlay).toBe("signIn");
      await ui.act(async () => ui.closeOverlay());
    }
  });
});

describe("the ways in", () => {
  const EVENT: ExternalEvent = {
    id: "standup",
    externalId: "standup@fixture",
    calendarId: "work",
    title: "Standup",
    start: "",
    end: "",
    allDay: false,
    recurring: false,
    busy: true,
  };
  const popover = async (event: ExternalEvent) => {
    await ui.act(async () => ui.openEdit(event, "UTC"));
    await show(ui.createElement(ui.EventPopover));
  };

  test("a recorded event opens its notes, call or none", async () => {
    const { eventOccurrenceDate: start = "", id } = meeting();
    const end = new Date(Date.parse(start) + 900_000).toISOString();
    await popover({ ...EVENT, occurrenceDate: start, start, end });
    await click(one("[data-meeting-notes]"));
    expect(ui.ui.get()).toMatchObject({ overlay: "meetingNotes", meetingNotes: { meetingId: id } });
  });

  test("one not recorded yet has notes to write, kept from the event's own", async () => {
    const start = FIXTURE_NOW.toISOString();
    const end = new Date(FIXTURE_NOW.getTime() + 900_000).toISOString();
    const event = { ...EVENT, externalId: "other", title: "Other", notes: "Invite", start, end };
    await popover(event);
    expect(store.listMeetings()).toHaveLength(1);
    await click(one("[data-meeting-notes]"));
    const planned = store.findMeetingForEvent(event);
    expect(planned).toMatchObject({ status: "planned", title: "Other", personalNotes: "" });
    const { meetingNotes } = ui.ui.get();
    expect(meetingNotes.meetingId).toBe(planned?.id ?? "");
    await open(meetingNotes);
    expect(document.body.textContent).toContain("Not recorded yet");
    await type("Your notes", "Agenda");
    await show(ui.createElement("div"));
    expect(store.getMeeting(planned?.id ?? "")?.personalNotes).toBe("Agenda");
    // No write reaches the calendar.
    expect(events).toEqual([]);
    // The window still opens on what was recorded last.
    await open();
    expect(one("[data-meeting]").dataset.meeting).not.toBe(planned?.id);
    await click(all("[data-meeting-list] button")[0] as HTMLElement);
    await click("Delete Other");
    await click("Delete notes Other");
    expect(store.listMeetings()).toHaveLength(1);
  });

  test("an all-day event has no such button", async () => {
    const start = FIXTURE_NOW.toISOString();
    await popover({
      ...EVENT,
      externalId: "other",
      title: "Trip",
      start,
      end: start,
      allDay: true,
    });
    expect(all("[data-meeting-notes]")).toEqual([]);
  });
});

describe("Settings > Meetings, AI meeting notes", () => {
  const section = () => show(ui.createElement(ui.MeetingsSection, { account }));
  const toggle = (label: string) => one(`[role=switch][aria-label="${label}"]`);
  const prefs = async () => (await summarizer.notesState()).prefs;

  test("nothing is sent anywhere until the user turns it on", async () => {
    await section();
    for (const label of [
      "Auto-summarize after transcription",
      "Sync approved summaries to iPhone & iPad",
    ]) {
      expect(toggle(label).getAttribute("aria-checked")).toBe("false");
      await click(toggle(label));
      expect(toggle(label).getAttribute("aria-checked")).toBe("true");
    }
    expect(await prefs()).toMatchObject({ autoSummarize: true, syncSummaries: true });
  });

  test("edits a built-in template and puts it back", async () => {
    await section();
    await click("Edit Standup");
    await type("Name", "Daily");
    await type("Sections, one per line (up to 12)", "Wins\n\n Blockers ");
    await click("Save");
    const daily = async () =>
      (await summarizer.notesState()).templates.find(({ id }) => id === "standup");
    expect(await daily()).toMatchObject({ name: "Daily", sections: ["Wins", "Blockers"] });
    await click("Edit Daily");
    await click("Reset Daily to default");
    expect(await daily()).toMatchObject({ name: "Standup" });
  });

  test("adds a template of the user's own and deletes it", async () => {
    await section();
    await click("New template…");
    await type("Name", "Interview");
    await type("Sections, one per line (up to 12)", "Strengths");
    await click("Add template");
    expect(document.body.textContent).toContain("Interview");
    await click("Delete Interview");
    await click("Delete Interview");
    expect((await summarizer.notesState()).templates).toHaveLength(5);
  });

  test("removes every synced summary", async () => {
    await cal.source.insert("meeting_notes", {
      title: "Standup",
      meeting_started_at: 0,
      markdown: "Notes",
    });
    await section();
    await click("Remove all");
    await click("Remove all synced summaries");
    expect(await rows("meeting_notes")).toEqual([]);
    expect(findButton("Remove all")).toBeUndefined();
  });
});

test("highlights words from their start, whatever their case", () => {
  const marked = (text: string, query: string) =>
    ui.highlighted(text, query).flatMap((part) => (part.match ? [part.text] : []));
  expect(marked("The Beta beats alphabeta", "bet")).toEqual(["Bet"]);
  expect(marked("Pull-request and (.*)", "pull-request .*")).toEqual(["Pull-request"]);
  expect(marked("Anything", "  ")).toEqual([]);
});
