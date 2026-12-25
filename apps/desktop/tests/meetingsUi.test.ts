import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  BUILTIN_TRANSCRIPTION_MODELS,
  DEFAULT_TRANSCRIPTION_MODEL,
  type TranscriptionModelDescriptor,
} from "@cal/ai";
import { accountDefaults, storeSource } from "@cal/app-core";
import type { ExternalEvent } from "@cal/calendar-source";
import { LocalStore } from "@cal/sync";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactElement } from "react";
import type { Root } from "react-dom/client";
import { openDatabase } from "../src/main/db";
import { createTranscriptionEngines } from "../src/main/meetings/transcription/engines";
import {
  type AudioApp,
  type AudioPermissions,
  IDLE_RECORDING,
  type MeetingDetail,
  type MeetingPrefs,
  type MeetingsBridge,
  type MeetingsState,
  type RecordingLevels,
  type RecordingState,
  type TranscriptionModelStatus,
  type TranscriptionState,
} from "../src/shared/meetings";

/*
 * Setting up a recording, the recording pill, and the ways into both, rendered into a real
 * (happy-dom) page. The renderer reads `window.cal` as it loads, so its modules are
 * imported once the page exists.
 */
type Renderer = typeof import("./meetingsUiModules");
let ui: Renderer;
let root: Root;
let host: HTMLElement;

const PREFS: MeetingPrefs = {
  consentSeen: false,
  lastTargetKind: null,
  lastBundleId: null,
  lastMicUid: null,
  showFloatingPill: true,
};
const PERMISSIONS: AudioPermissions = {
  microphone: "authorized",
  systemAudioSupported: true,
  speechAnalyzerSupported: true,
  osVersion: "26.0.0",
};
const ZOOM = {
  pid: 1,
  bundleId: "us.zoom.xos",
  name: "zoom.us",
  isBrowser: false,
  audioActive: false,
};
const CHROME = {
  pid: 2,
  bundleId: "com.google.Chrome",
  name: "Google Chrome",
  isBrowser: true,
  audioActive: true,
};

const unused = () => Promise.reject(new Error("Not used"));
const modelStatus = ({
  download,
  ...model
}: TranscriptionModelDescriptor): TranscriptionModelStatus => ({
  ...model,
  downloadable: download !== undefined,
  installed: download === undefined,
  downloading: false,
  paused: false,
  available: model.id === DEFAULT_TRANSCRIPTION_MODEL,
  ...(!model.local && { availabilityReason: "Needs a key." }),
});
const TRANSCRIPTION: TranscriptionState = {
  selectedModelId: DEFAULT_TRANSCRIPTION_MODEL,
  autoDeleteAudio: true,
  locale: null,
  engines: createTranscriptionEngines(
    {
      audio: { appleSpeechStatus: () => unused(), transcribeApple: () => unused() },
      models: { files: () => undefined },
      openAiKey: () => "",
      openAiAvailability: () => ({ available: false }),
      deepgramKey: () => undefined,
    },
    () => null,
  ).map(({ id, displayName, local, customSpec }) => ({
    id,
    displayName,
    local,
    ...(customSpec && { customSpec }),
  })),
  models: BUILTIN_TRANSCRIPTION_MODELS.map(modelStatus),
  failed: [],
  cleanupFailed: [],
  deepgramConnected: false,
};

const OWN = modelStatus({
  id: "custom:1",
  engineId: "custom_local",
  family: "custom",
  displayName: "Moonshine",
  languages: ["en"],
  speedTier: "balanced",
  supportsStreaming: false,
  local: true,
  custom: true,
  customRunner: true,
});

let state: MeetingsState;
let transcription: TranscriptionState;
let transcribed: Set<(state: TranscriptionState) => void>;
let permissions: AudioPermissions;
// What macOS's question gets answered with, or an answer still to come.
let answer: AudioPermissions["microphone"] | Promise<AudioPermissions["microphone"]>;
// The stored meeting a window asks for.
let stored: MeetingDetail | undefined;
let apps: AudioApp[];
let refuse: { code: string; message: string } | undefined;
let calls: [string, ...unknown[]][];
let changed: Set<(state: MeetingsState) => void>;
let leveled: Set<(levels: RecordingLevels) => void>;

const note =
  <A extends unknown[]>(method: string) =>
  async (...args: A) => {
    calls.push([method, ...args]);
    if (refuse) throw refuse;
    return state;
  };
const noteTranscription =
  <A extends unknown[]>(method: string) =>
  async (...args: A) => {
    calls.push([method, ...args]);
    if (refuse) throw refuse;
    return transcription;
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
const bridge: MeetingsBridge = {
  state: async () => state,
  permissions: async () => permissions,
  requestMicAccess: async () => {
    calls.push(["requestMicAccess"]);
    permissions = { ...permissions, microphone: await answer };
    return permissions;
  },
  listApps: async () => apps,
  listInputs: async () => [
    { uid: "built-in", name: "MacBook Microphone", isDefault: true, sampleRate: 48_000 },
    { uid: "airpods", name: "AirPods", isDefault: false, sampleRate: 24_000 },
  ],
  start: note("start"),
  pause: note("pause"),
  resume: note("resume"),
  setMicMuted: note("setMicMuted"),
  stop: note("stop"),
  continuePastEnd: note("continuePastEnd"),
  listMeetings: unused,
  getMeeting: async () => stored,
  findForEvent: async () => undefined,
  updateNotes: unused,
  deleteMeeting: unused,
  searchTranscripts: unused,
  setPrefs: note("setPrefs"),
  onChange: listenTo(() => changed),
  onLevels: listenTo(() => leveled),
  transcriptionState: async () => transcription,
  selectTranscriptionModel: noteTranscription("selectTranscriptionModel"),
  downloadModel: noteTranscription("downloadModel"),
  pauseDownload: noteTranscription("pauseDownload"),
  cancelDownload: noteTranscription("cancelDownload"),
  deleteModel: noteTranscription("deleteModel"),
  registerCustomModel: noteTranscription("registerCustomModel"),
  removeCustomModel: noteTranscription("removeCustomModel"),
  setDeepgramKey: noteTranscription("setDeepgramKey"),
  retryTranscription: noteTranscription("retryTranscription"),
  retryCleanup: noteTranscription("retryCleanup"),
  setTranscriptionPrefs: noteTranscription("setTranscriptionPrefs"),
  onTranscriptionChange: listenTo(() => transcribed),
  // Notes have tests of their own (meetingNotesUi.test.ts).
  notesState: async () => ({
    prefs: { autoSummarize: false, defaultTemplateId: "general", syncSummaries: false },
    templates: [],
    waiting: [],
    failed: [],
  }),
  summarizeMeeting: unused,
  cancelSummary: unused,
  saveTemplate: unused,
  resetTemplate: unused,
  deleteTemplate: unused,
  setNotesPrefs: unused,
  setProposalStatus: unused,
  updateProposalPayload: unused,
  planForEvent: unused,
  publishSummary: unused,
  unpublishSummary: unused,
  removeAllSyncedSummaries: unused,
  onNotesChange: () => () => undefined,
};
const names = () => calls.map(([name]) => name);

beforeAll(async () => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.assign(window, {
    cal: {
      platform: "darwin",
      config: {},
      meetings: bridge,
      openAtLogin: { get: async () => false, set: async (open: boolean) => open },
      joinMeeting: async (url: string) => {
        calls.push(["joinMeeting", url]);
        return true;
      },
    },
  });
  ui = await import("./meetingsUiModules");
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});
beforeEach(() => {
  state = { recording: IDLE_RECORDING, prefs: PREFS, revision: 0 };
  permissions = PERMISSIONS;
  apps = [CHROME, ZOOM];
  answer = "authorized";
  refuse = undefined;
  stored = undefined;
  calls = [];
  changed = new Set();
  leveled = new Set();
  transcription = TRANSCRIPTION;
  transcribed = new Set();
  host = document.createElement("div");
  document.body.append(host);
  root = ui.createRoot(host);
});
afterEach(async () => {
  await ui.act(async () => {
    root.unmount();
    ui.closeOverlay();
    ui.closeEditor();
    ui.select(null);
  });
  document.body.replaceChildren();
});

