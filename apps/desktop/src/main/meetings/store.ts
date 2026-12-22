import { randomUUID } from "node:crypto";
import { chmodSync } from "node:fs";
import type { ProviderId } from "@cal/ai";
import { proposalIdentity, readProposalPayload } from "@cal/intents";
import type { SqlDatabase, SqlRow, SqlValue } from "@cal/sync";
import type {
  Meeting,
  MeetingEventHint,
  MeetingNotes,
  MeetingProposal,
  SummarizeOptions,
  TranscriptMatch,
  TranscriptSegment,
} from "../../shared/meetings";
import { openDatabase } from "../db";

/*
 * Recorded meetings, their transcripts, notes and proposals, in a database of their own
 * (meetings.sqlite). It is deliberately not the synced store (cal.sqlite): the sync engine
 * never sees this file, so nothing in it can reach Convex.
 */

const VERSION = 5;

// Every statement can run again, so a launch cut short halfway does no harm.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS local_meetings (
    id TEXT PRIMARY KEY,
    event_external_id TEXT,
    event_occurrence_date TEXT,
    event_item_id TEXT,
    title TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    scheduled_end_at INTEGER,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    target_kind TEXT NOT NULL,
    target_app_name TEXT,
    target_bundle_id TEXT,
    mic_name TEXT,
    manifest_path TEXT,
    audio_deleted_at INTEGER,
    personal_notes TEXT NOT NULL DEFAULT '',
    error_message TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS local_meetings_started ON local_meetings (started_at)",
  "CREATE INDEX IF NOT EXISTS local_meetings_external ON local_meetings (event_external_id)",
  "CREATE INDEX IF NOT EXISTS local_meetings_item ON local_meetings (event_item_id)",
  // AUTOINCREMENT never reuses an id, so a proposal's evidence can't come to point at
  // another line once a new transcript replaces the old one.
  `CREATE TABLE IF NOT EXISTS local_meeting_segments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    meeting_id TEXT NOT NULL REFERENCES local_meetings (id) ON DELETE CASCADE,
    speaker TEXT NOT NULL CHECK (speaker IN ('you', 'remote')),
    start_ms INTEGER NOT NULL,
    end_ms INTEGER NOT NULL,
    text TEXT NOT NULL,
    confidence REAL,
    segment_index INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS local_meeting_segments_meeting
    ON local_meeting_segments (meeting_id, segment_index)`,
  // Indexes the segments' text without a second copy of it; the triggers keep it in step,
  // cascading deletes included.
  `CREATE VIRTUAL TABLE IF NOT EXISTS local_meeting_segments_fts USING fts5 (
    text, content = 'local_meeting_segments', content_rowid = 'id',
    tokenize = 'unicode61 remove_diacritics 2'
  )`,
  `CREATE TRIGGER IF NOT EXISTS local_meeting_segments_insert
    AFTER INSERT ON local_meeting_segments BEGIN
      INSERT INTO local_meeting_segments_fts (rowid, text) VALUES (new.id, new.text);
    END`,
  `CREATE TRIGGER IF NOT EXISTS local_meeting_segments_delete
    AFTER DELETE ON local_meeting_segments BEGIN
      INSERT INTO local_meeting_segments_fts (local_meeting_segments_fts, rowid, text)
        VALUES ('delete', old.id, old.text);
    END`,
  `CREATE TRIGGER IF NOT EXISTS local_meeting_segments_update
    AFTER UPDATE ON local_meeting_segments BEGIN
      INSERT INTO local_meeting_segments_fts (local_meeting_segments_fts, rowid, text)
        VALUES ('delete', old.id, old.text);
      INSERT INTO local_meeting_segments_fts (rowid, text) VALUES (new.id, new.text);
    END`,
  `CREATE TABLE IF NOT EXISTS local_meeting_notes (
    id TEXT PRIMARY KEY,
    meeting_id TEXT NOT NULL REFERENCES local_meetings (id) ON DELETE CASCADE,
    template_id TEXT NOT NULL,
    markdown TEXT NOT NULL,
    structured_json TEXT,
    model_label TEXT,
    synced_note_uuid TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (meeting_id, template_id)
  )`,
  `CREATE TABLE IF NOT EXISTS local_meeting_proposals (
    id TEXT PRIMARY KEY,
    meeting_id TEXT NOT NULL REFERENCES local_meetings (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('task', 'event')),
    owner TEXT NOT NULL CHECK (owner IN ('self', 'other')),
    title TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    evidence_segment_ids_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'dismissed')),
    idempotency_key TEXT NOT NULL UNIQUE,
    applied_at INTEGER,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS local_meeting_proposals_meeting
    ON local_meeting_proposals (meeting_id)`,
  `CREATE TABLE IF NOT EXISTS local_meeting_jobs (
    id TEXT PRIMARY KEY,
    meeting_id TEXT NOT NULL REFERENCES local_meetings (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('transcribe', 'summarize', 'cleanup_audio')),
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_run_at INTEGER NOT NULL,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS local_meeting_jobs_due ON local_meeting_jobs (status, next_run_at)`,
  `CREATE INDEX IF NOT EXISTS local_meeting_jobs_meeting ON local_meeting_jobs (meeting_id)`,
  // One of a kind waiting or running per meeting; finished ones stay as history.
  `CREATE UNIQUE INDEX IF NOT EXISTS local_meeting_jobs_active
    ON local_meeting_jobs (meeting_id, kind) WHERE status IN ('queued', 'running')`,
  // The copies of notes sent to an account's other devices. Each belongs to the account it
  // was sent from, and only while that one is active can it be deleted: until then it is
  // 'pending_delete'. No foreign key, as it has to outlast its notes and meeting for that.
  // An empty `account_id` is one from before accounts were kept here.
  `CREATE TABLE IF NOT EXISTS local_meeting_publications (
    synced_note_uuid TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    note_id TEXT NOT NULL,
    meeting_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('published', 'pending_delete'))
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS local_meeting_publications_note
    ON local_meeting_publications (note_id, account_id) WHERE status = 'published'`,
];

