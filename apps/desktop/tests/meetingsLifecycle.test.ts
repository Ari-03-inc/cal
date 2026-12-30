import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SqlDatabase } from "@cal/sync";
import type { IpcMainInvokeEvent } from "electron";
import { CalAudio, CalAudioError } from "../src/main/calaudio";
import { openDatabase } from "../src/main/db";
import { createFixtureAudio } from "../src/main/meetings/fixture";
import { registerMeetingsIpc } from "../src/main/meetings/ipc";
import {
  createRecordingManager,
  type RecordingManager,
  type RecordingOptions,
} from "../src/main/meetings/recording";
import { createMeetingStore, type MeetingStore } from "../src/main/meetings/store";
import { createSummarizer } from "../src/main/meetings/summarizer";
import { createFixtureTranscription } from "../src/main/meetings/transcription/fixture";
import { recordingMenu } from "../src/main/upcoming";
import type {
  MeetingsReply,
  MeetingsState,
  RecordingLevels,
  RecordingState,
  StartRecordingInput,
} from "../src/shared/meetings";

/*
 * Recording end to end against tests/fakeCalaudio.ts, a real process that speaks the
 * helper's protocol. A script in `micUid` says what it reports and how it fails.
 */
const FAKE = join(import.meta.dir, "fakeCalaudio.ts");
const START = Date.parse("2026-10-28T10:00:00-07:00");
const MIN = 60_000;
// How long the helper may take to answer: plenty, or next to nothing where it won't.
const USUAL = 2000;
const SOON = 50;

let base: string;
let root: string;
let clock: number;
let db: SqlDatabase;
let store: MeetingStore;
let states: MeetingsState[];
let levels: RecordingLevels[];
let micSettings: number;
let open: RecordingManager[];
let waits: { start: number; stop: number };

beforeAll(() => {
  process.env.FAKE_CALAUDIO_RECORDS = "1";
});
afterAll(() => {
  delete process.env.FAKE_CALAUDIO_RECORDS;
});
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "meetings-"));
  root = join(base, "recordings");
  clock = START;
  db = openDatabase(":memory:");
  store = createMeetingStore(db, () => clock);
  states = [];
  levels = [];
  micSettings = 0;
  open = [];
  waits = { start: USUAL, stop: USUAL };
});
afterEach(async () => {
  delete process.env.FAKE_CALAUDIO_MIC;
  await Promise.all(open.map((each) => each.dispose()));
  rmSync(base, { recursive: true, force: true });
});

function manager(over: Partial<RecordingOptions> = {}, binary = FAKE) {
  const made = createRecordingManager({
    audio: new CalAudio(binary, root, waits),
    store,
    recordingsDir: root,
    prefsFile: join(base, "meetings-prefs.json"),
    now: () => clock,
    onChange: (state) => states.push(state),
    onLevels: (each) => levels.push(each),
    openMicSettings: () => micSettings++,
    ...over,
  });
  open.push(made);
  return made;
}
const ZOOM = { kind: "app", pid: 12, bundleId: "us.zoom.xos", name: "zoom.us" } as const;
const input = (script: object = {}, over: Partial<StartRecordingInput> = {}) => ({
  title: "Standup",
  target: ZOOM,
  micUid: JSON.stringify(script),
  ...over,
});
const level = (over: object = {}) => ({
  event: "levels",
  mic: 0.1,
  app: 0.2,
  elapsedMs: 700,
  paused: false,
  micMuted: false,
  ...over,
});
const until = async (what: () => boolean) => {
  for (let tries = 0; !what(); tries++) {
    if (tries > 300) throw new Error("It never happened.");
    await Bun.sleep(10);
  }
};
const statuses = () => states.map((state) => state.recording.status);
const kinds = (state: MeetingsState) =>
  state.recording.warnings.map(({ kind, track }) => (track ? `${kind}:${track}` : kind));
const code = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: { code?: string }) => error.code,
  );
const jobs = (id = "") => store.listJobs(id).map((job) => `${job.kind} ${job.status}`);

