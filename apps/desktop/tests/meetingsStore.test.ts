import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIXTURE_NOW, FixtureCalendar } from "@cal/fixtures";
import type { SqlDatabase } from "@cal/sync";
import { openDatabase } from "../src/main/db";
import { seedFixtureMeeting } from "../src/main/meetings/fixture";
import {
  createMeetingStore,
  ftsQuery,
  type MeetingStore,
  type NewMeeting,
  openMeetingStore,
} from "../src/main/meetings/store";
import type { MeetingEventHint } from "../src/shared/meetings";

const START = Date.parse("2026-10-28T10:00:00-07:00");
const MIN = 60_000;

let db: SqlDatabase;
let store: MeetingStore;
let clock = START;
beforeEach(() => {
  clock = START;
  db = openDatabase(":memory:");
  store = createMeetingStore(db, () => clock);
});

const add = (over: Partial<NewMeeting> = {}) =>
  store.createMeeting({
    title: "Standup",
    startedAt: START,
    status: "recorded",
    targetKind: "all_mac_audio",
    ...over,
  });
const say = (id: string, ...lines: string[]) =>
  store.replaceSegments(
    id,
    lines.map((text, index) => ({
      speaker: index % 2 === 0 ? ("you" as const) : ("remote" as const),
      startMs: index * 1000,
      endMs: index * 1000 + 900,
      text,
    })),
  );
const heard = (query: string, id?: string) =>
  store.searchTranscripts(query, id).map((match) => match.segment.text);
const count = (table: string) => db.all(`SELECT count(*) AS n FROM ${table}`)[0]?.n;

describe("the database", () => {
  const dir = mkdtempSync(join(tmpdir(), "meetings-store-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("is a private file that opens again with what it held", () => {
    const path = join(dir, "meetings.sqlite");
    const first = openMeetingStore(path, () => clock);
    const { id } = first.createMeeting({
      title: "Kept",
      startedAt: START,
      status: "recorded",
      targetKind: "microphone",
    });
    first.enqueueJob(id, "transcribe");
    expect(first.nextDueJob()?.status).toBe("running");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const again = openMeetingStore(path, () => clock);
    expect(again.getMeeting(id)?.title).toBe("Kept");
    // A job Cal quit in the middle of is due again.
    expect(again.nextDueJob()).toMatchObject({ meetingId: id, attempts: 2 });
  });

  test("has only its own tables", () => {
    const tables = db
      .all("SELECT name FROM sqlite_master WHERE type = 'table'")
      .map((row) => String(row.name));
    expect(tables.every((name) => /^(local_meeting|sqlite_)/.test(name))).toBe(true);
    expect(db.all("PRAGMA user_version")).toEqual([{ user_version: 5 }]);
  });
});

test("a version 4 database keeps the copies of its notes, without saying whose they are", () => {
  const { id } = add();
  const notes = store.saveNotes({
    meetingId: id,
    templateId: "general",
    markdown: "",
    transcriptRevision: 1,
  });
  db.run("DROP TABLE local_meeting_publications");
  db.run("UPDATE local_meeting_notes SET synced_note_uuid = 'copy'");
  db.run("PRAGMA user_version = 4");
  for (const upgraded of [createMeetingStore(db), createMeetingStore(db)]) {
    expect(upgraded.listPublications("a")).toEqual([
      { uuid: "copy", noteId: notes.id, accountId: undefined, status: "published" },
    ]);
    expect(db.all("SELECT synced_note_uuid FROM local_meeting_notes")).toEqual([
      { synced_note_uuid: null },
    ]);
  }
});

test("a meeting is saved, changed, cleared and listed newest first", () => {
  const old = add({ title: "Old", startedAt: START - MIN, manifestPath: "/r/a/manifest.json" });
  const meeting = add({ micName: "AirPods", errorMessage: "Oops" });
  expect(store.listMeetings().map((each) => each.title)).toEqual(["Standup", "Old"]);
  expect(old).toMatchObject({
    personalNotes: "",
    durationMs: 0,
    manifestPath: "/r/a/manifest.json",
  });
  clock += MIN;
  expect(
    store.updateMeeting(meeting.id, { durationMs: 5, errorMessage: null, title: undefined }),
  ).toEqual({ ...meeting, durationMs: 5, errorMessage: undefined, updatedAt: clock });
  expect(store.updateMeeting("nope", { title: "x" })).toBeUndefined();
});