/** Registers the app's commands, as the app itself does. */
function Commands({ app }: { app: import("./meetingsUiModules").AppState }) {
  ui.useAppCommands(app, { status: "signedOut" }, () => undefined);
  return null;
}
const SIGNED_OUT = {
  auth: { status: "signedOut" as const },
  sync: { pending: 0, connected: false, needsSignIn: false },
};
/** The setup sheet, keyed as App keys it. */
function KeyedSetup() {
  return ui.createElement(ui.RecordSetup, { key: ui.useUi((each) => each.recordSetupKey) });
}
const show = (element: ReactElement) => ui.act(async () => root.render(element));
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
const button = (name: string) => {
  const found = findButton(name);
  if (!found) throw new Error(`No button "${name}"`);
  return found;
};
const click = (element: HTMLElement) => ui.act(async () => element.click());
const press = (key: string, init: KeyboardEventInit = {}, target: EventTarget = document.body) =>
  ui.act(
    async () =>
      void target.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
      ),
  );
const update = (recording: Partial<RecordingState>, prefs: Partial<MeetingPrefs> = {}) =>
  ui.act(async () => {
    state = {
      ...state,
      recording: { ...state.recording, ...recording },
      prefs: { ...state.prefs, ...prefs },
    };
    for (const listener of changed) listener(state);
  });
const emitLevels = (levels: RecordingLevels) =>
  ui.act(async () => {
    for (const listener of leveled) listener(levels);
  });
/** Main's news about transcription; `models` changes some of them, by id. */
const updateTranscription = (
  patch: Partial<Omit<TranscriptionState, "models">>,
  models: Record<string, Partial<TranscriptionModelStatus>> = {},
) =>
  ui.act(async () => {
    transcription = {
      ...transcription,
      ...patch,
      models: transcription.models.map((model) => ({ ...model, ...models[model.id] })),
    };
    for (const listener of transcribed) listener(transcription);
  });
const type = (field: HTMLElement, value: string) =>
  ui.act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
const text = () => document.body.textContent ?? "";