describe("a recording", () => {
  test("starts, pauses, resumes, mutes, stops and queues its transcript", async () => {
    const meetings = manager();
    expect(meetings.state().recording.status).toBe("idle");
    const started = await meetings.start(
      input(
        { events: [level()] },
        {
          event: {
            externalId: "ext",
            itemId: "item",
            start: "2026-10-28T10:00:00-07:00",
            end: "2026-10-28T10:30:00-07:00",
          },
        },
      ),
    );
    expect(started.recording).toMatchObject({
      status: "recording",
      title: "Standup",
      targetAppName: "zoom.us",
      micName: "Fake Mic",
      startedAt: START,
    });
    const id = started.recording.meetingId ?? "";
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(existsSync(join(root, id, "manifest.json"))).toBe(true);
    expect(store.getMeeting(id)).toMatchObject({
      status: "recording",
      targetKind: "app",
      targetBundleId: "us.zoom.xos",
      eventExternalId: "ext",
      scheduledEndAt: START + 30 * MIN,
      manifestPath: join(root, id, "manifest.json"),
    });
    await until(() => levels.length > 0);
    expect(levels).toEqual([{ mic: 0.1, app: 0.2, elapsedMs: 700 }]);
    expect(meetings.state().recording.elapsedMs).toBe(700);
    // Levels go their own way: they changed nothing a window has to redraw for.
    expect(statuses()).toEqual(["starting", "recording"]);

    expect((await meetings.pause()).recording).toMatchObject({ status: "paused", paused: true });
    expect(store.getMeeting(id)?.status).toBe("paused");
    expect((await meetings.resume()).recording.paused).toBe(false);
    expect((await meetings.setMicMuted(true)).recording.micMuted).toBe(true);
    expect((await meetings.setMicMuted(false)).recording.micMuted).toBe(false);
    clock += 5 * MIN;
    expect((await meetings.stop()).recording.status).toBe("idle");
    expect(statuses()).toContain("stopping");
    expect(store.getMeeting(id)).toMatchObject({
      status: "recorded",
      durationMs: 1000,
      endedAt: clock,
      errorMessage: undefined,
    });
    expect(jobs(id)).toEqual(["transcribe queued"]);
    // No window is told where the audio is.
    expect(JSON.stringify([await meetings.getMeeting(id), states])).not.toContain("manifest");
  });

  test("keeps the model it started with, whatever is chosen before it ends", async () => {
    let selected = "apple:system";
    const meetings = manager({ transcriptionModel: () => selected });
    const { recording } = await meetings.start(input({}, { expectedModelId: "apple:system" }));
    selected = "deepgram:nova-3";
    await meetings.stop();
    const model = (id = "") => store.listJobs(id).map(({ modelId }) => modelId);
    expect(model(recording.meetingId)).toEqual(["apple:system"]);

    // A quit ends one the same way.
    selected = "apple:system";
    const other = await meetings.start(input({}, { expectedModelId: "apple:system" }));
    selected = "deepgram:nova-3";
    await meetings.dispose();
    expect(model(other.recording.meetingId)).toEqual(["apple:system"]);
  });

  test("moves off the cloud when told to by the time it ends", async () => {
    const meetings = manager({
      transcriptionModel: () => "deepgram:nova-3",
      modelAtEnd: () => "apple:system",
    });
    const { recording } = await meetings.start(input({}, { expectedModelId: "deepgram:nova-3" }));
    await meetings.stop();
    expect(store.listJobs(recording.meetingId ?? "")[0]?.modelId).toBe("apple:system");
  });

  test("never starts with another model than the one the user was shown", async () => {
    let selected = "apple:system";
    const meetings = manager({ transcriptionModel: () => selected });
    // Chosen while macOS was asking about the microphone.
    selected = "deepgram:nova-3";
    const start = (expectedModelId?: string) =>
      code(meetings.start(input({}, { expectedModelId })));
    // Missing expectedModelId is also refused whenever transcription is configured.
    expect(await start(undefined)).toBe("model_changed");
    expect(await start("apple:system")).toBe("model_changed");
    expect(store.listMeetings()).toEqual([]);
    expect(meetings.state().recording.status).toBe("idle");
    // Shown the new one, the user can go ahead, which is remembered as what they agreed to.
    expect(await start("deepgram:nova-3")).toBeUndefined();
    const [meeting] = store.listMeetings();
    expect(meeting?.originalModelId).toBe("deepgram:nova-3");
    expect(JSON.stringify(await meetings.listMeetings())).not.toContain("deepgram");
  });

  test("is one at a time, whoever asks", async () => {
    const meetings = manager();
    const both = [meetings.start(input()), meetings.start(input())].map(code);
    expect(await Promise.all(both)).toEqual([undefined, "already_recording"]);
    expect(store.listMeetings()).toHaveLength(1);
    // A double click on Stop stops once.
    await Promise.all([meetings.stop(), meetings.stop()]);
    expect(jobs(store.listMeetings()[0]?.id)).toEqual(["transcribe queued"]);
    expect(await code(meetings.pause())).toBe("not_recording");
    expect(await code(meetings.setMicMuted(true))).toBe("not_recording");
  });

  test("that can't start leaves nothing behind", async () => {
    const meetings = manager();
    expect(await code(meetings.start(input({ startFails: "microphone_denied" })))).toBe(
      "microphone_denied",
    );
    waits.start = SOON;
    expect(await code(meetings.start(input({ startFails: "timeout" })))).toBe("timeout");
    waits.start = USUAL;
    expect(meetings.state().recording.status).toBe("idle");
    expect(store.listMeetings()).toEqual([]);
    expect((await meetings.start(input())).recording.status).toBe("recording");
  });

  test("records the microphone alone, with a name of its own, when told no source", async () => {
    const meetings = manager();
    const { recording } = await meetings.start(input({}, { title: "  ", target: undefined }));
    expect(recording).toMatchObject({ title: "Untitled Meeting", targetAppName: undefined });
    expect(store.listMeetings()[0]?.targetKind).toBe("microphone");
  });

  test("keeps recording, and says so, when Stop gets no answer", async () => {
    const meetings = manager();
    await meetings.start(input({ stopFails: "timeout" }));
    waits.stop = SOON;
    expect(await code(meetings.stop())).toBe("timeout");
    waits.stop = USUAL;
    expect(meetings.state().recording.status).toBe("recording");
    expect(store.listMeetings()[0]?.status).toBe("recording");
    expect((await meetings.stop()).recording.status).toBe("idle");
    expect(store.listMeetings()[0]?.status).toBe("recorded");
  });
});

