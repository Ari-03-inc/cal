import { beforeEach, describe, expect, test } from "bun:test";
import type { MeetingNoteStructured } from "@cal/ai";
import { type ApplicableProposal, storeSource, syncedSummaryMarkdown } from "@cal/app-core";
import {
  LocalStore,
  type NewRow,
  type PullPage,
  type Remote,
  type ServerRecord,
  type SqlDatabase,
  SyncEngine,
  type UploadOp,
} from "@cal/sync";
import { dataHandler } from "../src/main/data";
import { openDatabase } from "../src/main/db";
import { createPublisher } from "../src/main/meetings/publisher";
import { createMeetingStore, type MeetingStore } from "../src/main/meetings/store";
import { applyFromWindow } from "../src/main/proposals";

/*
 * What gets from the meetings kept on this Mac into the synced store, whose account it goes
 * to, and how it is taken back.
 */

const START = Date.parse("2026-10-28T09:31:00-07:00");
const structured: MeetingNoteStructured = {
  overview: "We talked. See https://example.com/doc",
  sections: [],
  decisions: [{ summary: "Ship it", evidenceSegmentIds: [1] }],
  openQuestions: [],
  actions: [{ title: "Raw action", owner: "other", assigneeName: "Sam", evidenceSegmentIds: [1] }],
  followUps: [{ title: "Raw follow-up", evidenceSegmentIds: [1] }],
};

let db: SqlDatabase;
let store: MeetingStore;
let synced: LocalStore;
let signedIn: string | undefined;
let syncing: boolean;
let publisher: ReturnType<typeof createPublisher>;
const create = () =>
  createPublisher({
    store,
    synced,
    account: () => signedIn,
    notes: () => ({
      prefs: { syncSummaries: syncing, autoSummarize: false, defaultTemplateId: "general" },
      templates: [],
    }),
    onStored: () => undefined,
  });

beforeEach(() => {
  db = openDatabase(":memory:");
  store = createMeetingStore(db, () => START);
  synced = new LocalStore(openDatabase(":memory:"));
  synced.setUser("a");
  signedIn = "a";
  syncing = true;
  publisher = create();
});

const add = (over: object = {}) => {
  const { id } = store.createMeeting({
    title: "Standup",
    startedAt: START,
    status: "recorded",
    targetKind: "microphone",
    eventExternalId: "standup@example",
    ...over,
  });
  store.replaceSegments(id, [{ speaker: "you", startMs: 5000, endMs: 6000, text: "Ship it" }]);
  const { id: noteId } = store.saveNotes({
    meetingId: id,
    templateId: "general",
    markdown: "# Raw\n\nRaw action",
    structured,
    transcriptRevision: 1,
  });
  return { id, noteId };
};
const approved = (id: string, title = "Standup") =>
  syncedSummaryMarkdown(structured, store.listSegments(id), { title });
const publish = ({ id, noteId }: { id: string; noteId: string }) =>
  publisher.publishSummary(id, noteId, 1, approved(id));
const code = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: { code?: string }) => error.code ?? String(error),
  );
const rows = () => synced.list("meeting_notes");
const publications = () =>
  db
    .all("SELECT account_id, status FROM local_meeting_publications ORDER BY account_id")
    .map((row) => `${row.account_id} ${row.status}`);
const switchTo = (user: string) => {
  signedIn = user;
  synced.setUser(user);
};