describe("RecordSetup", () => {
  const CALL = { url: "https://us02web.zoom.us/j/81234567890", service: "Zoom" };
  const EVENT = {
    externalId: "ext",
    itemId: "item",
    start: "2026-10-28T10:45:00-07:00",
    end: "2026-10-28T11:15:00-07:00",
  };
  const open = async (options?: Parameters<Renderer["openRecordSetup"]>[0]) => {
    await ui.act(async () => ui.openRecordSetup(options));
    await show(ui.createElement(ui.RecordSetup));
  };
  const fromCall = () => open({ title: "Office hours", call: CALL, event: EVENT });
  const title = () => one("input:not([type=radio])") as HTMLInputElement;
  const source = () =>
    all("input[type=radio]")
      .filter((each) => (each as HTMLInputElement).checked)
      .map((each) => each.closest("label")?.textContent);
  const choose = (name: string) =>
    click(
      all("input[type=radio]").find((each) =>
        each.closest("label")?.textContent?.startsWith(name),
      ) ?? document.body,
    );
  const closed = () => ui.ui.get().overlay === null;

  test("from a call: joins it and records its app, with the event", async () => {
    await fromCall();
    expect(title().value).toBe("Office hours");
    // Chrome is the one playing, but this is a Zoom call.
    expect(source()).toEqual(["zoom.us"]);
    await click(button("Join & Record"));
    expect(calls).toEqual([
      ["joinMeeting", CALL.url],
      [
        "start",
        {
          title: "Office hours",
          target: { kind: "app", pid: 1, bundleId: "us.zoom.xos", name: "zoom.us" },
          micUid: undefined,
          event: EVENT,
          expectedModelId: "apple:system",
        },
      ],
    ]);
    expect(closed()).toBe(true);
  });

  test("on its own: a title to change, All Mac audio, a microphone, and Enter", async () => {
    await open();
    expect(title().value).toBe("Untitled Meeting");
    expect(findButton("Join without recording")).toBeUndefined();
    await choose("All Mac audio");
    const mic = one("select") as HTMLSelectElement;
    expect([...mic.options].map((each) => each.text)).toEqual([
      "Mac default (MacBook Microphone)",
      "MacBook Microphone",
      "AirPods",
    ]);
    await ui.act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(
        mic,
        "airpods",
      );
      mic.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await press("Enter", {}, title());
    expect(calls).toEqual([
      [
        "start",
        {
          title: "Untitled Meeting",
          target: { kind: "all_mac_audio" },
          micUid: "airpods",
          event: undefined,
          expectedModelId: "apple:system",
        },
      ],
    ]);
  });

  test("a browser comes with a note about its other tabs", async () => {
    await open();
    expect(source()).toEqual(["Google ChromePlaying audio"]);
    expect(one("[data-browser-note]").textContent).toBe(
      "Browsers play all tabs through one audio process, so audio from other tabs may be captured.",
    );
    await choose("zoom.us");
    expect(all("[data-browser-note]")).toEqual([]);
    await choose("All Mac audio");
    expect(all("[data-browser-note]")).toEqual([]);
  });

  // The window coming back to the front, with other apps running.
  const refresh = (running: AudioApp[]) =>
    ui.act(async () => {
      apps = running;
      window.dispatchEvent(new Event("focus"));
    });

  test("a chosen app that quits stays chosen, and nothing else is recorded instead", async () => {
    await fromCall();
    await choose("zoom.us");
    await refresh([CHROME]);
    expect(source()).toEqual(["zoom.usNot running"]);
    expect(one("[data-source-gone]").textContent).toBe(
      "Selected app is no longer running. Choose another source or Join without recording.",
    );
    expect((button("Join & Record") as HTMLButtonElement).disabled).toBe(true);
    await press("Enter", {}, title());
    expect(calls).toEqual([]);
    // Another source is one press away.
    await choose("Google Chrome");
    expect(all("[data-source-gone]")).toEqual([]);
    expect((button("Join & Record") as HTMLButtonElement).disabled).toBe(false);
  });

  test("a chosen app that is opened again is recorded as it runs now", async () => {
    await open();
    await choose("zoom.us");
    await refresh([]);
    expect(one("[data-source-gone]").textContent).toBe(
      "Selected app is no longer running. Choose another source.",
    );
    // Its old pid went to another app.
    await refresh([
      { ...CHROME, pid: ZOOM.pid },
      { ...ZOOM, pid: 9 },
    ]);
    expect(source()).toEqual(["zoom.us"]);
    await click(button("Start Recording"));
    expect(calls).toMatchObject([
      ["start", { target: { kind: "app", pid: 9, bundleId: "us.zoom.xos" } }],
    ]);
  });

  test("the reminder to tell the others shows until a recording has been made", async () => {
    await open();
    expect(one("[data-consent]").textContent).toBe(
      "Let participants know you're recording. Audio stays on your Mac and is never uploaded.",
    );
    await update({}, { consentSeen: true });
    expect(all("[data-consent]")).toEqual([]);
  });

  test("says what will transcribe it, and whether that uploads the audio", async () => {
    await open();
    const shown = () => one("[data-transcription] p").textContent;
    expect(shown()).toBe("Transcription: Apple Speech (On-device)");
    await updateTranscription({ selectedModelId: "openai:whisper-1" });
    expect(shown()).toBe("Transcription: OpenAI Whisper (Uploads audio)");
    expect(one("[data-transcription]").textContent).toContain("Not ready. Needs a key.");
    // It no longer promises that audio stays here.
    expect(one("[data-consent]").textContent).toBe(
      "Let participants know you're recording. Their audio is uploaded to be transcribed.",
    );
    await click(button("Change…"));
    expect(ui.ui.get()).toMatchObject({ overlay: "settings", settingsSection: "meetings" });
  });

  // Main's answer to `transcriptionState`, for a test to give when it likes.
  const answering = async (load: () => Promise<TranscriptionState>, work: () => Promise<void>) => {
    const { transcriptionState } = bridge;
    bridge.transcriptionState = load;
    try {
      await work();
    } finally {
      bridge.transcriptionState = transcriptionState;
    }
  };

  test("can't record before it can say what happens to the audio, but can join", async () => {
    let answerNow = (_state: TranscriptionState) => {};
    await answering(
      () => new Promise((resolve) => (answerNow = resolve)),
      async () => {
        await fromCall();
        const start = () => button("Join & Record") as HTMLButtonElement;
        expect(start().disabled).toBe(true);
        await press("Enter", {}, title());
        expect(calls).toEqual([]);
        expect((button("Join without recording") as HTMLButtonElement).disabled).toBe(false);
        await ui.act(async () => answerNow(transcription));
        expect(start().disabled).toBe(false);
        // Nor once the chosen model turns out to be gone.
        await updateTranscription({ selectedModelId: "custom:gone" });
        expect(start().disabled).toBe(true);
        await click(button("Join without recording"));
        expect(names()).toEqual(["joinMeeting"]);
      },
    );
  });

  test("says when its transcription settings can't be loaded, and tries again", async () => {
    let works = false;
    await answering(
      () => (works ? Promise.resolve(transcription) : unused()),
      async () => {
        await fromCall();
        expect(one("[role=alert]").textContent).toContain("couldn't load its transcription");
        expect((button("Join & Record") as HTMLButtonElement).disabled).toBe(true);
        works = true;
        await click(button("Try Again"));
        expect(all("[role=alert]")).toEqual([]);
        expect((button("Join & Record") as HTMLButtonElement).disabled).toBe(false);
      },
    );
  });

  test("a model chosen while macOS asks its question isn't what the user agreed to", async () => {
    permissions = { ...PERMISSIONS, microphone: "notDetermined" };
    let say = (_answer: "authorized") => {};
    answer = new Promise((resolve) => {
      say = resolve;
    });
    await open();
    await click(button("Start Recording"));
    await updateTranscription({ selectedModelId: "deepgram:nova-3" });
    refuse = { code: "model_changed", message: "The transcription model has changed." };
    await ui.act(async () => say("authorized"));
    // Main is told what was shown, not what is chosen now, and refuses.
    expect(calls.at(-1)).toMatchObject(["start", { expectedModelId: "apple:system" }]);
    expect(one("[role=alert]").textContent).toBe("The transcription model has changed.");
    expect(one("[data-consent]").textContent).toContain("Their audio is uploaded");
    refuse = undefined;
    await click(button("Start Recording"));
    expect(calls.at(-1)).toMatchObject(["start", { expectedModelId: "deepgram:nova-3" }]);
  });

  test("promises nothing for a program of the user's own", async () => {
    transcription = { ...TRANSCRIPTION, models: [OWN], selectedModelId: OWN.id };
    await open();
    expect(one("[data-transcription] p").textContent).toBe(
      "Transcription: Moonshine (Custom runner)",
    );
    expect(one("[data-transcription]").textContent).toContain(
      "Audio is passed to your custom local program. Cal does not restrict its network access.",
    );
    expect(one("[data-consent]").textContent).toBe("Let participants know you're recording.");
  });

  test("starts from the source and microphone used last", async () => {
    state = { ...state, prefs: { ...PREFS, lastBundleId: "us.zoom.xos", lastMicUid: "airpods" } };
    await open();
    expect(source()).toEqual(["zoom.us"]);
    expect((one("select") as HTMLSelectElement).value).toBe("airpods");
    await update({}, { lastTargetKind: "all_mac_audio" });
    expect(source()).toEqual(["All Mac audioEverything this Mac plays"]);
  });

  test("without microphone access the call can still be joined", async () => {
    permissions = { ...PERMISSIONS, microphone: "denied" };
    answer = "denied";
    await fromCall();
    expect((button("Join & Record") as HTMLButtonElement).disabled).toBe(true);
    await click(button("Grant Microphone Access"));
    expect(names()).toEqual(["requestMicAccess"]);
    await click(button("Join without recording"));
    expect(calls.at(-1)).toEqual(["joinMeeting", CALL.url]);
    expect(names()).not.toContain("start");
    expect(closed()).toBe(true);
  });

  test("a no to macOS's question leaves the sheet up, with the call one press away", async () => {
    permissions = { ...PERMISSIONS, microphone: "notDetermined" };
    answer = "denied";
    await fromCall();
    await click(button("Join & Record"));
    expect(names()).toEqual(["requestMicAccess"]);
    expect(closed()).toBe(false);
    await click(button("Join without recording"));
    expect(names()).toEqual(["requestMicAccess", "joinMeeting"]);
  });

  test("joining while macOS's question is up doesn't record on a late yes", async () => {
    permissions = { ...PERMISSIONS, microphone: "notDetermined" };
    let say = (_answer: "authorized") => {};
    answer = new Promise((resolve) => {
      say = resolve;
    });
    await fromCall();
    await click(button("Join & Record"));
    await click(button("Join without recording"));
    await show(ui.createElement("div"));
    await ui.act(async () => say("authorized"));
    expect(names()).toEqual(["requestMicAccess", "joinMeeting"]);
  });

  test("a recording that can't start says why, with the call joined all the same", async () => {
    refuse = { code: "app_not_found", message: "That app isn't running anymore." };
    await fromCall();
    await click(button("Join & Record"));
    expect(names()).toEqual(["joinMeeting", "start"]);
    expect(one("[role=alert]").textContent).toBe("That app isn't running anymore.");
    // Trying again doesn't join twice.
    refuse = undefined;
    await click(button("Start Recording"));
    expect(names()).toEqual(["joinMeeting", "start", "start"]);
    expect(closed()).toBe(true);
  });

  test("a recorder that can't be reached doesn't block the call either", async () => {
    const { permissions: works } = bridge;
    bridge.permissions = () => Promise.reject({ code: "exited", message: "The recorder stopped." });
    try {
      await fromCall();
      expect(one("[role=alert]").textContent).toBe("The recorder stopped.");
      await click(button("Join without recording"));
      expect(calls).toEqual([["joinMeeting", CALL.url]]);
    } finally {
      bridge.permissions = works;
    }
  });

  test("while something is recording, only joining is offered", async () => {
    state = {
      ...state,
      recording: { ...IDLE_RECORDING, status: "recording", meetingId: "m", title: "Retro" },
    };
    await fromCall();
    expect(one("[role=status]").textContent).toContain("Already recording Retro.");
    expect((button("Join & Record") as HTMLButtonElement).disabled).toBe(true);
    await click(button("Join without recording"));
    expect(names()).toEqual(["joinMeeting"]);
  });

  test("Escape closes it, and typing in it runs no shortcuts", async () => {
    await open();
    const keys: string[] = [];
    const listener = (event: KeyboardEvent) => keys.push(event.key);
    window.addEventListener("keydown", listener);
    await press("j", { metaKey: true }, title());
    await press("Escape", {}, title());
    window.removeEventListener("keydown", listener);
    expect(keys).toEqual([]);
    expect(closed()).toBe(true);
    expect(calls).toEqual([]);
  });

  test("keys keep working after a click on the sheet's blank space", async () => {
    await open();
    const sheet = one("[role=dialog]");
    // What such a click focuses.
    expect(sheet.tabIndex).toBe(-1);
    await ui.act(async () => sheet.focus());
    await press("Escape", {}, sheet);
    expect(closed()).toBe(true);
  });

  test("Tab stays in the sheet, wrapping at both ends", async () => {
    await open();
    // happy-dom knows no `:enabled`, which trapTab looks for.
    const { querySelectorAll } = Element.prototype;
    Element.prototype.querySelectorAll = function (this: Element, selector: string) {
      return querySelectorAll.call(this, selector.replaceAll(":enabled", ":not([disabled])"));
    } as typeof querySelectorAll;
    try {
      const last = button("Start Recording");
      await ui.act(async () => last.focus());
      await press("Tab", {}, last);
      // Compared here: a failure would otherwise print the whole page.
      expect(document.activeElement === title()).toBe(true);
      await press("Tab", { shiftKey: true }, title());
      expect(document.activeElement === last).toBe(true);
    } finally {
      Element.prototype.querySelectorAll = querySelectorAll;
    }
  });

  test("Enter on the microphone menu or a button is theirs, not the form's", async () => {
    await open();
    await press("Enter", {}, one("select"));
    await press("Enter", {}, button("Cancel"));
    expect(calls).toEqual([]);
    expect(closed()).toBe(false);
  });

  test("opened again while open, it starts over for the new call", async () => {
    refuse = { code: "app_not_found", message: "That app isn't running anymore." };
    await ui.act(async () => ui.openRecordSetup({ title: "Office hours", call: CALL }));
    await show(ui.createElement(KeyedSetup));
    await click(button("Join & Record"));
    expect(findButton("Join & Record")).toBeUndefined();
    const next = { url: "https://us02web.zoom.us/j/99999999999", service: "Zoom" };
    await ui.act(async () => ui.openRecordSetup({ title: "Retro", call: next }));
    expect(title().value).toBe("Retro");
    expect(all("[role=alert]")).toEqual([]);
    await click(button("Join & Record"));
    expect(calls.filter(([name]) => name === "joinMeeting")).toEqual([
      ["joinMeeting", CALL.url],
      ["joinMeeting", next.url],
    ]);
  });
});