describe("a meeting planned for an event", () => {
  const event = {
    externalId: "ext",
    itemId: "item",
    start: "2026-10-28T10:00:00-07:00",
    end: "2026-10-28T10:30:00-07:00",
  };
  const standup = { ...event, title: "Standup" };

  test("becomes its recording, with the notes written before it", async () => {
    clock = START - 60 * MIN;
    const meetings = manager();
    const planned = await meetings.planForEvent(standup);
    expect(planned).toMatchObject({ status: "planned", title: "Standup", startedAt: START });
    await meetings.updateNotes(planned.id, "Ask about the budget");
    expect((await meetings.planForEvent(standup)).id).toBe(planned.id);
    expect((await meetings.findForEvent(standup))?.id).toBe(planned.id);

    clock = START + MIN;
    const { recording } = await meetings.start(input({}, { event }));
    expect(recording.meetingId).toBe(planned.id);
    expect(store.getMeeting(planned.id)).toMatchObject({
      status: "recording",
      startedAt: clock,
      targetKind: "app",
      personalNotes: "Ask about the budget",
    });
    await meetings.stop();
    expect(store.listMeetings()).toMatchObject([
      { id: planned.id, status: "recorded", personalNotes: "Ask about the budget" },
    ]);
    expect(jobs(planned.id)).toEqual(["transcribe queued"]);
    // Recorded already: its notes are the ones to open, and another recording is another one.
    expect((await meetings.planForEvent(standup)).status).toBe("recorded");
    const again = await meetings.start(input({}, { event }));
    expect(again.recording.meetingId).not.toBe(planned.id);
  });

  test("is planned again, notes and all, when recording it can't start", async () => {
    const meetings = manager();
    const { id } = await meetings.planForEvent(standup);
    await meetings.updateNotes(id, "Agenda");
    const denied = input({ startFails: "microphone_denied" }, { event });
    expect(await code(meetings.start(denied))).toBe("microphone_denied");
    expect(store.listMeetings()).toMatchObject([
      { id, status: "planned", startedAt: START, personalNotes: "Agenda" },
    ]);
    expect(existsSync(join(root, id))).toBe(false);
    expect((await meetings.start(input({}, { event }))).recording.meetingId).toBe(id);
  });

  test("is no recording cut short, and follows its event", async () => {
    const { id } = await manager().planForEvent(standup);
    const meetings = manager();
    await meetings.recoverOrphaned();
    expect(store.getMeeting(id)?.status).toBe("planned");
    const moved = { ...standup, title: "Sync", start: "2026-10-29T10:00:00-07:00" };
    expect(await meetings.planForEvent(moved)).toMatchObject({
      id,
      title: "Sync",
      startedAt: Date.parse(moved.start),
    });
  });

  test("goes when nothing was written and another is opened", async () => {
    const meetings = manager();
    await meetings.planForEvent(standup);
    const written = await meetings.planForEvent({ ...standup, externalId: "b", itemId: "b" });
    await meetings.updateNotes(written.id, "Agenda");
    const last = await meetings.planForEvent({ ...standup, externalId: "c", itemId: "c" });
    expect(
      store
        .listMeetings()
        .map(({ id }) => id)
        .sort(),
    ).toEqual([written.id, last.id].sort());
  });
});

describe("a recording the helper has gone quiet about", () => {
  const saved = (id = "") =>
    JSON.parse(readFileSync(join(root, id, "manifest.json"), "utf8")).state;

  test("whose start got no answer is stopped, and what it recorded is kept", async () => {
    const meetings = manager();
    waits.start = SOON;
    expect(await code(meetings.start(input({ startFails: "silent" })))).toBe("timeout");
    expect(meetings.state().recording.status).toBe("idle");
    const [meeting] = store.listMeetings();
    expect(meeting).toMatchObject({ status: "recorded", durationMs: 1000 });
    expect(meeting?.errorMessage).toContain("kept");
    expect(saved(meeting?.id)).toBe("stopped");
    expect(jobs(meeting?.id)).toEqual(["transcribe queued"]);
  });

  test("whose start got no answer and recorded nothing leaves nothing behind", async () => {
    const meetings = manager();
    waits.start = SOON;
    await code(meetings.start(input({ startFails: "silent", durationMs: 0 })));
    const id = states[0]?.recording.meetingId ?? "";
    expect(meetings.state().recording.status).toBe("idle");
    expect(store.listMeetings()).toEqual([]);
    expect(existsSync(join(root, id))).toBe(false);
  });

  test("whose start and stop both got no answer never goes on unseen", async () => {
    const audio = new CalAudio(FAKE, root, waits);
    const { close } = audio;
    let shownAtClose = "";
    audio.close = (...args) => {
      shownAtClose ||= meetings.state().recording.status;
      return close.apply(audio, args);
    };
    const meetings = manager({ audio });
    const script = { startFails: "silent", stopFails: "timeout" };
    waits.start = waits.stop = SOON;
    expect(await code(meetings.start(input(script)))).toBe("timeout");
    waits.start = waits.stop = USUAL;
    // In view until the helper had gone, which had it finish the recording.
    expect(shownAtClose).toBe("stopping");
    const { recording } = meetings.state();
    expect(recording).toMatchObject({ status: "failed", title: "Standup" });
    expect(recording.error).toContain("kept");
    expect(saved(recording.meetingId)).toBe("stopped");
    expect(store.listMeetings()[0]).toMatchObject({ status: "recorded", durationMs: 1000 });
    expect(jobs(recording.meetingId)).toEqual(["transcribe queued"]);
    // The recorder works again, and is heard.
    await meetings.start(input({ events: [level()] }));
    await until(() => levels.length > 0);
    expect((await meetings.stop()).recording.status).toBe("idle");
  });

  test("stays in view with Stop when even closing the helper fails", async () => {
    const audio = createFixtureAudio();
    const { stop, close } = audio;
    const quiet = () => Promise.reject(new CalAudioError("no answer", "timeout"));
    Object.assign(audio, { start: quiet, stop: quiet, close: () => Promise.reject(new Error()) });
    const meetings = manager({ audio });
    expect(await code(meetings.start({ title: "Standup" }))).toBe("timeout");
    expect(meetings.state().recording.status).toBe("recording");
    expect(recordingMenu(meetings.state().recording)?.rows.map((row) => row.action)).toContain(
      "stop",
    );
    Object.assign(audio, { stop, close });
    expect((await meetings.stop()).recording.status).toBe("idle");
  });

  test("is finished when the helper stops after all", async () => {
    const audio = new CalAudio(FAKE, root, waits);
    const meetings = manager({ audio });
    await meetings.start(input({ stopFails: "late" }));
    waits.stop = SOON;
    expect(await code(meetings.stop())).toBe("timeout");
    expect(meetings.state().recording.status).toBe("recording");
    await audio.status();
    await until(() => meetings.state().recording.status === "idle");
    const [meeting] = store.listMeetings();
    expect(meeting).toMatchObject({ status: "recorded", durationMs: 1000 });
    expect(meeting?.errorMessage).toBeUndefined();
    expect(jobs(meeting?.id)).toEqual(["transcribe queued"]);
  });

  test("another recording's late news changes nothing", async () => {
    const meetings = manager();
    const stopped = { event: "stopped", manifestPath: "/r/other/manifest.json", durationMs: 9 };
    await meetings.start(input({ events: [stopped, level()] }));
    await until(() => levels.length > 0);
    await meetings.recoverOrphaned();
    expect(meetings.state().recording.status).toBe("recording");
  });
});

