import type { SyncedRow, SyncedTable } from "@cal/backend/sync";
import type { DayKey, Task } from "@cal/domain";
import type { Interval, PlanInput, Risk, Unplaced } from "@cal/scheduler";

/*
 * What an assistant (or any other caller) can ask Cal to change, and the proposal those
 * requests compile to. Everything here is plain JSON, so it can cross MCP, Convex and
 * Electron IPC unchanged.
 *
 * What belongs here and what doesn't:
 * - `@cal/intents` checks requests, compiles them, and records what the result depends on
 *   (`preconditions`, `collectionPreconditions`). It is pure: it keeps nothing between
 *   calls, so it can't know whether a proposal was shown, applied or has grown old.
 * - `@cal/app-core`'s `applyProposal` enforces that: preconditions, one use per proposal,
 *   `requiresLocalFinalization`, all or nothing, one undo step.
 * - The MCP server (`@cal/mcp-server`) owns the rest of a proposal's life: storing it, moving
 *   `status` along, expiring it (nothing here reads `createdAt` or sets "expired"), giving
 *   assistants an opaque handle instead of the proposal itself, checking `requiredScopes`
 *   against the token, and making repeated requests idempotent across processes.
 */

// How much of the user's calendar the compiler could see: every calendar, some of them,
// or only Cal's own blocks (the server never has device calendar events).
export type CoverageLevel = "full" | "partial" | "cal_only";

export interface CalendarCoverage {
  level: CoverageLevel;
  // Names of calendars that couldn't be read, when known.
  missing?: string[];
}

export type McpScope =
  | "tasks:read"
  | "habits:read"
  | "schedule:read"
  | "proposals:create"
  | "tasks:write"
  | "habits:write"
  | "schedule:write"
  // Meeting summaries, and separately what was said word for word. No intent needs either.
  | "meetings:read"
  | "meetings:transcripts:read";

interface TaskFields {
  notes?: string;
  // The day for `when` "date" or "evening". On its own it means "date".
  whenDate?: DayKey;
  deadline?: DayKey;
  estimateMin?: number;
  // 1 (highest) to 4.
  priority?: number;
  // A project takes a to-do out of its area, and an area out of its project.
  projectUuid?: string;
  areaUuid?: string;
  tags?: string[];
  reminderAt?: string;
  // RFC 5545 rule body, e.g. "FREQ=WEEKLY;BYDAY=MO".
  recurrenceRule?: string;
  recurrenceMode?: NonNullable<Task["recurrence_mode"]>;
}

// Leaving a field out keeps the to-do's value (or what the natural text says). `null`
// says it is empty: an update clears it, and a new to-do ignores the text's.
type ClearableFields = { [K in keyof TaskFields]?: TaskFields[K] | null };

/**
 * One requested change. A `tempId` names a record made by an earlier intent in the same
 * list; later intents can use it anywhere they take a uuid. Instants are ISO 8601; one
 * without an offset is read in the plan's time zone.
 */
export type Intent =
  | ({
      kind: "create_task";
      tempId?: string;
      // Quick Entry text, e.g. "Call Sam tomorrow 3pm ~30m". Fields given here win over
      // what the text says.
      naturalText?: string;
      title?: string;
      when?: Task["when"];
    } & ClearableFields)
  | ({
      kind: "update_task";
      taskUuid: string;
      title?: string;
      when?: Task["when"];
    } & ClearableFields)
  // `done: false` reopens it.
  | { kind: "complete_task"; taskUuid: string; done?: boolean }
  // Also deletes its time blocks.
  | { kind: "delete_task"; taskUuid: string }
  | {
      kind: "schedule_plan";
      // The to-dos to place: these, or everything in Today, or every open to-do (except
      // Someday) with work not yet on the calendar. `taskUuids` wins over `scope`.
      // "unscheduled" only adds time: blocks already on the calendar never move or go.
      taskUuids?: string[];
      scope?: "today" | "unscheduled";
      // Days to plan, from today. Default: 1 for `scope: "today"`, else 7.
      horizonDays?: number;
      earliestStart?: string;
      latestEnd?: string;
      frozenMin?: number;
      // Whether blocks the user placed by hand stay put (default true). Pinned and done
      // blocks always do.
      protectManualBlocks?: boolean;
      timeZone?: string;
    }
  // Without `end` the block keeps its length.
  | { kind: "move_block"; blockUuid: string; start: string; end?: string }
  | { kind: "delete_block"; blockUuid: string }
  // Replaces the day's value (default 1); 0 unchecks it.
  | { kind: "log_habit"; habitUuid: string; date: DayKey; value?: number }
  // Both dates are inclusive. No `habitUuids` pauses every habit.
  | { kind: "pause_habit"; habitUuids?: string[]; start: DayKey; end: DayKey; label?: string }
  | { kind: "resume_habits"; today: DayKey; habitUuid?: string }
  | {
      kind: "create_project";
      tempId?: string;
      title: string;
      notes?: string;
      areaUuid?: string;
      deadline?: DayKey;
    }
  | { kind: "create_area"; tempId?: string; title: string };