describe("transcripts", () => {
  test("are searched by word, prefix and accent, in one meeting or all", () => {
    const a = add({ title: "A" });
    const b = add({ title: "B" });
    say(a.id, "The pricing document is due", "Café budget looks fine");
    say(b.id, "Pricing again");
    expect(heard("pricing").sort()).toEqual(["Pricing again", "The pricing document is due"]);
    expect(heard("pri docu", a.id)).toEqual([]);
    expect(heard("pricing docu", a.id)).toEqual(["The pricing document is due"]);
    expect(heard("cafe")).toEqual(["Café budget looks fine"]);
    expect(store.searchTranscripts("again")[0]).toMatchObject({
      meetingTitle: "B",
      meetingStartedAt: START,
      segment: { speaker: "you", segmentIndex: 0, meetingId: b.id },
    });
  });

  test("the index follows inserts, updates and deletes", () => {
    const { id } = add();
    say(id, "first words");
    const [before] = store.listSegments(id);
    say(id, "second words", "third words");
    expect(heard("first")).toEqual([]);
    expect(heard("words")).toHaveLength(2);
    // Ids aren't used twice, so old evidence can't point at new lines.
    expect(store.listSegments(id).every((each) => each.id > (before?.id ?? 0))).toBe(true);
    db.run("UPDATE local_meeting_segments SET text = 'edited line' WHERE text = 'second words'");
    expect(heard("second")).toEqual([]);
    expect(heard("edited")).toEqual(["edited line"]);
    store.deleteMeeting(id);
    expect(heard("words")).toEqual([]);
    // Fails if the index and the table disagree.
    db.run(
      "INSERT INTO local_meeting_segments_fts (local_meeting_segments_fts, rank) VALUES ('integrity-check', 1)",
    );
  });

  test("punctuation and FTS5 syntax are only text", () => {
    const { id } = add();
    say(id, 'He said "ship it" near the Q3-plan', "don't drop C++ or col:umn");
    for (const query of [
      '"',
      '""',
      "*",
      "-",
      ":",
      "^",
      "(",
      ")",
      "' OR 1=1 --",
      "NEAR(",
      "AND",
      "OR NOT",
      "{text}: x",
      "a\0b",
      "\u0301",
      "👍️",
      "   ",
      "",
    ])
      expect(() => heard(query)).not.toThrow();
    expect(heard('"ship it"')).toHaveLength(1);
    expect(heard("NEAR")).toHaveLength(1);
    expect(heard("Q3-plan")).toHaveLength(1);
    expect(heard("don't")).toHaveLength(1);
    expect(heard("C++")).toHaveLength(1);
    expect(heard("col:umn*")).toHaveLength(1);
    expect(heard("* - :")).toEqual([]);
    expect(ftsQuery('say "hi" NEAR(x)')).toBe('"say" AND "hi" AND "NEAR x"*');
  });
});