describe("RecordingPill", () => {
  const RECORDING: RecordingState = {
    ...IDLE_RECORDING,
    status: "recording",
    meetingId: "m",
    title: "Standup",
    targetAppName: "zoom.us",
    elapsedMs: 65_000,
  };
  const open = async (over: Partial<RecordingState> = {}) => {
    state = { ...state, recording: { ...RECORDING, ...over } };
    await show(ui.createElement(ui.RecordingPill));
  };
  const time = () => one("[role=timer]").textContent;
  const meter = (name: string) =>
    Number(one(`[aria-label="${name} level"]`).getAttribute("aria-valuenow"));

  test("shows only while there is a recording, and the pill is wanted", async () => {
    await show(ui.createElement(ui.RecordingPill));
    expect(all("[data-recording-pill]")).toEqual([]);
    await update(RECORDING);
    expect(one("[data-recording-pill]").textContent).toContain("Standup");
    await update({}, { showFloatingPill: false });
    expect(all("[data-recording-pill]")).toEqual([]);
  });

  test("counts the time and shows both tracks from the levels", async () => {
    await open();
    expect(time()).toBe("01:05");
    expect([meter("You"), meter("Remote")]).toEqual([0, 0]);
    await emitLevels({ mic: 0.1, app: 0.01, elapsedMs: 3_661_000 });
    expect(time()).toBe("1:01:01");
    expect([meter("You"), meter("Remote")]).toEqual([60, 20]);
    await update({ micMuted: true });
    expect([meter("You"), meter("Remote")]).toEqual([0, 20]);
    // Paused, it stands at main's own time.
    await update({ paused: true, status: "paused", elapsedMs: 3_661_200 });
    expect([time(), meter("Remote")]).toEqual(["1:01:01", 0]);
  });

  test("has no Remote meter when only the microphone is recorded", async () => {
    await open({ targetAppName: undefined });
    expect(all("[role=meter]")).toHaveLength(1);
  });

  test("pauses, resumes, mutes and stops", async () => {
    await open();
    await click(button("Pause recording"));
    await update({ status: "paused", paused: true });
    await click(button("Resume recording"));
    const mute = button("Mute my recording");
    expect(mute.title).toContain("Muting in Zoom or Teams doesn't mute what Cal records.");
    await click(mute);
    await update({ micMuted: true });
    await click(button("Unmute my recording"));
    await click(button("Stop recording"));
    expect(calls).toEqual([
      ["pause"],
      ["resume"],
      ["setMicMuted", true],
      ["setMicMuted", false],
      ["stop"],
    ]);
  });

  test("a control that fails says so", async () => {
    await open();
    refuse = { code: "timeout", message: "The recorder didn't answer." };
    await click(button("Stop recording"));
    expect(ui.toasts.get().toast?.message).toBe("The recorder didn't answer.");
  });

  test("says a recording was saved only when it was", async () => {
    const stop = async (over: Partial<MeetingDetail>) => {
      await open();
      await ui.act(async () => ui.toasts.set({ toast: null }));
      stored = {
        id: "m",
        title: "Standup",
        startedAt: 0,
        durationMs: 0,
        status: "recorded",
        targetKind: "app",
        personalNotes: "",
        transcriptRevision: 1,
        createdAt: 0,
        updatedAt: 0,
        segments: [],
        notes: [],
        proposals: [],
        ...over,
      };
      state = { ...state, recording: IDLE_RECORDING };
      await click(button("Stop recording"));
      const shown = ui.toasts.get().toast?.message;
      await show(ui.createElement("div"));
      return shown;
    };
    expect(await stop({ durationMs: 1000 })).toBe("Recording saved on this Mac.");
    expect(await stop({ status: "failed", errorMessage: "Nothing was recorded." })).toBe(
      "Nothing was recorded.",
    );
  });

  test("audio lost on both tracks at once is said once, in a list that is announced", async () => {
    const errors: unknown[] = [];
    const { error } = console;
    console.error = (...args: unknown[]) => errors.push(args);
    try {
      await open({
        warnings: [
          { kind: "overflow", track: "mic" },
          { kind: "overflow", track: "app" },
        ],
      });
    } finally {
      console.error = error;
    }
    expect(all("li").map((each) => each.textContent)).toEqual([
      "Some audio was lost because this Mac couldn't keep up.",
    ]);
    // React complains about repeated keys there.
    expect(errors).toEqual([]);
    expect(one("ul").hasAttribute("role")).toBe(false);
    expect(one("ul").parentElement?.getAttribute("role")).toBe("status");
  });

  test("puts what is wrong into words until it's right again", async () => {
    await open({ warnings: [{ kind: "silent", track: "app", detail: "no_signal" }] });
    expect(text()).toContain("Remote audio is silent.");
    expect(text()).toContain("System Audio Recording permission in System Settings");
    await update({
      warnings: [
        { kind: "stalled", track: "app", detail: "app_not_running" },
        { kind: "write_failed" },
      ],
    });
    expect(all("li").map((each) => each.textContent)).toEqual([
      "Remote audio track stalled. The app isn't running.",
      "Audio can't be saved right now. Cal keeps recording and tries again.",
    ]);
    await update({ warnings: [] });
    expect(all("li")).toEqual([]);
  });

  test("a recording that ended by itself says what was kept until dismissed", async () => {
    await open({ status: "failed", warnings: [{ kind: "storage_failed" }] });
    // Whatever the warning was, main knows how it turned out: kept, lost or empty.
    for (const error of [
      "The recording ended because it couldn't be saved. What was saved by then is kept.",
      "The recording was cut short and couldn't be recovered.",
      "Nothing was recorded.",
    ]) {
      await update({ error });
      expect(all("li").map((each) => each.textContent)).toEqual([error]);
    }
    expect(findButton("Stop recording")).toBeUndefined();
    await click(button("Dismiss"));
    expect(names()).toEqual(["stop"]);
  });

  test("asks at the event's end, and either answer is one press", async () => {
    await open({ scheduledEndPrompt: true });
    expect(text()).toContain("Still in this meeting?");
    // Asking changes nothing by itself.
    expect(calls).toEqual([]);
    await click(button("Keep recording"));
    await click(button("Stop"));
    expect(names()).toEqual(["continuePastEnd", "stop"]);
  });
});