describe("a database that refuses writes", () => {
  const breakOn = (what: "UPDATE ON local_meetings" | "INSERT ON local_meeting_jobs") =>
    db.run(
      `CREATE TRIGGER broken BEFORE ${what}
        BEGIN SELECT RAISE(ABORT, 'disk I/O error in /Users/someone'); END`,
    );
  const mend = () => db.run("DROP TRIGGER broken");

  test("never hides a recording under way, or its Stop", async () => {
    breakOn("UPDATE ON local_meetings");
    const meetings = manager();
    const { recording } = await meetings.start(
      input({ events: [{ event: "routeChanged", deviceName: "AirPods" }, level()] }),
    );
    expect(recording.status).toBe("recording");
    expect(recording.warnings).toEqual([{ kind: "details_failed" }]);
    await until(() => levels.length > 0);
    expect(kinds(meetings.state())).toEqual(["details_failed", "routeChanged:mic"]);
    expect((await meetings.pause()).recording.status).toBe("paused");
    expect(JSON.stringify(states)).not.toContain("/Users");
    // Once it works again, it gets what it missed.
    mend();
    expect(kinds(await meetings.resume())).not.toContain("details_failed");
    expect(store.listMeetings()[0]).toMatchObject({ status: "recording", micName: "AirPods" });
    expect((await meetings.stop()).recording.status).toBe("idle");
  });

  for (const what of ["UPDATE ON local_meetings", "INSERT ON local_meeting_jobs"] as const)
    test(`at Stop leaves the recording for the next launch (${what})`, async () => {
      const meetings = manager();
      await meetings.start(input());
      breakOn(what);
      const { recording } = await meetings.stop();
      expect(recording.status).toBe("failed");
      expect(recording.error).toContain("when it next opens");
      const [meeting] = store.listMeetings();
      // Not "recorded" without a job, which nothing would ever pick up.
      expect(meeting?.status).toBe("recording");
      expect(jobs(meeting?.id)).toEqual([]);
      mend();
      await meetings.dispose();
      await manager().recoverOrphaned();
      expect(store.listMeetings()[0]).toMatchObject({ status: "recorded", durationMs: 1000 });
      expect(jobs(meeting?.id)).toEqual(["transcribe queued"]);
    });

  test("doesn't break the recovery of one the helper dropped", async () => {
    const meetings = manager();
    breakOn("INSERT ON local_meeting_jobs");
    await meetings.start(input({ die: true }));
    await until(() => meetings.state().recording.status === "failed");
    expect(meetings.state().recording.error).toContain("when it next opens");
    expect(store.listMeetings()[0]?.status).toBe("recording");
  });
});

describe("warnings", () => {
  test("come and go with what the helper reports", async () => {
    const meetings = manager();
    await meetings.start(
      input({
        events: [
          { event: "silent", track: "app", reason: "no_signal" },
          { event: "stalled", track: "mic", reason: "no_buffers" },
          { event: "recovered", track: "mic", kind: "stalled" },
          { event: "overflow", track: "app", droppedFrames: 512 },
          { event: "overflow", track: "app", droppedFrames: 80 },
          { event: "recovered", track: "app", kind: "silent" },
          { event: "error", code: "write_failed", manifestPath: "/m", message: "disk full" },
          { event: "segment", track: "mic", index: 1, path: "/p", startMs: 0, endMs: 1 },
          { event: "routeChanged", deviceName: "AirPods" },
          level(),
        ],
      }),
    );
    await until(() => levels.length > 0);
    expect(states.slice(2).map(kinds)).toEqual([
      ["silent:app"],
      ["silent:app", "stalled:mic"],
      ["silent:app"],
      ["silent:app", "overflow:app"],
      [],
      ["write_failed"],
      [],
      ["routeChanged:mic"],
    ]);
    expect(meetings.state().recording).toMatchObject({ status: "recording", micName: "AirPods" });
  });

  test("a muted microphone isn't called silent", async () => {
    const meetings = manager();
    await meetings.start(
      input({ events: [{ event: "silent", track: "mic", reason: "no_signal" }, level()] }),
    );
    await until(() => levels.length > 0);
    expect(kinds(meetings.state())).toEqual(["silent:mic"]);
    expect(kinds(await meetings.setMicMuted(true))).toEqual([]);
    expect(kinds(await meetings.setMicMuted(false))).toEqual(["silent:mic"]);
  });

  test("lost storage ends the recording, keeps what was saved, and waits to be put away", async () => {
    const meetings = manager();
    await meetings.start(
      input({
        stopFails: "storage_failed",
        events: [
          { event: "error", code: "storage_failed", manifestPath: "/m", message: "disk full" },
        ],
      }),
    );
    await until(() => meetings.state().recording.status === "failed");
    const { recording } = meetings.state();
    expect(kinds(meetings.state())).toEqual(["storage_failed"]);
    expect(recording.error).toContain("kept");
    expect(store.getMeeting(recording.meetingId ?? "")).toMatchObject({
      status: "recorded",
      durationMs: 1000,
      errorMessage: recording.error,
    });
    expect(jobs(recording.meetingId)).toEqual(["transcribe queued"]);
    expect((await meetings.stop()).recording.status).toBe("idle");
    expect(store.listMeetings()).toHaveLength(1);
  });

  test("storage that fails at Stop is no different", async () => {
    const meetings = manager();
    await meetings.start(input({ stopFails: "storage_failed" }));
    expect((await meetings.stop()).recording).toMatchObject({
      status: "failed",
      warnings: [{ kind: "storage_failed" }],
    });
    expect(store.listMeetings()[0]?.status).toBe("recorded");
    // The next one can start right away.
    expect((await meetings.start(input())).recording.status).toBe("recording");
  });

  test("a helper that dies has its recording finished by the next one", async () => {
    const meetings = manager();
    await meetings.start(input({ die: true }));
    await until(() => meetings.state().recording.status === "failed");
    expect(store.listMeetings()[0]).toMatchObject({
      status: "recorded",
      durationMs: 1000,
      endedAt: START + 5000,
    });
  });

  test("a command the helper carried out late still shows", async () => {
    const meetings = manager();
    await meetings.start(input({ events: [level({ paused: true, micMuted: true })] }));
    await until(() => meetings.state().recording.paused);
    expect(meetings.state().recording).toMatchObject({ status: "paused", micMuted: true });
    expect(store.listMeetings()[0]?.status).toBe("paused");
  });
});