describe("publishing", () => {
  test("sends what was approved and no more", async () => {
    const meeting = add();
    const notes = await publish(meeting);
    expect(rows()).toMatchObject([
      {
        uuid: notes.syncedNoteUuid,
        title: "Standup",
        meeting_started_at: START,
        event_external_id: "standup@example",
        markdown: approved(meeting.id),
      },
    ]);
    const sent = JSON.stringify(rows());
    for (const text of ["example.com", "Raw", "Sam"]) expect(sent).not.toContain(text);
    expect(publications()).toEqual(["a published"]);
    // Again, over the same copy.
    expect((await publish(meeting)).syncedNoteUuid).toBe(notes.syncedNoteUuid);
    expect(rows()).toHaveLength(1);
  });

  test("clears what a changed meeting no longer has", async () => {
    const meeting = add();
    await publish(meeting);
    store.updateMeeting(meeting.id, { eventExternalId: null });
    await publish(meeting);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.event_external_id).toBeUndefined();
  });

  test("is refused before anything is written", async () => {
    const meeting = add();
    const { id, noteId } = meeting;
    const refused = async (work: () => Promise<unknown>) => {
      const reason = await code(work());
      expect([rows(), synced.pendingCount(), publications()]).toEqual([[], 0, []]);
      return reason;
    };
    syncing = false;
    expect(await refused(() => publish(meeting))).toBe("sync_off");
    syncing = true;
    signedIn = undefined;
    expect(await refused(() => publish(meeting))).toBe("signed_out");
    // Signed in, but the records here are still another account's.
    signedIn = "b";
    expect(await refused(() => publish(meeting))).toBe("signed_out");
    signedIn = "a";
    const text = approved(id);
    const send = (...args: Parameters<typeof publisher.publishSummary>) =>
      refused(() => publisher.publishSummary(...args));
    expect(await send(id, noteId, 2, text)).toBe("changed");
    expect(await send(id, noteId, 1, `${text}More`)).toBe("changed");
    expect(await send(id, "other", 1, text)).toBe("not_found");
    expect(await send(add().id, noteId, 1, text)).toBe("not_found");
    store.updateMeeting(id, { title: "Renamed" });
    expect(await send(id, noteId, 1, text)).toBe("changed");
    // One whose time makes no sense gets as far as the last check of all.
    const broken = add();
    db.run("UPDATE local_meetings SET started_at = 9e15 WHERE id = ?", [broken.id]);
    expect(await refused(() => publish(broken))).toContain("is not a time");
  });

  test("one removed on another device is a new one", async () => {
    const meeting = add();
    const first = (await publish(meeting)).syncedNoteUuid ?? "";
    synced.remove("meeting_notes", first);
    const second = (await publish(meeting)).syncedNoteUuid;
    expect(second).not.toBe(first);
    expect(rows()).toMatchObject([{ uuid: second }]);
    expect(publications()).toEqual(["a published"]);
  });
});

test("windows can't write synced summaries themselves, alone or in a proposal", async () => {
  await publish(add());
  const before = rows();
  const uuid = before[0]?.uuid ?? "";
  const call = dataHandler(storeSource(synced));
  const row = { title: "A", meeting_started_at: 1, markdown: "Whole transcript" };
  expect(() => call({ method: "insert", args: ["meeting_notes", row] })).toThrow("Meeting Notes");
  expect(() =>
    call({ method: "update", args: ["meeting_notes", uuid, { markdown: "x" }] }),
  ).toThrow("Meeting Notes");
  expect(() => call({ method: "remove", args: ["meeting_notes", uuid] })).toThrow("Meeting Notes");
  const proposal = {
    id: "p",
    summary: "Sneak",
    preconditions: [],
    changes: [{ kind: "insert", table: "meeting_notes", uuid: "n", after: row }],
  } as unknown as ApplicableProposal;
  const context = { fromCapture: false, record: () => undefined };
  expect(applyFromWindow(synced, proposal, undefined, context).ok).toBe(false);
  expect(rows()).toEqual(before);
  // They read them, and write the rest as ever.
  expect(await call({ method: "list", args: ["meeting_notes"] })).toEqual(before);
  const task: NewRow<"tasks"> = { title: "A", position: 0, when: "inbox" };
  await call({ method: "insert", args: ["tasks", task] });
  expect(synced.list("tasks")).toHaveLength(1);
});

