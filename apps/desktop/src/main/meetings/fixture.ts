import { join } from "node:path";
import { type MeetingNoteStructured, renderMeetingNotesMarkdown } from "@cal/ai";
import { FIXTURE_NOW } from "@cal/fixtures";
import { meetingProposals } from "@cal/intents";
import type { CalAudioEvent, RecordingManifest, RecordingStatus } from "../calaudio";
import type { AudioRecorder } from "./recording";
import type { MeetingStore } from "./store";

/*
 * Meetings for fixture launches: a recorder that touches no audio hardware and writes no
 * files, and one meeting already recorded, with its notes made.
 */

export function createFixtureAudio(): AudioRecorder {
  const listeners = new Set<(event: CalAudioEvent) => void>();
  let run: { dir: string; paused: boolean; micMuted: boolean; ms: number; at: number } | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const elapsed = () => (run ? run.ms + (run.paused ? 0 : Date.now() - run.at) : 0);
  const status = (): RecordingStatus => ({
    state: !run ? "idle" : run.paused ? "paused" : "recording",
    elapsedMs: elapsed(),
    micMuted: run?.micMuted ?? false,
  });
  const levels = () => {
    if (!run) return;
    const { paused, micMuted } = run;
    // Two voices taking turns, more or less.
    const wave = (phase: number) => 0.12 * Math.abs(Math.sin(elapsed() / 400 + phase));
    const event: CalAudioEvent = {
      event: "levels",
      mic: paused || micMuted ? 0 : wave(0),
      app: paused ? 0 : wave(1.6),
      elapsedMs: elapsed(),
      paused,
      micMuted,
    };
    for (const listener of listeners) listener(event);
  };
  const setPaused = async (paused: boolean) => {
    if (run) run = { ...run, ms: elapsed(), at: Date.now(), paused };
    return status();
  };
  const permissions = async () => ({
    microphone: "authorized" as const,
    systemAudioSupported: true,
    speechAnalyzerSupported: true,
    osVersion: "26.0.0",
  });
  return {
    permissions,
    requestMicAccess: permissions,
    listApps: async () => [
      { pid: 501, bundleId: "us.zoom.xos", name: "zoom.us", isBrowser: false, audioActive: true },
      {
        pid: 502,
        bundleId: "com.google.Chrome",
        name: "Google Chrome",
        isBrowser: true,
        audioActive: false,
      },
    ],
    listInputs: async () => [
      { uid: "built-in", name: "MacBook Pro Microphone", isDefault: true, sampleRate: 48_000 },
      { uid: "airpods", name: "AirPods Pro", isDefault: false, sampleRate: 24_000 },
    ],
    start: async ({ outputDir, micUid }) => {
      run = { dir: outputDir, paused: false, micMuted: false, ms: 0, at: Date.now() };
      clearInterval(timer);
      timer = setInterval(levels, 100);
      return {
        ...status(),
        micDevice: micUid === "airpods" ? "AirPods Pro" : "MacBook Pro Microphone",
      };
    },
    pause: () => setPaused(true),
    resume: () => setPaused(false),
    setMicMuted: async (micMuted) => {
      if (run) run = { ...run, micMuted };
      return status();
    },
    stop: async () => {
      const result = {
        manifestPath: join(run?.dir ?? "", "manifest.json"),
        durationMs: Math.round(elapsed()),
      };
      run = undefined;
      clearInterval(timer);
      return result;
    },
    status: async () => status(),
    recover: (): Promise<RecordingManifest> => Promise.reject(new Error("Nothing to recover")),
    onEvent: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    running: () => run !== undefined,
    close: async () => {
      run = undefined;
      clearInterval(timer);
      listeners.clear();
    },
    reopen: async () => undefined,
  };
}

const at = (hour: number, minute: number) => {
  const date = new Date(FIXTURE_NOW);
  date.setHours(hour, minute);
  return date.getTime();
};

const LINES: readonly ["you" | "remote", number, number, string][] = [
  ["you", 2_000, 6_500, "Morning. The date picker is merged, so I'm on the export screen today."],
  ["remote", 7_200, 12_800, "Nice. I still need a review on the billing pull request."],
  ["you", 13_400, 16_900, "I'll review that pull request before lunch."],
  ["remote", 17_600, 24_000, "Thanks. Let's also find time on Friday to plan the beta."],
  ["you", 24_700, 28_300, "Sure, Friday at two works. I'll send the invite."],
];

// What a model could have made of LINES; `line` gives the id of one of them.
const fixtureNotes = (line: (index: number) => number): MeetingNoteStructured => ({
  overview:
    "A short check-in. The date picker is merged, the export screen is next, and the billing pull request needs a review.",
  sections: [
    { heading: "Key points", bullets: ["The date picker is merged."] },
    { heading: "Details", bullets: ["Work on the export screen starts today."] },
  ],
  decisions: [
    { summary: "Plan the beta on Friday at 2 PM", evidenceSegmentIds: [line(3), line(4)] },
  ],
  openQuestions: [{ question: "Who is on the beta list?", evidenceSegmentIds: [] }],
  actions: [
    {
      title: "Review the billing pull request",
      owner: "self",
      dueDate: "2026-10-28",
      estimateMin: 30,
      evidenceSegmentIds: [line(1), line(2)],
    },
    { title: "Send the beta invite", owner: "self", evidenceSegmentIds: [line(4)] },
    { title: "Share the billing changes", owner: "other", evidenceSegmentIds: [line(1)] },
  ],
  followUps: [
    {
      title: "Beta planning",
      suggestedDate: "2026-10-30",
      suggestedStartTime: "14:00",
      durationMin: 30,
      evidenceSegmentIds: [line(3), line(4)],
    },
  ],
});

// This morning's Standup, recorded, transcribed and summarized.
export function seedFixtureMeeting(store: MeetingStore) {
  const { id } = store.createMeeting({
    title: "Standup",
    eventExternalId: "standup@fixture",
    eventOccurrenceDate: new Date(at(9, 30)).toISOString(),
    startedAt: at(9, 31),
    endedAt: at(9, 44),
    scheduledEndAt: at(9, 45),
    durationMs: 13 * 60_000,
    status: "recorded",
    targetKind: "app",
    targetAppName: "zoom.us",
    targetBundleId: "us.zoom.xos",
    micName: "MacBook Pro Microphone",
    // Its audio went once the transcript was in.
    audioDeletedAt: at(9, 46),
    personalNotes: "Ask about the beta list.",
  });
  store.replaceSegments(
    id,
    LINES.map(([speaker, startMs, endMs, text]) => ({ speaker, startMs, endMs, text })),
  );
  const segments = store.listSegments(id);
  const notes = fixtureNotes((index) => segments[index]?.id ?? 0);
  const transcriptRevision = store.getMeeting(id)?.transcriptRevision ?? 0;
  store.saveNotes({
    meetingId: id,
    templateId: "general",
    markdown: renderMeetingNotesMarkdown(notes, segments, {
      title: "Standup",
      when: "October 28, 2026",
      templateName: "General",
    }),
    structured: notes,
    modelLabel: "Fixture model",
    transcriptRevision,
  });
  store.addProposals(id, meetingProposals({ id, transcriptRevision }, notes));
}