describe("the event's end", () => {
  const event = { start: "2026-10-28T10:00:00-07:00", end: "2026-10-28T10:30:00-07:00" };
  // A recorder whose levels arrive when the test says.
  const ticking = () => {
    const audio = createFixtureAudio();
    let tick = (_ms: number) => {};
    audio.onEvent = (listener) => {
      tick = (elapsedMs) =>
        listener({ event: "levels", mic: 0, app: 0, elapsedMs, paused: false, micMuted: false });
      return () => undefined;
    };
    return { meetings: manager({ audio }), tick: (ms: number) => tick(ms) };
  };

  test("is asked about once, and never ends the recording", async () => {
    const { meetings, tick } = ticking();
    await meetings.start({ title: "Standup", event });
    clock = START + 29 * MIN;
    tick(1);
    expect(meetings.state().recording.scheduledEndPrompt).toBe(false);
    clock = START + 30 * MIN;
    tick(2);
    expect(meetings.state().recording.scheduledEndPrompt).toBe(true);
    // Left unanswered for hours, it is still recording.
    clock = START + 300 * MIN;
    tick(3);
    expect(meetings.state().recording).toMatchObject({
      status: "recording",
      scheduledEndPrompt: true,
    });
    expect((await meetings.continuePastEnd()).recording.scheduledEndPrompt).toBe(false);
    tick(4);
    expect(meetings.state().recording).toMatchObject({
      status: "recording",
      scheduledEndPrompt: false,
    });
    expect((await meetings.stop()).recording.status).toBe("idle");
  });

  test("isn't asked about when the recording began after it", async () => {
    const { meetings, tick } = ticking();
    clock = START + 40 * MIN;
    await meetings.start({ title: "Standup", event });
    tick(1);
    expect(meetings.state().recording.scheduledEndPrompt).toBe(false);
  });
});

describe("after an unclean exit", () => {
  // A row and, unless there is no manifest, the audio of a recording whose Cal is gone.
  const orphan = (status: "recording" | "paused", manifest?: object) => {
    const id = crypto.randomUUID();
    const dir = join(root, id);
    mkdirSync(dir, { recursive: true });
    if (manifest) writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    store.createMeeting({
      id,
      title: "Cut short",
      startedAt: START,
      status,
      targetKind: "microphone",
      manifestPath: join(dir, "manifest.json"),
    });
    return id;
  };
  const saved = {
    durationMs: 8000,
    pauses: [{ atMs: 1, durationMs: 2000 }],
    segments: [{ track: "mic" }],
  };

  test("recordings are finished and queued, and lost ones keep their place", async () => {
    const recording = orphan("recording", saved);
    const paused = orphan("paused", saved);
    const empty = orphan("recording", { durationMs: 0, pauses: [], segments: [] });
    const missing = orphan("recording");
    const done = store.createMeeting({
      title: "Done",
      startedAt: START,
      status: "recorded",
      targetKind: "microphone",
    });
    await manager({ transcriptionModel: () => "deepgram:nova-3" }).recoverOrphaned();
    for (const id of [recording, paused]) {
      // What was chosen when it started isn't known, so nothing is claimed.
      expect(store.listJobs(id)[0]?.modelId).toBeUndefined();
      expect(store.getMeeting(id)).toMatchObject({
        status: "recorded",
        durationMs: 8000,
        endedAt: START + 10_000,
      });
      expect(jobs(id)).toEqual(["transcribe queued"]);
    }
    for (const id of [empty, missing]) {
      expect(store.getMeeting(id)).toMatchObject({
        status: "failed",
        manifestPath: join(root, id, "manifest.json"),
      });
      expect(jobs(id)).toEqual([]);
    }
    // Neither claims that something was kept.
    expect(store.getMeeting(empty)?.errorMessage).toBe("Nothing was recorded.");
    expect(store.getMeeting(missing)?.errorMessage).toBe(
      "The recording was cut short and couldn't be recovered.",
    );
    expect(store.getMeeting(done.id)).toEqual(done);
  });

  test("a helper that can't be reached leaves them for the next launch", async () => {
    const id = orphan("recording", saved);
    await manager({}, "/nowhere/calaudio").recoverOrphaned();
    expect(store.getMeeting(id)).toMatchObject({ status: "failed" });
    await manager().recoverOrphaned();
    expect(store.getMeeting(id)).toMatchObject({ status: "recorded", durationMs: 8000 });
  });

  test("audio outside the recordings directory is never handed to the helper", async () => {
    const recovered: string[] = [];
    const audio = Object.assign(createFixtureAudio(), {
      recover: async (dir: string) => {
        recovered.push(dir);
        throw new Error("Nothing there");
      },
    });
    const inside = orphan("recording", saved);
    const outside = [
      join(base, "manifest.json"),
      join(root, "manifest.json"),
      `${root}-other/a/manifest.json`,
      `${root}/a/../../b/manifest.json`,
      "manifest.json",
    ].map(
      (manifestPath) =>
        store.createMeeting({
          title: "Elsewhere",
          startedAt: START,
          status: "recording",
          targetKind: "microphone",
          manifestPath,
        }).id,
    );
    await manager({ audio }).recoverOrphaned();
    expect(recovered).toEqual([join(root, inside)]);
    for (const id of outside)
      expect(store.getMeeting(id)).toMatchObject({
        status: "failed",
        errorMessage: "The recording was cut short and couldn't be recovered.",
      });
  });

  test("nothing to recover never starts the helper", async () => {
    const audio = createFixtureAudio();
    audio.recover = () => Promise.reject(new Error("Not needed"));
    await manager({ audio }).recoverOrphaned();
    expect(states).toEqual([]);
  });

  test("a recording under way isn't mistaken for one", async () => {
    const meetings = manager();
    await meetings.start(input());
    await meetings.recoverOrphaned();
    expect(meetings.state().recording.status).toBe("recording");
    expect(store.listMeetings()[0]?.status).toBe("recording");
  });
});