describe("the meeting of an event", () => {
  const event: MeetingEventHint = {
    title: "Standup",
    start: "2026-10-28T10:00:00-07:00",
    externalId: "ext",
    itemId: "item",
  };
  const linked = { eventExternalId: "ext", eventItemId: "item" };

  test("is found by both ids, however the title and time changed", () => {
    const { id } = add({ ...linked, title: "Renamed", startedAt: START + 90 * MIN });
    expect(store.findMeetingForEvent(event)?.id).toBe(id);
    // The external id alone could be another event's, with nothing else to go by.
    expect(store.findMeetingForEvent({ ...event, itemId: undefined })).toBeUndefined();
    store.updateMeeting(id, { startedAt: START + 15 * MIN });
    expect(store.findMeetingForEvent({ ...event, itemId: undefined })?.id).toBe(id);
  });

  test("isn't given to an event a week later that shares its external id and title", () => {
    add(linked);
    const later = { ...event, start: "2026-11-04T10:00:00-08:00" };
    expect(store.findMeetingForEvent({ ...later, itemId: "new" })).toBeUndefined();
    expect(store.findMeetingForEvent({ ...later, itemId: undefined })).toBeUndefined();
  });

  test("is left out when two events' recordings fit equally well", () => {
    const first = add(linked);
    add({ ...linked, eventItemId: "other", startedAt: START + 5 * MIN });
    expect(store.findMeetingForEvent({ ...event, itemId: "new" })).toBeUndefined();
    expect(store.findMeetingForEvent({ ...event, itemId: undefined })).toBeUndefined();
    expect(store.findMeetingForEvent(event)?.id).toBe(first.id);
  });

  test("is this occurrence's, in any time zone, and never another's", () => {
    const monday = add({ ...linked, eventOccurrenceDate: "2026-10-26T10:00:00-07:00" });
    const today = add({ ...linked, eventOccurrenceDate: "2026-10-28T10:00:00-07:00" });
    const find = (occurrenceDate: string) =>
      store.findMeetingForEvent({ ...event, occurrenceDate })?.id;
    expect(find("2026-10-28T17:00:00Z")).toBe(today.id);
    expect(find("2026-10-26T17:00:00Z")).toBe(monday.id);
    // Same title, same time as today's recording, but Thursday's occurrence.
    expect(find("2026-10-29T17:00:00Z")).toBeUndefined();
    // By item id too, which every occurrence shares.
    expect(
      store.findMeetingForEvent({
        ...event,
        externalId: undefined,
        occurrenceDate: "2026-10-29T17:00:00Z",
      }),
    ).toBeUndefined();
  });

  test("is the newest when an event was recorded twice", () => {
    add(linked);
    const second = add({ ...linked, startedAt: START + 20 * MIN });
    expect(store.findMeetingForEvent(event)?.id).toBe(second.id);
  });

  test("events sharing an external id are told apart by item id, then title and time", () => {
    const planning = add({ ...linked, title: "Planning" });
    const standup = add({ ...linked, eventItemId: "other", startedAt: START + 5 * MIN });
    const find = (hint: Partial<MeetingEventHint>) =>
      store.findMeetingForEvent({ ...event, ...hint })?.id;
    expect(find({ itemId: "item" })).toBe(planning.id);
    expect(find({ itemId: "other" })).toBe(standup.id);
    expect(find({ itemId: undefined })).toBe(standup.id);
    expect(find({ itemId: undefined, title: "Planning" })).toBe(planning.id);
    // Nothing says which.
    expect(find({ itemId: undefined, title: "Retro" })).toBeUndefined();
  });

  test("recordings sharing an external id without item ids are not collapsed into one source", () => {
    const planning = add({
      eventExternalId: "ext",
      title: "Planning",
      startedAt: START,
    });
    const standup = add({
      eventExternalId: "ext",
      title: "Standup",
      startedAt: START + 5 * MIN,
    });
    const find = (title: string) =>
      store.findMeetingForEvent({
        externalId: "ext",
        title,
        start: event.start,
      })?.id;
    expect(find("Planning")).toBe(planning.id);
    expect(find("Standup")).toBe(standup.id);
    expect(find("Retro")).toBeUndefined();
  });

  test("another event under a recorded one's external id isn't given its meeting", () => {
    const { id } = add(linked);
    const find = (title: string) =>
      store.findMeetingForEvent({ ...event, itemId: "new", title })?.id;
    expect(find("Retro")).toBeUndefined();
    // The same event after its calendar was set up again.
    expect(find("standup ")).toBe(id);
  });

  test("falls back to the item id, then to the title within 15 minutes", () => {
    const item = add({ eventItemId: "item", title: "Other", startedAt: START + 60 * MIN });
    expect(store.findMeetingForEvent(event)?.id).toBe(item.id);
    store.deleteMeeting(item.id);
    add({ startedAt: START - 14 * MIN });
    const close = add({ startedAt: START + 3 * MIN });
    add({ startedAt: START + 16 * MIN });
    // Closer, but it names an event of its own.
    add({ startedAt: START, eventExternalId: "else" });
    expect(store.findMeetingForEvent(event)?.id).toBe(close.id);
    expect(
      store.findMeetingForEvent({ title: "Standup", start: "2026-10-28T11:00:00-07:00" }),
    ).toBeUndefined();
    expect(store.findMeetingForEvent({ title: "Standup", start: "nonsense" })).toBeUndefined();
  });

  test("the fixture's Standup has its recording", async () => {
    seedFixtureMeeting(store);
    const day = FIXTURE_NOW.toDateString();
    const events = await new FixtureCalendar().events(
      "2026-10-26T00:00:00Z",
      "2026-11-01T00:00:00Z",
    );
    const found = events
      .filter((each) => store.findMeetingForEvent(each) !== undefined)
      .map((each) => [each.title, new Date(each.start).toDateString()]);
    expect(found).toEqual([["Standup", day]]);
    expect(heard("pull request")).toHaveLength(2);
  });
});