describe("the ways in", () => {
  const CALL: ExternalEvent = {
    id: "call",
    itemId: "item",
    externalId: "ext",
    calendarId: "work",
    title: "Design review",
    start: "2026-10-28T10:00:00-07:00",
    end: "2026-10-28T10:30:00-07:00",
    allDay: false,
    recurring: false,
    busy: true,
    url: "https://meet.google.com/abc-defg-hij",
  };
  const PLAIN: ExternalEvent = { ...CALL, id: "plain", itemId: "plain", url: undefined };
  const make = () => {
    const cal = ui.createCal(storeSource(new LocalStore(openDatabase(":memory:"))));
    // What commands and the event popover read of the app's state.
    const app = {
      events: [CALL, PLAIN],
      upcoming: [],
      calendars: [{ id: "work", title: "Work", color: "#3b82f6", account: "me", writable: true }],
      palette: new Map(),
      data: { tasks: [], blocks: [], projects: [], habits: [] },
      account: accountDefaults,
      device: cal.settings.device,
      refreshEvents: async () => undefined,
      today: "2026-10-28",
      zone: "America/Los_Angeles",
    } as unknown as import("./meetingsUiModules").AppState;
    const wrap = (...children: ReactElement[]) =>
      ui.createElement(ui.CalProvider, {
        cal,
        children: ui.createElement(ui.AppContext.Provider, { value: app }, ...children),
      });
    return { cal, app, wrap };
  };
  const withCommands = async () => {
    const { cal, app, wrap } = make();
    await show(wrap(ui.createElement(Commands, { app }), ui.createElement(ui.RecordingPill)));
    return cal.commands;
  };
  const key = (name: string) => ({
    key: name,
    metaKey: true,
    ctrlKey: false,
    altKey: false,
    shiftKey: true,
  });

  test("⇧⌘J belongs to Join & Transcribe alone, and ⌘J still just joins", async () => {
    const commands = await withCommands();
    const holders = (binding: string) =>
      commands
        .list(true)
        .filter((each) => each.keys.includes(binding))
        .map((each) => each.id);
    expect(holders("mod+shift+j")).toEqual(["meeting.join"]);
    expect(holders("mod+j")).toEqual(["event.join"]);
    await ui.act(async () => ui.select({ kind: "event", id: "call" }));
    commands.handle({ ...key("j"), shiftKey: false }, true);
    expect(calls).toEqual([["joinMeeting", CALL.url]]);
    expect(ui.ui.get().overlay).toBeNull();
    commands.handle(key("J"), true);
    expect(ui.ui.get()).toMatchObject({
      overlay: "recordSetup",
      recordSetup: {
        title: "Design review",
        call: { url: CALL.url, service: "Google Meet" },
        event: { itemId: "item", externalId: "ext", start: CALL.start, end: CALL.end },
      },
    });
  });

  test("Connected Apps Settings opens its own tab, and AI Settings still opens AI", async () => {
    const commands = await withCommands();
    const found = commands.list(true).find(({ id }) => id === "settings.connectedApps");
    expect(found?.title).toBe("Connected Apps Settings…");
    expect(found?.aliases).toEqual(expect.arrayContaining(["mcp", "claude", "assistants"]));
    await ui.act(async () => commands.run("settings.connectedApps"));
    expect(ui.ui.get()).toMatchObject({ overlay: "settings", settingsSection: "connectedApps" });
    await ui.act(async () => commands.run("settings.ai"));
    expect(ui.ui.get()).toMatchObject({ overlay: "settings", settingsSection: "ai" });
  });

  test("⇧⌘J on an event without a call says so", async () => {
    const commands = await withCommands();
    await ui.act(async () => ui.select({ kind: "event", id: "plain" }));
    commands.run("meeting.join");
    expect(ui.ui.get().overlay).toBeNull();
    expect(ui.toasts.get().toast?.message).toBe("That event has no call to join.");
  });

  test("the recording commands are there when they can do something", async () => {
    const commands = await withCommands();
    const offered = () =>
      commands
        .list()
        .map((each) => each.id)
        .filter((id) => id.startsWith("meeting."));
    expect(offered()).toEqual(["meeting.join", "meeting.record", "meeting.notes"]);
    commands.run("meeting.record");
    expect(ui.ui.get()).toMatchObject({ overlay: "recordSetup", recordSetup: {} });
    await update({ status: "recording", meetingId: "m", title: "Standup" });
    expect(offered()).toEqual([
      "meeting.join",
      "meeting.notes",
      "meeting.pause",
      "meeting.mute",
      "meeting.stop",
    ]);
    commands.run("meeting.pause");
    commands.run("meeting.mute");
    commands.run("meeting.stop");
    expect(calls).toEqual([["pause"], ["setMicMuted", true], ["stop"]]);
  });

  test("an event with a call offers both, and shows when it is being recorded", async () => {
    const { wrap } = make();
    await ui.act(async () => ui.openEdit(CALL, "America/Los_Angeles"));
    await show(wrap(ui.createElement(ui.EventPopover)));
    await click(one("[data-join]"));
    expect(calls).toEqual([["joinMeeting", CALL.url]]);
    expect(ui.ui.get().overlay).toBeNull();
    await click(one("[data-join-transcribe]"));
    expect(ui.ui.get()).toMatchObject({
      overlay: "recordSetup",
      recordSetup: { title: "Design review", event: { itemId: "item" } },
    });
    await update({
      status: "recording",
      meetingId: "m",
      event: { itemId: "item", start: CALL.start, end: CALL.end },
    });
    expect(one("[data-recording]").textContent).toBe("Recording…");
    expect(all("[data-join-transcribe]")).toEqual([]);
    expect(all("[data-join]")).toHaveLength(1);
  });

  test("Settings turns the recording bar off and on", async () => {
    const { wrap } = make();
    await show(wrap(ui.createElement(ui.MeetingsSection, { account: SIGNED_OUT })));
    const bar = () => one("[role=switch][aria-label='Show floating recording bar']");
    expect(bar().getAttribute("aria-checked")).toBe("true");
    await click(bar());
    expect(calls).toEqual([["setPrefs", { showFloatingPill: false }]]);
    await update({}, { showFloatingPill: false });
    expect(bar().getAttribute("aria-checked")).toBe("false");
    await click(bar());
    expect(calls.at(-1)).toEqual(["setPrefs", { showFloatingPill: true }]);
  });

  test("an event without one offers neither", async () => {
    const { wrap } = make();
    await ui.act(async () => ui.openEdit(PLAIN, "America/Los_Angeles"));
    await show(wrap(ui.createElement(ui.EventPopover)));
    expect(all("[data-join], [data-join-transcribe]")).toEqual([]);
  });
});