// Field values as stored. In an update, `null` means the field is empty.
export type RecordFields = Record<string, string | number | null>;

interface ChangeBase {
  table: SyncedTable;
  uuid: string;
  // One line for a person reviewing it.
  summary: string;
  // Why the scheduler chose this time.
  reason?: string;
}

/**
 * One record's change, at most one per record. An insert carries the new record, a
 * remove the old one, and an update only the fields that differ.
 */
export type ProposedChange = ChangeBase &
  (
    | { kind: "insert"; after: RecordFields }
    | { kind: "update"; before: RecordFields; after: RecordFields }
    | { kind: "remove"; before: RecordFields }
  );

// What a record was when the proposal was made, for each one it changes or was worked out
// from (a new block's to-do, say); nulls for a record that didn't exist. `updated_at` alone
// isn't enough: sync merges field by field, so a record can change and keep its stamp.
export interface RecordPrecondition {
  table: SyncedTable;
  uuid: string;
  expectedUpdatedAt: number | null;
  // See `fingerprint`.
  expectedFingerprint: string | null;
}

/**
 * Rows that must be exactly the same set as when the proposal was made: none added,
 * edited or gone. It catches what a record's own precondition can't, such as a new block
 * in the time just planned, or one added to a to-do about to be deleted. See
 * `inCollection` for which rows it covers.
 */
export interface CollectionPrecondition {
  table: IntentTable;
  // Only rows with these field values.
  where?: Record<string, string>;
  // Only time blocks overlapping this span, in epoch milliseconds.
  window?: Interval;
  expected: { uuid: string; updatedAt: number; fingerprint: string }[];
}

export type ProposalStatus = "pending" | "applied" | "rejected" | "stale" | "expired";

// Who asked: Cal itself, or an assistant on this device or through the server.
export type ProposalOrigin = "app" | "local_mcp" | "remote_mcp";

export interface Proposal {
  // Good for one use: applying it again is refused, even after undo. See `recompileProposal`.
  id: string;
  // Names the undo step.
  label: string;
  status: ProposalStatus;
  origin: ProposalOrigin;
  createdAt: number;
  coverage: CalendarCoverage;
  // The request, kept so a device can compile it again against its own calendars.
  intents: Intent[];
  // In a safe order to apply: new parents before their children, removed ones after.
  changes: ProposedChange[];
  // All of these must hold before anything is written.
  preconditions: RecordPrecondition[];
  collectionPreconditions: CollectionPrecondition[];
  // The write scopes a caller needs for `changes`.
  requiredScopes: McpScope[];
  // Block times were chosen without seeing all of the user's events, whoever asked. A
  // device that can see them should compile `intents` again; `applyProposal` refuses this
  // proposal unless the caller accepts the possible clashes.
  requiresLocalFinalization: boolean;
  summary: string[];
  // Work `schedule_plan` couldn't fit, by task uuid, and deadlines at risk.
  unplaced: Unplaced[];
  risks: Risk[];
}

// The tables an intent can change. Meeting summaries are written only by the user's own click.
export type IntentTable = Exclude<SyncedTable, "settings" | "meeting_notes">;

// The user's records, whole tables. Never modified by the compiler.
export type CalSnapshot = { readonly [T in IntentTable]: readonly SyncedRow<T>[] };

export interface CompileContext {
  now: Date;
  // The user's IANA zone. Days, clock times and working hours are read in it.
  timeZone: string;
  origin: ProposalOrigin;
  coverage: CalendarCoverage;
  // Calendar events to plan around, in epoch milliseconds.
  externalBusy?: readonly Interval[];
  // Default: 9:00 to 18:00, Monday to Friday.
  workingHours?: PlanInput["workingHours"];
  // 0 = Sunday, 1 = Monday (default), for "next week" in natural text.
  weekStartsOn?: number;
  // Undo label; by default named after the intent.
  label?: string;
  newId?: () => string;
}