test("deleting a meeting takes everything of its own with it, and nothing else", () => {
  const gone = add();
  const kept = add();
  for (const { id } of [gone, kept]) {
    say(id, "words");
    store.saveNotes({
      meetingId: id,
      templateId: "general",
      markdown: "# Notes",
      transcriptRevision: 0,
    });
    store.addProposals(id, [
      {
        kind: "task",
        owner: "self",
        title: "Send it",
        payload: { due: "Fri" },
        evidenceSegmentIds: [1],
        idempotencyKey: `${id}:send`,
        transcriptRevision: 1,
      },
    ]);
    store.enqueueJob(id, "transcribe");
  }
  store.deleteMeeting(gone.id);
  for (const table of ["segments", "notes", "proposals", "jobs"])
    expect(count(`local_meeting_${table}`)).toBe(1);
  expect(store.listMeetings().map((each) => each.id)).toEqual([kept.id]);
});

test("notes are kept once per template, and proposals once per key", () => {
  const { id } = add();
  const first = store.saveNotes({
    meetingId: id,
    templateId: "general",
    markdown: "a",
    transcriptRevision: 0,
  });
  clock += MIN;
  const again = store.saveNotes({
    meetingId: id,
    templateId: "general",
    markdown: "b",
    transcriptRevision: 0,
    structured: { decisions: ["Ship"] },
    modelLabel: "Smart",
  });
  expect(again).toEqual({
    ...first,
    markdown: "b",
    structured: { decisions: ["Ship"] },
    modelLabel: "Smart",
    updatedAt: clock,
  });
  store.saveNotes({ meetingId: id, templateId: "standup", markdown: "c", transcriptRevision: 0 });
  expect(store.listNotes(id)).toHaveLength(2);

  const proposal = {
    kind: "event" as const,
    owner: "other" as const,
    title: "Plan the beta",
    payload: { minutes: 30 },
    evidenceSegmentIds: [4, 5],
    idempotencyKey: "beta",
    transcriptRevision: 0,
  };
  store.addProposals(id, [proposal]);
  const [saved] = store.listProposals(id);
  expect(saved).toMatchObject({ ...proposal, status: "pending" });
  store.setProposalStatus(saved?.id ?? "", "dismissed");
  // Made again from the same transcript: still dismissed.
  store.addProposals(id, [proposal]);
  expect(store.listProposals(id).map((each) => each.status)).toEqual(["dismissed"]);
  store.setProposalStatus(saved?.id ?? "", "applied");
  expect(store.listProposals(id)[0]?.appliedAt).toBe(clock);
});

test("the database itself refuses a second set of notes or a second active job", () => {
  const { id } = add();
  store.saveNotes({ meetingId: id, templateId: "general", markdown: "a", transcriptRevision: 0 });
  const job = store.enqueueJob(id, "transcribe");
  const copyNotes = () =>
    db.run(
      `INSERT INTO local_meeting_notes (id, meeting_id, template_id, markdown, created_at, updated_at)
        SELECT 'copy', meeting_id, template_id, markdown, 0, 0 FROM local_meeting_notes`,
    );
  const copyJob = (status: string) =>
    db.run(
      `INSERT INTO local_meeting_jobs (id, meeting_id, kind, status, next_run_at, created_at, updated_at)
        VALUES (?, ?, 'transcribe', ?, 0, 0, 0)`,
      [`copy-${status}`, id, status],
    );
  expect(copyNotes).toThrow("UNIQUE");
  expect(() => copyJob("queued")).toThrow("UNIQUE");
  expect(() => copyJob("running")).toThrow("UNIQUE");
  // Finished ones are history, as many as there are.
  copyJob("done");
  copyJob("failed");
  expect(store.enqueueJob(id, "transcribe").id).toBe(job.id);
});

