import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeSource } from "@cal/app-core";
import { FIXTURE_NOW, FixtureCalendar } from "@cal/fixtures";
import { LocalStore } from "@cal/sync";
import type { MenuItemConstructorOptions, NotificationConstructorOptions } from "electron";
import { CalAudioError } from "../src/main/calaudio";
import { openDatabase } from "../src/main/db";
import type { RecordingAction } from "../src/main/upcoming";
import { IDLE_RECORDING, type RecordingState } from "../src/shared/meetings";

/*
 * The menu bar and notifications of a recording, with no window open. Electron is replaced
 * by stand-ins that keep what they are given.
 */
type Listener = (details: { actionIndex: number }) => void;
let menu: MenuItemConstructorOptions[] = [];
let notices: FakeNotification[] = [];

class FakeNotification {
  static isSupported = () => true;
  readonly listeners = new Map<string, Listener>();
  constructor(readonly options: NotificationConstructorOptions) {}
  on(event: string, listener: Listener) {
    this.listeners.set(event, listener);
  }
  show() {
    notices.push(this);
  }
}
mock.module("electron", () => ({
  Menu: {
    buildFromTemplate: (items: MenuItemConstructorOptions[]) => {
      menu = items;
    },
  },
  Notification: FakeNotification,
  nativeImage: {
    createEmpty: () => ({ addRepresentation() {}, setTemplateImage() {} }),
  },
  powerMonitor: { on() {} },
  Tray: class {
    setTitle() {}
    setContextMenu() {}
    destroy() {}
  },
}));
const { createDesk } = await import("../src/main/desk");

const RECORDING: RecordingState = {
  ...IDLE_RECORDING,
  status: "recording",
  meetingId: "m",
  title: "Standup",
};
let dir: string;
let state: RecordingState;
let ran: RecordingAction[];
let failure: Error | undefined;
let desk: ReturnType<typeof createDesk>;

const make = (quiet: boolean) => {
  desk = createDesk({
    data: storeSource(new LocalStore(openDatabase(":memory:"))),
    calendar: new FixtureCalendar(),
    now: () => FIXTURE_NOW,
    join: async () => undefined,
    reveal: () => undefined,
    quickEntry: () => undefined,
    recording: {
      state: () => state,
      run: async (action) => {
        ran.push(action);
        if (failure) throw failure;
      },
    },
    file: join(dir, "desk.json"),
    quiet,
  });
  desk.setPrefs({
    menuBar: false,
    callNotices: false,
    morningSummary: null,
    hiddenCalendars: [],
    calendarSets: [],
    calendarSet: "all",
    showDeclined: false,
    freeCalendars: [],
    defaultCalendar: null,
    hour12: true,
  });
};
const change = (over: Partial<RecordingState>) => {
  state = { ...state, ...over };
  desk.recordingChanged();
};
const until = async (what: () => boolean) => {
  for (let tries = 0; !what(); tries++) {
    if (tries > 200) throw new Error("It never happened.");
    await Bun.sleep(5);
  }
};
const labels = () => menu.map((item) => item.label);
const choose = async (label: string) => {
  await until(() => labels().includes(label));
  const click = menu.find((item) => item.label === label)?.click as (() => void) | undefined;
  click?.();
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "desk-"));
  state = RECORDING;
  menu = [];
  notices = [];
  ran = [];
  failure = undefined;
});
afterEach(() => {
  desk.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("a Stop from the menu bar that fails says so, until one works", async () => {
  make(false);
  failure = new CalAudioError("stop got no answer from /Users/someone", "timeout");
  await choose("Stop Recording");
  await until(() => notices.length > 0);
  expect(notices.map(({ options }) => [options.title, options.body])).toEqual([
    ["Couldn't stop the recording", "Cal's audio recorder didn't answer. Try again."],
  ]);
  await until(() => labels().includes("Couldn't stop the recording."));
  // Still recording, so Stop is still there to try again.
  failure = undefined;
  await choose("Stop Recording");
  await until(() => !labels().includes("Couldn't stop the recording."));
  expect(ran).toEqual(["stop", "stop"]);
  expect(notices).toHaveLength(1);
});

test("the question at the event's end comes as one notification, with both answers", async () => {
  make(false);
  change({ scheduledEndPrompt: true });
  change({ elapsedMs: 5000 });
  expect(notices).toHaveLength(1);
  expect(notices[0]?.options.title).toBe("Still in this meeting?");
  expect(notices[0]?.options.actions?.map((action) => action.text)).toEqual([
    "Stop",
    "Keep Recording",
  ]);
  // Nothing stops until it is answered.
  expect(ran).toEqual([]);
  notices[0]?.listeners.get("action")?.({ actionIndex: 1 });
  notices[0]?.listeners.get("action")?.({ actionIndex: 0 });
  expect(ran).toEqual(["keep", "stop"]);
});

test("a stale scheduled-end notification from an earlier meeting cannot stop a new recording", () => {
  make(false);
  change({ meetingId: "meeting-a", scheduledEndPrompt: true });
  expect(notices).toHaveLength(1);
  const oldNotice = notices[0];
  // Meeting A finishes and meeting B starts.
  change({ meetingId: "meeting-b", scheduledEndPrompt: false });
  oldNotice?.listeners.get("action")?.({ actionIndex: 0 });
  oldNotice?.listeners.get("action")?.({ actionIndex: 1 });
  expect(ran).toEqual([]);
});

test("fixture launches keep notices to themselves, each problem once a recording", () => {
  make(true);
  change({ warnings: [{ kind: "write_failed" }] });
  change({ warnings: [] });
  change({ warnings: [{ kind: "write_failed" }] });
  change({ status: "failed", error: "Nothing was recorded." });
  change({ status: "recording", meetingId: "next", warnings: [{ kind: "write_failed" }] });
  const problem =
    "Problem recording Standup | Audio can't be saved right now. Cal keeps recording and tries again.";
  expect(desk.record.notices).toEqual([
    problem,
    "Recording stopped: Standup | Nothing was recorded.",
    problem,
  ]);
  expect(notices).toEqual([]);
});