test("quitting saves the recording and closes the helper for good", async () => {
  const meetings = manager();
  await meetings.start(input());
  await Promise.all([meetings.dispose(), meetings.dispose()]);
  expect(store.listMeetings()[0]).toMatchObject({ status: "recorded", durationMs: 1000 });
  expect(await code(meetings.start(input()))).toBe("closed");
  expect(await code(meetings.permissions())).toBe("closed");
});

describe("quitting while a command is under way", () => {
  // A recorder whose `method` answers only when the test says, and counts its stops.
  const holding = (method: "start" | "pause" | "resume" | "setMicMuted" | "stop") => {
    const audio = createFixtureAudio();
    const done: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const answer = {
      start: audio.start,
      pause: audio.pause,
      resume: audio.resume,
      setMicMuted: audio.setMicMuted,
      stop: audio.stop,
    };
    const { close } = audio;
    const hold =
      <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
      async (...args: A) => {
        await held;
        return call(...args);
      };
    Object.assign(audio, {
      [method]: hold(answer[method] as (...args: unknown[]) => Promise<unknown>),
    });
    const { stop } = audio;
    audio.stop = async () => {
      done.push("stop");
      await stop();
      return { manifestPath: "", durationMs: 4000 };
    };
    audio.close = async () => {
      done.push("close");
      await close();
    };
    return { meetings: manager({ audio }), done, release: () => release() };
  };

  for (const [name, begin] of [
    ["pause", (meetings: RecordingManager) => meetings.pause()],
    ["setMicMuted", (meetings: RecordingManager) => meetings.setMicMuted(true)],
  ] as const)
    test(`${name} changes nothing once the quit has saved the recording`, async () => {
      const { meetings, done, release } = holding(name);
      await meetings.start({ title: "Standup" });
      const waiting = code(begin(meetings));
      await Bun.sleep(1);
      const quit = meetings.dispose();
      const shown = states.length;
      release();
      expect(await waiting).toBe("closed");
      await quit;
      expect(done).toEqual(["stop", "close"]);
      expect(states).toHaveLength(shown);
      expect(store.listMeetings()[0]).toMatchObject({ status: "recorded", durationMs: 4000 });
    });

  test("a start answered late isn't shown as recording", async () => {
    const { meetings, done, release } = holding("start");
    const waiting = code(meetings.start({ title: "Standup" }));
    await until(() => statuses().includes("starting"));
    const quit = meetings.dispose();
    release();
    expect(await waiting).toBe("closed");
    await quit;
    expect(statuses()).toEqual(["starting"]);
    expect(done).toEqual(["stop", "close"]);
    expect(store.listMeetings()[0]?.status).toBe("recorded");
  });

  test("a stop is waited for, not sent again, and saves the recording once", async () => {
    const { meetings, done, release } = holding("stop");
    await meetings.start({ title: "Standup" });
    const waiting = code(meetings.stop());
    await until(() => meetings.state().recording.status === "stopping");
    const quit = meetings.dispose();
    await Bun.sleep(20);
    expect(done).toEqual(["stop"]);
    release();
    expect(await waiting).toBe("closed");
    await quit;
    expect(done).toEqual(["stop", "close"]);
    const [meeting] = store.listMeetings();
    expect(meeting).toMatchObject({ status: "recorded", durationMs: 4000 });
    expect(meeting?.errorMessage).toBeUndefined();
    expect(jobs(meeting?.id)).toEqual(["transcribe queued"]);
  });
});

test("a quit has something to wait for only once the helper has been used", async () => {
  const meetings = manager();
  expect(meetings.needsClosing()).toBe(false);
  await meetings.start(input());
  expect(meetings.needsClosing()).toBe(true);
  // The helper outlives the recording.
  await meetings.stop();
  expect(meetings.needsClosing()).toBe(true);
  await meetings.dispose();
  expect(meetings.needsClosing()).toBe(false);
});