test("one save is one moment, however the clock moves", () => {
  const ticking = createMeetingStore(db, () => ++clock);
  const { id } = add();
  const notes = ticking.saveNotes({
    meetingId: id,
    templateId: "general",
    markdown: "a",
    transcriptRevision: 0,
  });
  expect(notes.updatedAt).toBe(notes.createdAt);
  const job = ticking.enqueueJob(id, "transcribe");
  expect([job.nextRunAt, job.updatedAt]).toEqual([job.createdAt, job.createdAt]);
});

test("a recording is finished with its transcript queued, or not at all", () => {
  const { id } = add({ status: "recording" });
  db.run(
    `CREATE TRIGGER broken BEFORE INSERT ON local_meeting_jobs
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
  );
  const finish = () => store.finalizeRecording(id, { durationMs: 5000, endedAt: START + 5000 });
  expect(finish).toThrow("disk full");
  expect(store.getMeeting(id)).toMatchObject({ status: "recording", durationMs: 0 });
  expect(store.listJobs(id)).toEqual([]);
  db.run("DROP TRIGGER broken");
  finish();
  finish();
  expect(store.getMeeting(id)).toMatchObject({ status: "recorded", durationMs: 5000 });
  expect(store.listJobs(id)).toMatchObject([{ kind: "transcribe", status: "queued" }]);
  expect(() => store.finalizeRecording("nobody", {})).toThrow();
});

test("jobs run in turn, are retried when told, and aren't queued twice", () => {
  const { id } = add();
  const job = store.enqueueJob(id, "transcribe");
  expect(store.enqueueJob(id, "transcribe").id).toBe(job.id);
  store.enqueueJob(id, "cleanup_audio", clock + MIN);
  expect(store.nextDueJob("summarize")).toBeUndefined();
  expect(store.nextDueJob()).toMatchObject({ id: job.id, status: "running", attempts: 1 });
  expect(store.nextDueJob()).toBeUndefined();
  store.failJob(job.id, "No model", clock + 2 * MIN);
  expect(store.nextDueJob()).toBeUndefined();
  clock += MIN;
  expect(store.nextDueJob()?.kind).toBe("cleanup_audio");
  clock += MIN;
  expect(store.nextDueJob("transcribe")).toMatchObject({ attempts: 2, lastError: "No model" });
  store.failJob(job.id, "Still no model");
  expect(store.listJobs(id).map((each) => each.status)).toEqual(["failed", "running"]);
  // Given up on, so it can be asked for afresh.
  const fresh = store.enqueueJob(id, "transcribe");
  expect(fresh.id).not.toBe(job.id);
  store.nextDueJob();
  store.completeJob(fresh.id);
  expect(store.listJobs(id).at(-1)).toMatchObject({ status: "done", lastError: undefined });
  expect(() => store.enqueueJob("nobody", "transcribe")).toThrow();
});

test("each new transcript is told apart, so what was made from an older one shows", () => {
  const { id, transcriptRevision } = add();
  expect(transcriptRevision).toBe(0);
  const revision = () => store.getMeeting(id)?.transcriptRevision;
  say(id, "First");
  expect(revision()).toBe(1);
  store.saveNotes({ meetingId: id, templateId: "general", markdown: "a", transcriptRevision: 1 });
  store.addProposals(id, [
    {
      kind: "task",
      owner: "self",
      title: "Send it",
      payload: null,
      evidenceSegmentIds: [1],
      idempotencyKey: "send",
      transcriptRevision: 1,
    },
  ]);

  const { id: job } = store.enqueueJob(id, "transcribe");
  const line = { speaker: "you" as const, startMs: 0, endMs: 1, text: "Second" };
  // Not running, so nothing is saved, and the number stays.
  expect(store.commitTranscript({ id: job, meetingId: id }, [line], false)).toBe(false);
  expect(revision()).toBe(1);
  store.nextDueJob("transcribe");
  expect(store.commitTranscript({ id: job, meetingId: id }, [line], false)).toBe(true);
  expect(revision()).toBe(2);
  expect(store.listNotes(id)[0]?.transcriptRevision).toBe(1);
  expect(store.listProposals(id)[0]?.transcriptRevision).toBe(1);

  // The number and the lines change together or not at all.
  db.run(
    `CREATE TRIGGER broken BEFORE INSERT ON local_meeting_segments
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
  );
  expect(() => say(id, "Third")).toThrow("disk full");
  expect(revision()).toBe(2);
  expect(store.listSegments(id).map(({ text }) => text)).toEqual(["Second"]);
});