describe("Settings > Meetings", () => {
  const inCal = (element: ReactElement) =>
    show(
      ui.createElement(ui.CalProvider, {
        cal: ui.createCal(storeSource(new LocalStore(openDatabase(":memory:")))),
        children: element,
      }),
    );
  const open = () => inCal(ui.createElement(ui.MeetingsSection, { account: SIGNED_OUT }));
  const row = (id: string) => one(`[data-model="${id}"]`);
  const radio = (id: string) => row(id).querySelector("input") as HTMLInputElement;
  const inRow = (id: string, name: string) => {
    const found = [...row(id).querySelectorAll("button")].find((each) => each.textContent === name);
    if (!found) throw new Error(`No "${name}" on ${id}`);
    return found;
  };
  const field = (label: string) => {
    const found = all("label").find((each) => each.firstElementChild?.textContent === label);
    if (!found) throw new Error(`No field "${label}"`);
    return found.querySelector("input") as HTMLInputElement;
  };

  test("is a page of its own, after AI", async () => {
    await ui.act(async () => ui.ui.set({ overlay: "settings", settingsSection: "meetings" }));
    await inCal(
      ui.createElement(ui.SettingsPanel, {
        auth: { status: "signedOut" },
        sync: { state: "off" } as never,
      }),
    );
    const names = all("nav button").map((each) => each.textContent);
    expect(names[names.indexOf("AI") + 1]).toBe("Meetings");
    expect(names[names.indexOf("Meetings") + 1]).toBe("Connected apps");
    expect(row("apple:system")).toBeDefined();
  });

  test("keeps models that upload audio apart, and says so on each", async () => {
    await open();
    const groupOf = (id: string) => row(id).closest("section")?.querySelector("h3")?.textContent;
    for (const { id, local } of transcription.models) {
      expect(groupOf(id)).toBe(local ? "On this Mac" : "Cloud (your own API key, uploads audio)");
      expect(row(id).querySelector("[data-uploads]")?.textContent).toBe(
        local ? undefined : "Uploads audio to provider",
      );
    }
    expect(row("whisper:base.en").textContent).toContain("Fast · 148 MB · 388 MB memory · English");
    expect(row("deepgram:nova-3").textContent).toContain("Needs a key.");
  });

  test("only a model that is ready can be chosen", async () => {
    await open();
    expect(radio("apple:system").checked).toBe(true);
    expect(radio("whisper:base.en").disabled).toBe(true);
    await updateTranscription({}, { "whisper:base.en": { installed: true, available: true } });
    await click(radio("whisper:base.en"));
    expect(calls).toEqual([["selectTranscriptionModel", "whisper:base.en"]]);
  });

  test("a model downloads with its progress, can be cancelled, and is deleted on a second click", async () => {
    await open();
    const id = "whisper:tiny.en";
    await click(inRow(id, "Download"));
    await updateTranscription(
      {},
      { [id]: { downloading: true, progress: { bytesReceived: 25, totalBytes: 100 } } },
    );
    expect(row(id).querySelector("[role=progressbar]")?.getAttribute("aria-valuenow")).toBe("25");
    await click(inRow(id, "Cancel"));
    await updateTranscription(
      {},
      { [id]: { downloading: false, progress: undefined, installed: true, available: true } },
    );
    await click(inRow(id, "Delete"));
    expect(names()).toEqual(["downloadModel", "cancelDownload"]);
    await click(inRow(id, "Delete"));
    expect(calls.at(-1)).toEqual(["deleteModel", id]);
  });

  test("the form for a model of one's own goes by what each engine says it needs", async () => {
    await open();
    await updateTranscription({
      engines: [
        ...transcription.engines,
        {
          id: "new",
          displayName: "New engine",
          local: true,
          customSpec: { weightsRequired: false, runnerRequired: false, hint: "Needs only a name." },
        },
      ],
    });
    await click(button("Add Custom Local Model…"));
    expect(all("form [role=radio]").map((each) => each.textContent)).toEqual([
      "Your own program",
      "Whisper (whisper.cpp)",
      "NVIDIA Parakeet",
      "New engine",
    ]);
    const ready = () => !(button("Add model") as HTMLButtonElement).disabled;
    await type(field("Name"), "Mine");
    await click(button("Whisper (whisper.cpp)"));
    expect(one("form").textContent).toContain("Cal runs them with whisper-cli.");
    expect(ready()).toBe(false);
    await type(field("Model weights path"), "/m/a.bin");
    expect(ready()).toBe(true);
    await type(field("Model weights path"), "");
    await click(button("New engine"));
    expect(one("form").textContent).toContain("Needs only a name.");
    expect(ready()).toBe(true);
  });

  test("a download is paused and carried on with, and keeps the focus on its buttons", async () => {
    await open();
    const id = "whisper:small";
    const press = async (name: string) => {
      const found = button(name);
      await ui.act(async () => found.focus());
      await click(found);
    };
    const focused = () => document.activeElement?.getAttribute("aria-label");
    const progress = { bytesReceived: 40, totalBytes: 100 };
    await press("Download Whisper Small");
    await updateTranscription({}, { [id]: { downloading: true, progress } });
    expect(focused()).toBe("Pause Whisper Small");
    await press("Pause Whisper Small");
    await updateTranscription({}, { [id]: { downloading: false, paused: true, progress } });
    expect(focused()).toBe("Resume Whisper Small");
    expect(row(id).textContent).toContain("Paused, 40%");
    expect(button("Cancel Whisper Small")).toBeDefined();
    await press("Resume Whisper Small");
    await updateTranscription({}, { [id]: { downloading: true, paused: false } });
    await press("Cancel Whisper Small");
    await updateTranscription({}, { [id]: { downloading: false, progress: undefined } });
    expect(focused()).toBe("Download Whisper Small");
    expect(names()).toEqual(["downloadModel", "pauseDownload", "downloadModel", "cancelDownload"]);
    // Focus that was somewhere else stays there.
    await ui.act(async () => button("Connect…").focus());
    await updateTranscription({}, { [id]: { installed: true } });
    expect(document.activeElement === button("Connect…")).toBe(true);
    expect(button("Delete Whisper Small")).toBeDefined();
  });

  test("each model's choice is described by all that is said about it", async () => {
    transcription = { ...transcription, models: [...transcription.models, OWN] };
    await open();
    const described = (id: string) =>
      radio(id)
        .getAttribute("aria-describedby")
        ?.split(" ")
        .map((each) => document.getElementById(each)?.textContent);
    expect(described("deepgram:nova-3")).toEqual([
      "Uploads audio to provider",
      "Fast · Many languages",
      "English, unless you choose another spoken language below",
      "Needs a key.",
    ]);
    expect(described("custom:1")).toEqual([
      "Audio is passed to your custom local program. Cal does not restrict its network access.",
      "Balanced · English",
    ]);
  });

  test("a language Intl can't name is shown as it is", async () => {
    transcription = {
      ...transcription,
      locale: "en-foo",
      models: [{ ...OWN, languages: ["en-foo", "fr"] }],
    };
    await open();
    expect(row("custom:1").textContent).toContain("Balanced · en-foo, French");
  });

  const FAILED = { meetingId: "m", title: "Standup", startedAt: 0, error: "It isn't ready." };

  test("a recording made for this Mac is uploaded only after a question that names where", async () => {
    transcription = { ...transcription, selectedModelId: "deepgram:nova-3", failed: [FAILED] };
    await open();
    await click(button("Retry on This Mac"));
    expect(calls).toEqual([["retryTranscription", "m", undefined, undefined]]);
    await click(button("Retry with Deepgram…"));
    expect(text()).toContain("Upload this local recording to Deepgram?");
    expect(calls).toHaveLength(1);
    // Another model takes the question back.
    await updateTranscription({ selectedModelId: "openai:gpt-transcribe" });
    expect(findButton("Upload to Deepgram")).toBeUndefined();
    await click(button("Retry with OpenAI…"));
    await click(button("Cancel"));
    expect(calls).toHaveLength(1);
    await click(button("Retry with OpenAI…"));
    await click(button("Upload to OpenAI"));
    expect(calls.at(-1)).toEqual([
      "retryTranscription",
      "m",
      "openai:gpt-transcribe",
      { confirmCloudUpload: true },
    ]);
  });

  test("a recording made for a service goes back there without another question", async () => {
    transcription = {
      ...transcription,
      selectedModelId: "deepgram:nova-3",
      failed: [{ ...FAILED, uploadsTo: "deepgram" }],
    };
    await open();
    await click(button("Retry Transcription"));
    expect(calls).toEqual([["retryTranscription", "m", "deepgram:nova-3", undefined]]);
    await updateTranscription({ selectedModelId: "openai:gpt-transcribe" });
    expect(button("Retry with Deepgram")).toBeDefined();
    await click(button("Retry with OpenAI…"));
    expect(text()).toContain("Upload this recording to OpenAI?");
  });

  test("audio that couldn't be deleted is listed, to try again", async () => {
    await open();
    expect(text()).not.toContain("Audio not deleted");
    await updateTranscription({
      cleanupFailed: [{ ...FAILED, error: "The audio couldn't be deleted." }],
    });
    expect(text()).toContain("The audio couldn't be deleted.");
    await click(button("Try Again"));
    expect(calls).toEqual([["retryCleanup", "m"]]);
  });

  test("a download that fails says why; one that was cancelled says nothing", async () => {
    await open();
    await ui.act(async () => ui.toasts.set({ toast: null }));
    refuse = { code: "cancelled", message: "The download was cancelled." };
    await click(inRow("whisper:tiny.en", "Download"));
    expect(ui.toasts.get().toast).toBeNull();
    refuse = { code: "download_failed", message: "The download didn't finish." };
    await click(inRow("whisper:tiny.en", "Download"));
    expect(ui.toasts.get().toast?.message).toBe("The download didn't finish.");
  });

  test("adds a model of the user's own, and removes it", async () => {
    await open();
    await click(button("Add Custom Local Model…"));
    expect((button("Add model") as HTMLButtonElement).disabled).toBe(true);
    await type(field("Name"), "Moonshine");
    await type(field("Model weights path"), "/m/moonshine.bin");
    expect((button("Add model") as HTMLButtonElement).disabled).toBe(true);
    await type(field("Engine program path"), "/opt/moonshine");
    await type(field("Languages"), "en, fr");
    // Not before the user has said they trust the program, and only for that program.
    expect((button("Add model") as HTMLButtonElement).disabled).toBe(true);
    expect(one("form").textContent).toContain("Cal does not restrict its network access.");
    await click(one("form input[type=checkbox]"));
    expect((button("Add model") as HTMLButtonElement).disabled).toBe(false);
    await type(field("Engine program path"), "/opt/other");
    expect((button("Add model") as HTMLButtonElement).disabled).toBe(true);
    await type(field("Engine program path"), "/opt/moonshine");
    refuse = { code: "invalid_path", message: "There is no program at the engine path." };
    await click(button("Add model"));
    expect(one("[role=alert]").textContent).toBe("There is no program at the engine path.");
    refuse = undefined;
    await click(button("Add model"));
    expect(calls.at(-1)).toEqual([
      "registerCustomModel",
      {
        displayName: "Moonshine",
        engineId: "custom_local",
        weightsPath: "/m/moonshine.bin",
        runnerPath: "/opt/moonshine",
        languages: ["en", "fr"],
        speedTier: "balanced",
      },
    ]);
    expect(all("form")).toEqual([]);
    transcription = { ...transcription, models: [...transcription.models, OWN] };
    await updateTranscription({});
    expect(row("custom:1").querySelector("[data-custom-runner]")?.textContent).toBe(
      "Custom runner",
    );
    expect(row("custom:1").textContent).toContain("Cal does not restrict its network access.");
    expect(row("whisper:base.en").querySelector("[data-custom-runner]")).toBeNull();
    await click(inRow("custom:1", "Remove"));
    await click(inRow("custom:1", "Remove"));
    expect(calls.at(-1)).toEqual(["removeCustomModel", "custom:1"]);
  });

  test("takes a Deepgram key without keeping it in the page", async () => {
    await open();
    await click(button("Connect…"));
    const key = one("input[type=password]") as HTMLInputElement;
    await type(key, "deepgram-secret");
    refuse = { code: "vault_unavailable", message: "This device can't store keys securely." };
    await click(button("Connect"));
    expect(key.value).toBe("");
    expect(one("[role=alert]").textContent).toBe("This device can't store keys securely.");
    refuse = undefined;
    await type(key, "deepgram-secret");
    await click(button("Connect"));
    expect(calls.at(-1)).toEqual(["setDeepgramKey", "deepgram-secret"]);
    expect(document.body.innerHTML).not.toContain("deepgram-secret");
    await updateTranscription({ deepgramConnected: true });
    await click(button("Disconnect"));
    await click(button("Disconnect"));
    expect(calls.at(-1)).toEqual(["setDeepgramKey", null]);
  });

  test("Escape in a form closes the form alone, then Settings", async () => {
    await ui.act(async () => ui.ui.set({ overlay: "settings", settingsSection: "meetings" }));
    await inCal(
      ui.createElement(ui.SettingsPanel, {
        auth: { status: "signedOut" },
        sync: { state: "off" } as never,
      }),
    );
    for (const name of ["Add Custom Local Model…", "Connect…"]) {
      await click(button(name));
      await press("Escape", { isComposing: true }, one("form input"));
      expect(all("form")).toHaveLength(1);
      await press("Escape", {}, one("form input"));
      expect(all("form")).toEqual([]);
      expect(ui.ui.get().overlay).toBe("settings");
      expect(document.activeElement).toBe(button(name));
    }
    await press("Escape", {}, button("Connect…"));
    expect(ui.ui.get().overlay).toBeNull();
  });

  test("a recording that couldn't be transcribed can be tried again", async () => {
    await open();
    await updateTranscription({
      failed: [{ meetingId: "m", title: "Standup", startedAt: 0, error: "It isn't ready." }],
      activeJob: { meetingId: "n", completed: 1, total: 4, modelId: "apple:system" },
    });
    expect(one("[role=status]").textContent).toBe("Transcribing a recording: 1 of 4 parts done");
    expect(text()).toContain("It isn't ready.");
    await click(button("Retry Transcription"));
    expect(calls.at(-1)).toEqual(["retryTranscription", "m", "apple:system", undefined]);
  });

  test("audio is deleted after transcription unless turned off", async () => {
    await open();
    const toggle = one("[role=switch][aria-label='Delete raw audio after transcription']");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await click(toggle);
    expect(calls).toEqual([["setTranscriptionPrefs", { autoDeleteAudio: false }]]);
  });
});