test("a recorder closed for an update that then fails records again", async () => {
  const meetings = manager();
  await meetings.start(input());
  await meetings.dispose();
  expect(await code(meetings.start(input()))).toBe("closed");
  await Promise.all([meetings.reopen(), meetings.reopen()]);
  expect(meetings.state().recording.status).toBe("idle");
  levels = [];
  await meetings.start(input({ events: [level()] }));
  // Heard once, so listened to once.
  await until(() => levels.length > 0);
  expect(levels).toHaveLength(1);
  expect((await meetings.stop()).recording.status).toBe("idle");
  expect(store.listMeetings().map((each) => each.status)).toEqual(["recorded", "recorded"]);
});

test("a recording that can't be saved in time as Cal quits is recovered next launch", async () => {
  const meetings = manager({
    audio: Object.assign(createFixtureAudio(), {
      stop: () => Promise.reject(new Error("too slow")),
    }),
  });
  await meetings.start({ title: "Standup" });
  await meetings.dispose();
  expect(store.listMeetings()[0]?.status).toBe("recording");
});

test("preferences are remembered privately, and damage starts them over", async () => {
  const file = join(base, "meetings-prefs.json");
  const meetings = manager();
  expect(meetings.state().prefs).toEqual({
    consentSeen: false,
    lastTargetKind: null,
    lastBundleId: null,
    lastMicUid: null,
    showFloatingPill: true,
  });
  await meetings.start(input());
  await meetings.setPrefs({ showFloatingPill: false });
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(manager().state().prefs).toEqual({
    consentSeen: true,
    lastTargetKind: "app",
    lastBundleId: "us.zoom.xos",
    lastMicUid: "{}",
    showFloatingPill: false,
  });
  writeFileSync(file, '{"consentSeen":"yes","lastTargetKind":"radio","showFloatingPill":false}');
  expect(manager().state().prefs).toMatchObject({
    consentSeen: false,
    lastTargetKind: null,
    showFloatingPill: false,
  });
});

test("the microphone is asked for once, then System Settings opens instead", async () => {
  const meetings = manager();
  process.env.FAKE_CALAUDIO_MIC = "denied";
  expect((await meetings.requestMicAccess()).microphone).toBe("denied");
  expect(micSettings).toBe(1);
  process.env.FAKE_CALAUDIO_MIC = "notDetermined";
  expect(await manager().requestMicAccess()).toHaveProperty("asked", true);
  expect(micSettings).toBe(1);
});

test("deleting a meeting deletes its audio, but never the one being recorded", async () => {
  const meetings = manager();
  const { recording } = await meetings.start(input());
  const id = recording.meetingId ?? "";
  expect(await code(meetings.deleteMeeting(id))).toBe("already_recording");
  await meetings.stop();
  expect(existsSync(join(root, id))).toBe(true);
  await meetings.deleteMeeting(id);
  expect(existsSync(join(root, id))).toBe(false);
  expect(existsSync(root)).toBe(true);
  expect(await meetings.listMeetings()).toEqual([]);
  await meetings.deleteMeeting(id);
});

describe("deleting never reaches outside a recording's own directory", () => {
  const row = (id: string) =>
    store.createMeeting({
      id,
      title: "Damaged",
      startedAt: START,
      status: "recorded",
      targetKind: "microphone",
    });
  // A directory outside, with something in it to lose.
  const outside = (path: string) => {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "keep"), "");
    return join(path, "keep");
  };

  test("when the row's id isn't one Cal made", async () => {
    const meetings = manager();
    const kept = [outside(join(base, "elsewhere")), outside(join(root, "nested"))];
    for (const id of ["../elsewhere", "..", ".", "nested", `${crypto.randomUUID()}/..`]) {
      row(id);
      expect(await code(meetings.deleteMeeting(id))).toBe("invalid_path");
      expect(store.getMeeting(id)).toBeDefined();
    }
    expect(kept.every((path) => existsSync(path))).toBe(true);
  });

  test("when the recordings directory is a link", async () => {
    const { id } = row(crypto.randomUUID());
    const kept = outside(join(base, "elsewhere", id));
    symlinkSync(join(base, "elsewhere"), root);
    expect(await code(manager().deleteMeeting(id))).toBe("invalid_path");
    expect(existsSync(kept)).toBe(true);
  });

  test("when the recording is a link", async () => {
    const meetings = manager();
    const { id } = row(crypto.randomUUID());
    const kept = outside(join(base, "elsewhere"));
    symlinkSync(join(base, "elsewhere"), join(root, id));
    expect(await code(meetings.deleteMeeting(id))).toBe("invalid_path");
    expect(existsSync(kept)).toBe(true);
  });
});