// Version 2: the model a transcription is to use, chosen when it was queued.
const ADD_JOB_MODEL = "ALTER TABLE local_meeting_jobs ADD COLUMN model_id TEXT";

// Version 3: the model the user was told of as they recorded, which is what they agreed to
// (NULL for older recordings: nothing); and which transcript notes and proposals came from.
const ADD_CONSENT_AND_REVISIONS = [
  "ALTER TABLE local_meetings ADD COLUMN original_model_id TEXT",
  ...["local_meetings", "local_meeting_notes", "local_meeting_proposals"].map(
    (table) => `ALTER TABLE ${table} ADD COLUMN transcript_revision INTEGER NOT NULL DEFAULT 0`,
  ),
];

// Version 4: what notes were asked for with, chosen when they were queued.
const ADD_JOB_OPTIONS = "ALTER TABLE local_meeting_jobs ADD COLUMN options_json TEXT";

// Version 5: copies of notes are kept by account, rather than one with the notes.
const MOVE_PUBLICATIONS = [
  `INSERT OR IGNORE INTO local_meeting_publications
    (synced_note_uuid, account_id, note_id, meeting_id, status)
    SELECT synced_note_uuid, '', id, meeting_id, 'published' FROM local_meeting_notes
      WHERE synced_note_uuid IS NOT NULL`,
  "UPDATE local_meeting_notes SET synced_note_uuid = NULL",
];

// A meeting with what only main may know.
export interface StoredMeeting extends Meeting {
  // Where its audio is.
  manifestPath?: string;
  // The model it was recorded for. Its audio may be uploaded without asking again only to
  // this one's provider, and only if this one uploads.
  originalModelId?: string;
}

// The columns a caller may set, by field. `updated_at` keeps itself.
const COLUMNS = {
  title: "title",
  eventExternalId: "event_external_id",
  eventOccurrenceDate: "event_occurrence_date",
  eventItemId: "event_item_id",
  startedAt: "started_at",
  endedAt: "ended_at",
  scheduledEndAt: "scheduled_end_at",
  durationMs: "duration_ms",
  status: "status",
  targetKind: "target_kind",
  targetAppName: "target_app_name",
  targetBundleId: "target_bundle_id",
  micName: "mic_name",
  manifestPath: "manifest_path",
  audioDeletedAt: "audio_deleted_at",
  personalNotes: "personal_notes",
  errorMessage: "error_message",
  originalModelId: "original_model_id",
} as const satisfies Partial<Record<keyof StoredMeeting, string>>;
type Field = keyof typeof COLUMNS;
const FIELDS = Object.keys(COLUMNS) as Field[];

type Optional = {
  [K in Field]-?: undefined extends StoredMeeting[K] ? K : never;
}[Field];

export type NewMeeting = Pick<StoredMeeting, "title" | "startedAt" | "status" | "targetKind"> &
  Partial<Pick<StoredMeeting, Field | "id">>;

// Fields left out stay as they are; null clears an optional one.
export type MeetingPatch = {
  [K in Field]?: StoredMeeting[K] | (K extends Optional ? null : never);
};

export type NewSegment = Omit<TranscriptSegment, "id" | "meetingId" | "segmentIndex">;

// What notes are to be made with, settled when they are asked for: changing the default model
// later never sends the transcript to another provider.
export interface SummaryRequest extends SummarizeOptions {
  provider?: ProviderId;
  modelLabel?: string;
}

// A copy of notes in an account.
export interface Publication {
  uuid: string;
  noteId: string;
  // Undefined for one from before this was kept.
  accountId?: string;
  status: "published" | "pending_delete";
}

export interface MeetingJob {
  id: string;
  meetingId: string;
  kind: "transcribe" | "summarize" | "cleanup_audio";
  status: "queued" | "running" | "done" | "failed";
  // How many times it has been started, this one included.
  attempts: number;
  nextRunAt: number;
  lastError?: string;
  // The model a "transcribe" job uses.
  modelId?: string;
  // What a "summarize" job was asked for with.
  options?: SummaryRequest;
  createdAt: number;
  updatedAt: number;
}

export type NewNotes = Pick<
  MeetingNotes,
  // `transcriptRevision` is that of the transcript they were made from, read along with it.
  "meetingId" | "templateId" | "markdown" | "structured" | "modelLabel" | "transcriptRevision"
>;
export type NewProposal = Pick<
  MeetingProposal,
  | "kind"
  | "owner"
  | "title"
  | "payload"
  | "evidenceSegmentIds"
  | "idempotencyKey"
  | "transcriptRevision"
>;

const text = (value: SqlValue | undefined) => (typeof value === "string" ? value : undefined);
const number = (value: SqlValue | undefined) => (typeof value === "number" ? value : undefined);