describe("two accounts", () => {
  test("have copies of their own", async () => {
    const meeting = add();
    const a = (await publish(meeting)).syncedNoteUuid;
    switchTo("b");
    expect(store.listNotes(meeting.id, "b")).toMatchObject([{ syncedElsewhere: true }]);
    expect(store.listNotes(meeting.id, "b")[0]?.syncedNoteUuid).toBeUndefined();
    const b = (await publish(meeting)).syncedNoteUuid;
    expect(b).not.toBe(a);
    expect(publications()).toEqual(["a published", "b published"]);
    switchTo("a");
    expect(rows()).toMatchObject([{ uuid: a }]);
    expect(store.listNotes(meeting.id, "a")[0]?.syncedNoteUuid).toBe(a);
  });

  test("lose theirs as each is next signed in, once removed", async () => {
    const meeting = add();
    await publish(meeting);
    switchTo("b");
    await publish(meeting);
    await publisher.unpublishSummary(meeting.id, meeting.noteId);
    expect(rows()).toEqual([]);
    expect(publications()).toEqual(["a pending_delete"]);
    switchTo("a");
    expect(rows()).toEqual([]);
    expect(publications()).toEqual([]);
  });

  test("lose all of theirs, whichever Mac sent them", async () => {
    await publish(add());
    switchTo("b");
    await publish(add());
    synced.insert("meeting_notes", { title: "Other Mac", meeting_started_at: 1, markdown: "" });
    expect(await publisher.removeAllSyncedSummaries()).toBe(2);
    expect(rows()).toEqual([]);
    switchTo("a");
    expect(rows()).toEqual([]);
    expect(publications()).toEqual([]);
  });

  test("a meeting deleted under one takes the other's summary off its devices for good", async () => {
    const server = new Server();
    const engine = new SyncEngine(synced, server, { backoff: () => 0 });
    const meeting = add();
    engine.start("a");
    const uuid = (await publish(meeting)).syncedNoteUuid ?? "";
    await engine.idle();
    expect(server.holds("a", uuid)).toBe(true);

    engine.stop();
    signedIn = "b";
    server.user = "b";
    engine.start("b");
    await engine.idle();
    store.deleteMeeting(meeting.id);
    publisher.flush();
    await engine.idle();
    // Out of b's reach, but not forgotten: not by a restart either.
    expect(server.holds("a", uuid)).toBe(true);
    store = createMeetingStore(db, () => START);
    expect(publications()).toEqual(["a pending_delete"]);
    publisher = create();

    engine.stop();
    signedIn = "a";
    server.user = "a";
    engine.start("a");
    expect(rows()).toEqual([]);
    await engine.idle();
    expect(server.holds("a", uuid)).toBe(false);
    expect(publications()).toEqual([]);
    // Nor does it come back with the next pull.
    server.push("a");
    await engine.idle();
    expect(rows()).toEqual([]);
    expect(server.ops.filter(({ op }) => op === "PUT")).toHaveLength(1);
    engine.stop();
  });

  test("a summary never sent leaves with nothing in it, though the account changed", async () => {
    const server = new Server();
    server.up = false;
    const engine = new SyncEngine(synced, server, { backoff: () => 0 });
    engine.start("a");
    const meeting = add();
    await publish(meeting);
    engine.stop();
    switchTo("b");
    store.deleteMeeting(meeting.id);
    publisher.flush();
    signedIn = "a";
    server.up = true;
    engine.start("a");
    await engine.idle();
    expect(server.ops.map(({ op }) => op)).toEqual(["DELETE"]);
    expect(JSON.stringify(server.ops)).not.toContain("talked");
    engine.stop();
  });
});

describe("a copy from before accounts were kept", () => {
  const legacy = (uuid: string) => {
    const { id, noteId } = add();
    db.run("INSERT INTO local_meeting_publications VALUES (?, '', ?, ?, 'published')", [
      uuid,
      noteId,
      id,
    ]);
    return { id, noteId };
  };
  const row = { title: "Standup", meeting_started_at: START, markdown: "Old" };

  test("is the account's that has it", async () => {
    synced.insert("meeting_notes", { ...row, uuid: "old" });
    const meeting = legacy("old");
    switchTo("b");
    expect(publications()).toEqual([" published"]);
    switchTo("a");
    expect(publications()).toEqual(["a published"]);
    expect((await publish(meeting)).syncedNoteUuid).toBe("old");
  });

  test("is deleted only once its account is found", () => {
    synced.insert("meeting_notes", { ...row, uuid: "old" });
    switchTo("b");
    const { id } = legacy("old");
    store.deleteMeeting(id);
    publisher.flush();
    expect(publications()).toEqual([" pending_delete"]);
    switchTo("a");
    expect([rows(), publications()]).toEqual([[], []]);
  });
});

/** A server with each account's records, as the engine sees it. */
class Server implements Remote {
  user = "a";
  up = true;
  readonly ops: UploadOp[] = [];
  private seq = 0;
  private readonly records = new Map<string, Map<string, ServerRecord>>();
  private readonly watchers = new Set<{ user: string; onPage: (page: PullPage) => void }>();

  private of(user: string) {
    const records = this.records.get(user) ?? new Map<string, ServerRecord>();
    this.records.set(user, records);
    return records;
  }
  holds = (user: string, uuid: string) => Boolean(this.of(user).get(uuid)?.row);
  online = () => this.up;
  async upload(_device: string, ops: UploadOp[]) {
    this.ops.push(...ops);
    const records = this.of(this.user);
    return ops.map(({ op, table, id, data }) => {
      const before = records.get(id)?.row ?? {};
      const row = op === "DELETE" ? null : ({ ...before, ...data } as ServerRecord["row"]);
      const record = { table, uuid: id, seq: ++this.seq, row };
      records.set(id, record);
      return record;
    });
  }
  watch(_after: number, onPage: (page: PullPage) => void) {
    const watcher = { user: this.user, onPage };
    this.watchers.add(watcher);
    return () => void this.watchers.delete(watcher);
  }
  push(user: string) {
    const page = { changes: [...this.of(user).values()], seq: this.seq, more: false };
    for (const watcher of this.watchers) if (watcher.user === user) watcher.onPage(page);
  }
}