describe("calls from a window", () => {
  let call: (call: unknown) => Promise<MeetingsReply>;
  beforeEach(() => {
    const meetings = manager({ audio: createFixtureAudio() });
    registerMeetingsIpc(
      (_channel, fn) => {
        call = (each) => fn({} as IpcMainInvokeEvent, each);
      },
      meetings,
      createFixtureTranscription(() => undefined),
      // Its own calls are in meetingNotes.test.ts.
      createSummarizer({
        store,
        ai: { state: unused, run: unused, cancel: unused },
        settingsFile: join(base, "meeting-notes.json"),
        now: Date.now,
        onChange: () => undefined,
        onStored: () => undefined,
      }),
      { publishSummary: unused, unpublishSummary: unused, removeAllSyncedSummaries: unused },
    );
  });
  const unused = () => {
    throw new Error("Not used");
  };
  const refused = async (method: unknown, ...args: unknown[]) => {
    const reply = await call({ method, args });
    return reply.ok ? "allowed" : reply.error.code;
  };

  test("with the wrong shape are refused before they reach the recorder", async () => {
    for (const each of [
      undefined,
      null,
      "state",
      {},
      { method: "state" },
      { method: "state", args: {} },
    ])
      expect(await call(each)).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    for (const method of ["dispose", "recoverOrphaned", "constructor", "__proto__", 4, undefined])
      expect(await refused(method)).toBe("invalid_input");
    const event = { start: "2026-10-28T10:00:00Z", end: "2026-10-28T11:00:00Z" };
    for (const bad of [
      undefined,
      [],
      {},
      { title: 4 },
      { title: "x".repeat(2000) },
      { title: "a", target: "all" },
      { title: "a", target: { kind: "screen" } },
      { title: "a", target: { kind: "app", pid: -1, name: "a" } },
      { title: "a", target: { kind: "app", pid: 1.5, name: "a" } },
      { title: "a", target: { kind: "app", pid: 5 } },
      { title: "a", target: { kind: "app", pid: 5, bundleId: "", name: "a" } },
      { title: "a", micUid: "" },
      { title: "a", expectedModelId: 4 },
      { title: "a", event: { ...event, end: "later" } },
      { title: "a", event: { ...event, itemId: 7 } },
    ])
      expect(await refused("start", bad)).toBe("invalid_input");
    expect(await refused("setMicMuted", "yes")).toBe("invalid_input");
    expect(await refused("getMeeting", "")).toBe("invalid_input");
    expect(await refused("deleteMeeting")).toBe("invalid_input");
    expect(await refused("findForEvent", { title: "a" })).toBe("invalid_input");
    expect(await refused("updateNotes", "id", 4)).toBe("invalid_input");
    expect(await refused("searchTranscripts", { not: "text" })).toBe("invalid_input");
    for (const bad of [null, { outputDir: "/" }, { showFloatingPill: 1 }, { lastTargetKind: "x" }])
      expect(await refused("setPrefs", bad)).toBe("invalid_input");
    for (const method of [
      "selectTranscriptionModel",
      "downloadModel",
      "pauseDownload",
      "cancelDownload",
      "deleteModel",
      "removeCustomModel",
      "retryTranscription",
      "retryCleanup",
    ])
      for (const bad of [undefined, null, "", 4, {}, "x".repeat(3000)])
        expect(await refused(method, bad)).toBe("invalid_input");
    expect(await refused("retryTranscription", "id", 4)).toBe("invalid_input");
    for (const bad of [null, true, { confirmCloudUpload: "yes" }])
      expect(await refused("retryTranscription", "id", "model", bad)).toBe("invalid_input");
    for (const bad of [undefined, "", "short", "with space inside", "line\nbreak-key", 4])
      expect(await refused("setTranscriptionKey", "deepgram", bad)).toBe("invalid_input");
    expect(await refused("setTranscriptionKey", undefined, "a-good-key")).toBe("invalid_input");
    for (const bad of [null, {}, { displayName: "a", weightsPath: "model.bin" }])
      expect(await refused("registerCustomModel", bad)).toBe("invalid_input");
    for (const bad of [
      undefined,
      { selectedModelId: "deepgram:nova-3" },
      { autoDeleteAudio: "no" },
      { locale: "not a language" },
    ])
      expect(await refused("setTranscriptionPrefs", bad)).toBe("invalid_input");
    expect(store.listMeetings()).toEqual([]);
  });

  test("with the right one are answered, errors as data", async () => {
    const started = await call({
      method: "start",
      args: [{ title: "Standup", target: ZOOM, outputDir: "/etc" }],
    });
    expect(started).toMatchObject({ ok: true, value: { recording: { status: "recording" } } });
    const [meeting] = store.listMeetings();
    expect(meeting?.manifestPath?.startsWith(root)).toBe(true);
    expect(await call({ method: "updateNotes", args: [meeting?.id, "Hi"] })).toMatchObject({
      ok: true,
      value: { personalNotes: "Hi" },
    });
    expect(await call({ method: "updateNotes", args: ["nobody", "Hi"] })).toMatchObject({
      ok: false,
      error: { code: "not_found" },
    });
    expect(await call({ method: "setPrefs", args: [{ lastMicUid: null }] })).toMatchObject({
      ok: true,
    });
    expect(await call({ method: "stop", args: [] })).toMatchObject({
      ok: true,
      value: { recording: { status: "idle" } },
    });
    // Nothing internal gets out with an unexpected failure.
    store.listMeetings = () => {
      throw new Error("/Users/someone/meetings.sqlite is locked");
    };
    expect(JSON.stringify(await call({ method: "listMeetings", args: [] }))).not.toContain(
      "/Users",
    );
  });
});

test("the menu bar shows the recording's time and controls", () => {
  const recording: RecordingState = {
    status: "recording",
    title: "Standup",
    elapsedMs: 754_000,
    paused: false,
    micMuted: false,
    warnings: [],
    scheduledEndPrompt: false,
  };
  const menu = (over: Partial<RecordingState>) => recordingMenu({ ...recording, ...over });
  const actions = (over: Partial<RecordingState>) => menu(over)?.rows.map((row) => row.action);
  expect(menu({ status: "idle" })).toBeUndefined();
  expect(menu({})).toEqual({
    title: "● 12:34",
    rows: [
      { label: "Standup" },
      { label: "Pause Recording", action: "pause" },
      { label: "Mute My Recording", action: "mute" },
      { label: "Stop Recording", action: "stop" },
      { label: "Show Recording Window", action: "show" },
    ],
  });
  expect(menu({ status: "paused", elapsedMs: 3_849_000 })?.title).toBe("❙❙ 1:04:09");
  expect(actions({ status: "paused", micMuted: true })).toEqual([
    undefined,
    "resume",
    "unmute",
    "stop",
    "show",
  ]);
  expect(actions({ status: "stopping" })).toEqual([undefined, undefined, "show"]);
  expect(menu({ status: "failed" })?.title).toBe("Recording stopped");
});