// One spelling per instant, so the same occurrence read in another time zone still matches.
function instant(date: string | undefined) {
  const at = date === undefined ? Number.NaN : Date.parse(date);
  return Number.isNaN(at) ? undefined : new Date(at).toISOString();
}

// The casts name what the columns' own writers put there; CHECKs guard the rest.
const toMeeting = (row: SqlRow): StoredMeeting => ({
  id: String(row.id),
  title: String(row.title),
  eventExternalId: text(row.event_external_id),
  eventOccurrenceDate: text(row.event_occurrence_date),
  eventItemId: text(row.event_item_id),
  startedAt: Number(row.started_at),
  endedAt: number(row.ended_at),
  scheduledEndAt: number(row.scheduled_end_at),
  durationMs: Number(row.duration_ms),
  status: row.status as Meeting["status"],
  targetKind: row.target_kind as Meeting["targetKind"],
  targetAppName: text(row.target_app_name),
  targetBundleId: text(row.target_bundle_id),
  micName: text(row.mic_name),
  manifestPath: text(row.manifest_path),
  audioDeletedAt: number(row.audio_deleted_at),
  personalNotes: String(row.personal_notes),
  errorMessage: text(row.error_message),
  originalModelId: text(row.original_model_id),
  transcriptRevision: Number(row.transcript_revision),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

const toSegment = (row: SqlRow): TranscriptSegment => ({
  id: Number(row.id),
  meetingId: String(row.meeting_id),
  speaker: row.speaker as TranscriptSegment["speaker"],
  startMs: Number(row.start_ms),
  endMs: Number(row.end_ms),
  text: String(row.text),
  confidence: number(row.confidence),
  segmentIndex: Number(row.segment_index),
});

const toNotes = (row: SqlRow): MeetingNotes => ({
  id: String(row.id),
  meetingId: String(row.meeting_id),
  templateId: String(row.template_id),
  markdown: String(row.markdown),
  structured: row.structured_json === null ? undefined : JSON.parse(String(row.structured_json)),
  modelLabel: text(row.model_label),
  transcriptRevision: Number(row.transcript_revision),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

const toProposal = (row: SqlRow): MeetingProposal => ({
  id: String(row.id),
  meetingId: String(row.meeting_id),
  kind: row.kind as MeetingProposal["kind"],
  owner: row.owner as MeetingProposal["owner"],
  title: String(row.title),
  payload: JSON.parse(String(row.payload_json)),
  evidenceSegmentIds: JSON.parse(String(row.evidence_segment_ids_json)),
  status: row.status as MeetingProposal["status"],
  idempotencyKey: String(row.idempotency_key),
  transcriptRevision: Number(row.transcript_revision),
  appliedAt: number(row.applied_at),
  createdAt: Number(row.created_at),
});

const toJob = (row: SqlRow): MeetingJob => ({
  id: String(row.id),
  meetingId: String(row.meeting_id),
  kind: row.kind as MeetingJob["kind"],
  status: row.status as MeetingJob["status"],
  attempts: Number(row.attempts),
  nextRunAt: Number(row.next_run_at),
  lastError: text(row.last_error),
  modelId: text(row.model_id),
  options:
    typeof row.options_json === "string"
      ? (JSON.parse(row.options_json) as SummaryRequest)
      : undefined,
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

/**
 * What the user typed as an FTS5 query that can't be a syntax error: each word becomes a
 * quoted phrase of its letters and digits, all of them must match, and the last may be
 * half-typed. "" when nothing in it can be searched for.
 */
export function ftsQuery(query: string) {
  const phrases = query
    .split(/\s+/)
    .map((word) => (word.match(/[\p{L}\p{N}\p{M}]+/gu) ?? []).join(" "))
    .filter((word) => /[\p{L}\p{N}]/u.test(word))
    .map((word) => `"${word}"`);
  return phrases.length === 0 ? "" : `${phrases.join(" AND ")}*`;
}

// How far a recording's start may be from an event's when no exact id links them.
const NEAR_MS = 15 * 60_000;
const SEARCH_LIMIT = 200;

const plain = (title: string) => title.trim().toLocaleLowerCase();

export type MeetingStore = ReturnType<typeof createMeetingStore>;

// Opens meetings.sqlite at `path`, readable only by this user.
export function openMeetingStore(path: string, now?: () => number) {
  const db = openDatabase(path);
  chmodSync(path, 0o600);
  return createMeetingStore(db, now);
}

export function createMeetingStore(db: SqlDatabase, now: () => number = Date.now) {
  db.run("PRAGMA foreign_keys = ON");
  const version = Number(db.all("PRAGMA user_version")[0]?.user_version ?? 0);
  // A newer Cal's database is left alone: its tables still have these columns.
  if (version < VERSION)
    db.transaction(() => {
      for (const statement of SCHEMA) db.run(statement);
      if (version < 2) db.run(ADD_JOB_MODEL);
      if (version < 3) {
        for (const statement of ADD_CONSENT_AND_REVISIONS) db.run(statement);
        // Legacy v2 databases did not record upload consent on local_meetings; clear any
        // pending job model_id so the worker falls back to a local model rather than uploading.
        db.run(
          "UPDATE local_meeting_jobs SET model_id = NULL WHERE kind = 'transcribe' AND status IN ('queued', 'running')",
        );
      }
      if (version < 4) db.run(ADD_JOB_OPTIONS);
      if (version < 5) for (const statement of MOVE_PUBLICATIONS) db.run(statement);
      db.run(`PRAGMA user_version = ${VERSION}`);
    });
  // Nothing runs across a restart: a job Cal quit in the middle of starts over. Only safe
  // because one Cal at a time opens this file (the single-instance lock in main/index.ts).
  db.run("UPDATE local_meeting_jobs SET status = 'queued' WHERE status = 'running'");

  // Runs `work` in a transaction, for its result.
  const atomic = <T>(work: () => T): T => {
    const results: T[] = [];
    db.transaction(() => {
      results.push(work());
    });
    return results[0] as T;
  };
  const one = <T>(rows: SqlRow[], read: (row: SqlRow) => T) =>
    rows[0] ? read(rows[0]) : undefined;
  const getMeeting = (id: string) =>
    one(db.all("SELECT * FROM local_meetings WHERE id = ?", [id]), toMeeting);

  const setFields = (values: MeetingPatch | NewMeeting) => {
    const set = FIELDS.filter((field) => values[field] !== undefined);
    return {
      columns: set.map((field) => COLUMNS[field]),
      params: set.map((field): SqlValue => {
        const value = values[field] ?? null;
        return field === "eventOccurrenceDate" && typeof value === "string"
          ? (instant(value) ?? null)
          : value;
      }),
    };
  };

  const getJob = (id: string) =>
    one(db.all("SELECT * FROM local_meeting_jobs WHERE id = ?", [id]), toJob);

  const updateFields = (id: string, patch: MeetingPatch, at: number) => {
    const { columns, params } = setFields(patch);
    const sets = [...columns, "updated_at"].map((column) => `${column} = ?`).join(", ");
    db.run(`UPDATE local_meetings SET ${sets} WHERE id = ?`, [...params, at, id]);
  };

  const activeJob = (meetingId: string, kind: MeetingJob["kind"]) =>
    one(
      db.all(
        `SELECT * FROM local_meeting_jobs
          WHERE meeting_id = ? AND kind = ? AND status IN ('queued', 'running')`,
        [meetingId, kind],
      ),
      toJob,
    );

  // For use inside a transaction. A job already queued or running stands for both.
  const queueJob = (
    meetingId: string,
    kind: MeetingJob["kind"],
    runAt: number,
    at: number,
    modelId?: string,
  ) => {
    const waiting = activeJob(meetingId, kind);
    if (waiting) return waiting;
    const id = randomUUID();
    db.run(
      `INSERT INTO local_meeting_jobs
        (id, meeting_id, kind, status, next_run_at, model_id, created_at, updated_at)
        VALUES (?, ?, ?, 'queued', ?, ?, ?, ?)`,
      [id, meetingId, kind, runAt, modelId ?? null, at, at],
    );
    const job = getJob(id);
    if (!job) throw new Error("The job wasn't saved.");
    return job;
  };

  // The rest of these are for use inside a transaction too.
  const insertSegments = (meetingId: string, segments: readonly NewSegment[], at: number) => {
    db.run("DELETE FROM local_meeting_segments WHERE meeting_id = ?", [meetingId]);
    db.run("UPDATE local_meetings SET transcript_revision = transcript_revision + 1 WHERE id = ?", [
      meetingId,
    ]);
    segments.forEach((segment, index) => {
      db.run(
        `INSERT INTO local_meeting_segments
          (meeting_id, speaker, start_ms, end_ms, text, confidence, segment_index, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          meetingId,
          segment.speaker,
          segment.startMs,
          segment.endMs,
          segment.text,
          segment.confidence ?? null,
          index,
          at,
        ],
      );
    });
  };
  const endJob = (id: string, at: number) =>
    db.run(
      `UPDATE local_meeting_jobs
        SET status = 'done', last_error = NULL, updated_at = ? WHERE id = ?`,
      [at, id],
    );
  // Puts the job back for `retryAt`, or gives up on it without one.
  const setFailed = (id: string, error: string, retryAt: number | undefined, at: number) =>
    db.run(
      `UPDATE local_meeting_jobs
        SET status = ?, last_error = ?, next_run_at = COALESCE(?, next_run_at), updated_at = ?
        WHERE id = ?`,
      [retryAt === undefined ? "failed" : "queued", error, retryAt ?? null, at, id],
    );
  // Saves a template's notes for a meeting over the ones it had.
  const writeNotes = (notes: NewNotes, at: number): MeetingNotes => {
    const find = () =>
      one(
        db.all("SELECT * FROM local_meeting_notes WHERE meeting_id = ? AND template_id = ?", [
          notes.meetingId,
          notes.templateId,
        ]),
        toNotes,
      );
    const values = [
      notes.markdown,
      notes.structured === undefined ? null : JSON.stringify(notes.structured),
      notes.modelLabel ?? null,
      notes.transcriptRevision,
      at,
    ];
    const existing = find();
    if (existing)
      db.run(
        `UPDATE local_meeting_notes
          SET markdown = ?, structured_json = ?, model_label = ?, transcript_revision = ?,
            updated_at = ? WHERE id = ?`,
        [...values, existing.id],
      );
    else
      db.run(
        `INSERT INTO local_meeting_notes
          (markdown, structured_json, model_label, transcript_revision, updated_at, id,
            meeting_id, template_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [...values, randomUUID(), notes.meetingId, notes.templateId, at],
      );
    const saved = find();
    if (!saved) throw new Error("The notes weren't saved.");
    return saved;
  };
  // Adds proposals. One whose key is already there keeps its place: if it is still just an
  // offer it takes on the new details, and otherwise it stays as the user left it.
  const insertProposals = (meetingId: string, proposals: readonly NewProposal[], at: number) => {
    for (const proposal of proposals)
      db.run(
        `INSERT INTO local_meeting_proposals
          (id, meeting_id, kind, owner, title, payload_json, evidence_segment_ids_json,
            status, idempotency_key, transcript_revision, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
          ON CONFLICT (idempotency_key) DO UPDATE
            SET title = excluded.title, payload_json = excluded.payload_json,
              evidence_segment_ids_json = excluded.evidence_segment_ids_json
            WHERE status = 'pending' AND json_extract(payload_json, '$.edited') IS NOT 1`,
        [
          randomUUID(),
          meetingId,
          proposal.kind,
          proposal.owner,
          proposal.title,
          JSON.stringify(proposal.payload ?? null),
          JSON.stringify(proposal.evidenceSegmentIds),
          proposal.idempotencyKey,
          proposal.transcriptRevision,
          at,
        ],
      );
  };
  const proposalsOf = (meetingId: string) =>
    db
      .all(
        "SELECT * FROM local_meeting_proposals WHERE meeting_id = ? ORDER BY created_at, rowid",
        [meetingId],
      )
      .map(toProposal);
  const getProposal = (id: string) =>
    one(db.all("SELECT * FROM local_meeting_proposals WHERE id = ?", [id]), toProposal);
  // Has the audio cleaned up at `runAt`, whatever time was set before.
  const queueCleanup = (meetingId: string, runAt: number, at: number) => {
    const { id } = queueJob(meetingId, "cleanup_audio", runAt, at);
    db.run("UPDATE local_meeting_jobs SET next_run_at = ? WHERE id = ?", [runAt, id]);
  };

  return {
    createMeeting(meeting: NewMeeting): StoredMeeting {
      const { id = randomUUID() } = meeting;
      const { columns, params } = setFields(meeting);
      const at = now();
      const names = ["id", ...columns, "created_at", "updated_at"];
      db.run(
        `INSERT INTO local_meetings (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
        [id, ...params, at, at],
      );
      const created = getMeeting(id);
      if (!created) throw new Error("The meeting wasn't saved.");
      return created;
    },

    getMeeting,

    // Undefined when there is no such meeting.
    updateMeeting(id: string, patch: MeetingPatch): StoredMeeting | undefined {
      updateFields(id, patch, now());
      return getMeeting(id);
    },

    // Marks a meeting recorded and queues its transcript, both or neither: one recorded
    // without a job would never be transcribed, nor its audio cleaned up. `modelId` is the
    // model it was recorded for: choosing another later doesn't send this one's audio there.
    finalizeRecording(id: string, patch: Omit<MeetingPatch, "status">, modelId?: string) {
      const at = now();
      db.transaction(() => {
        updateFields(id, { ...patch, originalModelId: modelId, status: "recorded" }, at);
        queueJob(id, "transcribe", at, at, modelId);
      });
    },

    // Newest first.
    listMeetings: () =>
      db
        .all("SELECT * FROM local_meetings ORDER BY started_at DESC, created_at DESC")
        .map(toMeeting),

    // Its transcript, notes, proposals and jobs go with it, and the copies of its notes in
    // every account are marked to go.
    deleteMeeting(id: string) {
      db.transaction(() => {
        db.run(
          "UPDATE local_meeting_publications SET status = 'pending_delete' WHERE meeting_id = ?",
          [id],
        );
        db.run("DELETE FROM local_meetings WHERE id = ?", [id]);
      });
    },

    // Deletes meetings planned for notes that were never written, but for `exceptId`.
    deleteEmptyPlans(exceptId: string) {
      db.run(
        `DELETE FROM local_meetings
          WHERE status = 'planned' AND trim(personal_notes) = '' AND id != ?`,
        [exceptId],
      );
    },

    /**
     * The recording of an event: the newest one with its external and item ids, else one
     * with its external id alone, else with its item id, else the one of that title that
     * started closest to it. EventKit lets separate events share an external id, so without
     * the item id it takes the exact occurrence or a start within 15 minutes, and the title
     * when the recordings came from different events. Undefined when that leaves a choice:
     * a recording is private, and is never shown on an event it may not belong to.
     */
    findMeetingForEvent(event: MeetingEventHint): StoredMeeting | undefined {
      const occurrence = instant(event.occurrenceDate);
      const title = plain(event.title);
      const matching = (column: string, value: string | undefined) =>
        value === undefined
          ? []
          : db
              .all(
                `SELECT * FROM local_meetings WHERE ${column} = ? AND event_occurrence_date IS ?
                  ORDER BY started_at DESC, created_at DESC`,
                [value, occurrence ?? null],
              )
              .map(toMeeting);

      const shared = matching("event_external_id", event.externalId);
      const own = shared.find(
        (meeting) => event.itemId !== undefined && meeting.eventItemId === event.itemId,
      );
      if (own) return own;

      const start = Date.parse(event.start);
      const away = (meeting: StoredMeeting) => Math.abs(meeting.startedAt - start);
      const titled = (meeting: StoredMeeting) => plain(meeting.title) === title;
      const related = shared.filter((meeting) => {
        // Item ids change when a calendar is set up again, so another one alone doesn't
        // mean another event; another title or time as well does.
        const differs = event.itemId !== undefined && meeting.eventItemId !== undefined;
        if (differs && !titled(meeting)) return false;
        return (occurrence !== undefined && !differs) || away(meeting) <= NEAR_MS;
      });
      // How many events these recordings came from. Missing item ids are unknown identities
      // (never collapsed into one shared source across different titles or recordings).
      const sources = (meetings: StoredMeeting[]) =>
        new Set(
          meetings.map((meeting) =>
            meeting.eventItemId !== undefined
              ? `item:${meeting.eventItemId}`
              : plain(meeting.title)
                ? `title:${plain(meeting.title)}`
                : `id:${meeting.id}`,
          ),
        ).size;
      if (sources(related) === 1) return related[0];
      const named = related.filter(titled);
      if (named.length > 0) return sources(named) === 1 ? named[0] : undefined;

      // Recordings that name some other event, or another occurrence of this one.
      const other = (meeting: StoredMeeting) =>
        event.externalId !== undefined && meeting.eventExternalId !== undefined
          ? meeting.eventExternalId !== event.externalId ||
            meeting.eventOccurrenceDate !== occurrence
          : event.itemId !== undefined &&
            meeting.eventItemId !== undefined &&
            (meeting.eventItemId !== event.itemId || meeting.eventOccurrenceDate !== occurrence);

      const byItem = matching("event_item_id", event.itemId).find((meeting) => !other(meeting));
      if (byItem) return byItem;

      if (Number.isNaN(start) || !title) return undefined;
      return db
        .all("SELECT * FROM local_meetings WHERE started_at BETWEEN ? AND ?", [
          start - NEAR_MS,
          start + NEAR_MS,
        ])
        .map(toMeeting)
        .filter((meeting) => titled(meeting) && !other(meeting))
        .sort((a, b) => away(a) - away(b) || b.startedAt - a.startedAt)[0];
    },

    // Swaps in a new transcript, in the order given.
    replaceSegments(meetingId: string, segments: readonly NewSegment[]) {
      const at = now();
      db.transaction(() => insertSegments(meetingId, segments, at));
    },

    listSegments: (meetingId: string) =>
      db
        .all("SELECT * FROM local_meeting_segments WHERE meeting_id = ? ORDER BY segment_index", [
          meetingId,
        ])
        .map(toSegment),

    // The best matches first, up to 200; within one meeting, in the order they were said.
    searchTranscripts(query: string, meetingId?: string): TranscriptMatch[] {
      const match = ftsQuery(query);
      if (!match) return [];
      return db
        .all(
          `SELECT s.*, m.title AS meeting_title, m.started_at AS meeting_started_at
            FROM local_meeting_segments_fts
            JOIN local_meeting_segments s ON s.id = local_meeting_segments_fts.rowid
            JOIN local_meetings m ON m.id = s.meeting_id
            WHERE local_meeting_segments_fts MATCH ? ${meetingId === undefined ? "" : "AND s.meeting_id = ?"}
            ORDER BY ${meetingId === undefined ? "local_meeting_segments_fts.rank" : "s.segment_index"}
            LIMIT ${SEARCH_LIMIT}`,
          meetingId === undefined ? [match] : [match, meetingId],
        )
        .map((row) => ({
          meetingTitle: String(row.meeting_title),
          meetingStartedAt: Number(row.meeting_started_at),
          segment: toSegment(row),
        }));
    },

    saveNotes(notes: NewNotes): MeetingNotes {
      const at = now();
      return atomic(() => writeNotes(notes, at));
    },

    // Notes that `uuid` is the copy of `noteId` in an account, in place of any it had there.
    // Other accounts' copies stay as they are.
    setPublication({ id, meetingId }: MeetingNotes, accountId: string, uuid: string) {
      db.transaction(() => {
        db.run(
          `DELETE FROM local_meeting_publications
            WHERE note_id = ? AND account_id = ? AND status = 'published'`,
          [id, accountId],
        );
        db.run(
          `INSERT INTO local_meeting_publications
            (synced_note_uuid, account_id, note_id, meeting_id, status)
            VALUES (?, ?, ?, ?, 'published')`,
          [uuid, accountId, id, meetingId],
        );
      });
    },

    // Marks the copies of these notes in every account to be deleted; of all notes without one.
    unpublish(noteId?: string) {
      db.run(
        `UPDATE local_meeting_publications SET status = 'pending_delete'
          WHERE ${noteId === undefined ? "1" : "note_id = ?"}`,
        noteId === undefined ? [] : [noteId],
      );
    },

    // An account's copies, and those that may be its.
    listPublications: (accountId: string): Publication[] =>
      db
        .all("SELECT * FROM local_meeting_publications WHERE account_id IN (?, '')", [accountId])
        .map((row) => ({
          uuid: String(row.synced_note_uuid),
          noteId: String(row.note_id),
          accountId: text(row.account_id) || undefined,
          status: row.status as Publication["status"],
        })),

    // Notes whose a copy from before accounts were kept turned out to be.
    claimPublication(uuid: string, accountId: string) {
      db.run(
        `UPDATE OR IGNORE local_meeting_publications SET account_id = ?
          WHERE synced_note_uuid = ? AND account_id = ''`,
        [accountId, uuid],
      );
    },

    // Once a copy is deleted, or was never made.
    forgetPublication(uuid: string) {
      db.run("DELETE FROM local_meeting_publications WHERE synced_note_uuid = ?", [uuid]);
    },

    // The latest first, each with its copy in `accountId`.
    listNotes: (meetingId: string, accountId = ""): MeetingNotes[] =>
      db
        .all(
          `SELECT n.*,
              (SELECT synced_note_uuid FROM local_meeting_publications
                WHERE note_id = n.id AND account_id = ? AND status = 'published') AS copy,
              EXISTS (SELECT 1 FROM local_meeting_publications
                WHERE note_id = n.id AND account_id != ? AND status = 'published') AS elsewhere
            FROM local_meeting_notes n WHERE n.meeting_id = ? ORDER BY n.updated_at DESC`,
          [accountId, accountId, meetingId],
        )
        .map((row) => ({
          ...toNotes(row),
          ...(accountId && row.copy !== null && { syncedNoteUuid: String(row.copy) }),
          ...(row.elsewhere === 1 && { syncedElsewhere: true }),
        })),

    // Adds proposals. An idempotency key that is already there never makes a second one, or
    // brings back what was dismissed.
    addProposals(meetingId: string, proposals: readonly NewProposal[]) {
      const at = now();
      db.transaction(() => insertProposals(meetingId, proposals, at));
    },

    listProposals: proposalsOf,
    getProposal,

    updateProposal(id: string, title: string, payload: unknown) {
      db.run("UPDATE local_meeting_proposals SET title = ?, payload_json = ? WHERE id = ?", [
        title,
        JSON.stringify(payload ?? null),
        id,
      ]);
      return getProposal(id);
    },

    /**
     * Saves finished notes with what they propose, and ends their job: all or none. Offers
     * from before that the notes no longer make go, but nothing the user added, dismissed or
     * edited does, and none of those is offered again, even from a new transcript. False when
     * the meeting was deleted or the job stopped meanwhile.
     */
    commitSummary(
      { id, meetingId }: Pick<MeetingJob, "id" | "meetingId">,
      notes: NewNotes,
      proposals: readonly NewProposal[],
    ): boolean {
      const at = now();
      return atomic(() => {
        if (!getMeeting(meetingId) || getJob(id)?.status !== "running") return false;
        writeNotes(notes, at);
        const existing = proposalsOf(meetingId);
        const isOffer = ({ status, payload }: MeetingProposal) =>
          status === "pending" && !readProposalPayload(payload).edited;
        const settled = existing.filter((each) => !isOffer(each));
        const identities = new Set(settled.map((each) => proposalIdentity(each.idempotencyKey)));
        const fresh = proposals.filter(
          (each) => !identities.has(proposalIdentity(each.idempotencyKey)),
        );
        const kept = new Set(fresh.map((each) => each.idempotencyKey));
        for (const each of existing)
          if (isOffer(each) && !kept.has(each.idempotencyKey))
            db.run("DELETE FROM local_meeting_proposals WHERE id = ?", [each.id]);
        insertProposals(meetingId, fresh, at);
        endJob(id, at);
        return true;
      });
    },

    setProposalStatus(id: string, status: MeetingProposal["status"]) {
      db.run("UPDATE local_meeting_proposals SET status = ?, applied_at = ? WHERE id = ?", [
        status,
        status === "applied" ? now() : null,
        id,
      ]);
    },

    // Queues work on a meeting. One already queued or running stands for both.
    enqueueJob(meetingId: string, kind: MeetingJob["kind"], runAt?: number): MeetingJob {
      const at = now();
      return atomic(() => queueJob(meetingId, kind, runAt ?? at, at));
    },

    // Takes the job that has been due longest, marking it running; undefined when none is.
    nextDueJob(kind?: MeetingJob["kind"]): MeetingJob | undefined {
      const at = now();
      return atomic(() => {
        const due = db.all(
          `SELECT id FROM local_meeting_jobs
            WHERE status = 'queued' AND next_run_at <= ? ${kind === undefined ? "" : "AND kind = ?"}
            ORDER BY next_run_at, created_at, rowid LIMIT 1`,
          kind === undefined ? [at] : [at, kind],
        )[0];
        if (!due) return undefined;
        db.run(
          `UPDATE local_meeting_jobs
            SET status = 'running', attempts = attempts + 1, updated_at = ?
            WHERE id = ? AND status = 'queued'`,
          [at, String(due.id)],
        );
        return getJob(String(due.id));
      });
    },

    completeJob: (id: string) => endJob(id, now()),

    // Puts the job back for `retryAt`, or gives up on it without one.
    failJob: (id: string, error: string, retryAt?: number) => setFailed(id, error, retryAt, now()),

    // Puts back a job that was interrupted, as if it had never been taken.
    releaseJob(id: string) {
      db.run(
        `UPDATE local_meeting_jobs
          SET status = 'queued', attempts = MAX(attempts - 1, 0), updated_at = ?
          WHERE id = ? AND status = 'running'`,
        [now(), id],
      );
    },

    /**
     * Queues a transcription with `modelId`, starting now and with all its attempts; one
     * already waiting is changed to that. Undefined while one is running.
     */
    enqueueTranscription(meetingId: string, modelId: string): MeetingJob | undefined {
      const at = now();
      return atomic(() => {
        if (activeJob(meetingId, "transcribe")?.status === "running") return undefined;
        const { id } = queueJob(meetingId, "transcribe", at, at, modelId);
        db.run(
          `UPDATE local_meeting_jobs
            SET model_id = ?, next_run_at = ?, attempts = 0, updated_at = ? WHERE id = ?`,
          [modelId, at, at, id],
        );
        return getJob(id);
      });
    },

    /**
     * Queues notes with `options`, starting now and with all their attempts; ones already
     * waiting are changed to that. Undefined while some are being made.
     */
    enqueueSummary(meetingId: string, options: SummaryRequest): MeetingJob | undefined {
      const at = now();
      return atomic(() => {
        if (activeJob(meetingId, "summarize")?.status === "running") return undefined;
        const { id } = queueJob(meetingId, "summarize", at, at);
        db.run(
          `UPDATE local_meeting_jobs
            SET options_json = ?, next_run_at = ?, attempts = 0, last_error = NULL, updated_at = ?
            WHERE id = ?`,
          [JSON.stringify(options), at, at, id],
        );
        return getJob(id);
      });
    },

    // The jobs of `kind` waiting to run, the longest due first.
    listQueued: (kind: MeetingJob["kind"]) =>
      db
        .all(
          `SELECT * FROM local_meeting_jobs WHERE status = 'queued' AND kind = ?
            ORDER BY next_run_at, created_at, rowid`,
          [kind],
        )
        .map(toJob),

    setJobModel(id: string, modelId: string) {
      db.run("UPDATE local_meeting_jobs SET model_id = ? WHERE id = ?", [modelId, id]);
    },

    /**
     * Moves every transcription waiting for or using one of the models `from` to `to`, to
     * start afresh now, and takes back the agreement to upload those recordings. The caller
     * stops the one that is running, which puts it back in the queue.
     */
    moveTranscriptions(from: readonly string[], to: string) {
      const at = now();
      const models = from.map(() => "?").join(", ");
      const moved = `kind = 'transcribe' AND status IN ('queued', 'running')
        AND model_id IN (${models})`;
      db.transaction(() => {
        db.run(
          `UPDATE local_meetings SET original_model_id = ?
            WHERE id IN (SELECT meeting_id FROM local_meeting_jobs WHERE ${moved})`,
          [to, ...from],
        );
        db.run(
          `UPDATE local_meeting_jobs
            SET model_id = ?, next_run_at = ?, updated_at = ?,
              attempts = CASE status WHEN 'running' THEN 1 ELSE 0 END
            WHERE ${moved}`,
          [to, at, at, ...from],
        );
      });
    },

    /**
     * Saves a finished transcript, ends its job and, for `deleteAudio`, queues the audio's
     * deletion: all or none, so audio only ever goes once its transcript is safe. One with
     * nothing in it leaves the transcript there was. False when the meeting was deleted
     * meanwhile.
     */
    commitTranscript(
      job: Pick<MeetingJob, "id" | "meetingId">,
      segments: readonly NewSegment[],
      deleteAudio: boolean,
    ): boolean {
      const { id, meetingId } = job;
      const at = now();
      return atomic(() => {
        if (!getMeeting(meetingId) || getJob(id)?.status !== "running") return false;
        if (segments.length > 0) insertSegments(meetingId, segments, at);
        endJob(id, at);
        updateFields(meetingId, { status: "recorded" }, at);
        if (deleteAudio) queueCleanup(meetingId, at, at);
        return true;
      });
    },

    // Gives up on a transcription, with its audio to be cleaned up at `cleanupAt` if given.
    failTranscript(
      job: Pick<MeetingJob, "id" | "meetingId">,
      error: string,
      cleanupAt: number | undefined,
    ) {
      const at = now();
      db.transaction(() => {
        if (!getJob(job.id)) return;
        setFailed(job.id, error, undefined, at);
        if (cleanupAt !== undefined) queueCleanup(job.meetingId, cleanupAt, at);
      });
    },

    // Notes that a meeting's audio is gone, and ends the job that deleted it.
    completeCleanup({ id, meetingId }: Pick<MeetingJob, "id" | "meetingId">) {
      const at = now();
      db.transaction(() => {
        updateFields(meetingId, { audioDeletedAt: at }, at);
        endJob(id, at);
      });
    },

    // Has a recording's audio deleted now, starting with all its attempts.
    enqueueCleanup(meetingId: string) {
      const at = now();
      db.transaction(() => queueCleanup(meetingId, at, at));
    },

    // The recordings whose last job of `kind` failed, newest first. Without their audio there is
    // nothing to be done about any but notes, which need only the transcript.
    listFailed: (kind: MeetingJob["kind"]) =>
      db
        .all(
          `SELECT m.id, m.title, m.started_at, m.original_model_id, j.last_error
            FROM local_meetings m
            JOIN local_meeting_jobs j ON j.rowid = (
              SELECT rowid FROM local_meeting_jobs
                WHERE meeting_id = m.id AND kind = ?
                ORDER BY created_at DESC, rowid DESC LIMIT 1
            )
            WHERE j.status = 'failed' ${kind === "summarize" ? "" : "AND m.audio_deleted_at IS NULL"}
            ORDER BY m.started_at DESC`,
          [kind],
        )
        .map((row) => ({
          meetingId: String(row.id),
          title: String(row.title),
          startedAt: Number(row.started_at),
          error: String(row.last_error ?? ""),
          originalModelId: text(row.original_model_id),
        })),

    listJobs: (meetingId: string) =>
      db
        .all("SELECT * FROM local_meeting_jobs WHERE meeting_id = ? ORDER BY created_at, rowid", [
          meetingId,
        ])
        .map(toJob),
  };
}
