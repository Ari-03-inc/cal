import type { DayKey } from "@cal/domain";
import type {
  CalendarCoverage,
  CalSnapshot,
  CompileContext,
  McpScope,
  Proposal,
  ProposalOrigin,
  ProposalStatus,
} from "@cal/intents";
import type { Interval } from "@cal/scheduler";

/*
 * What a host (Convex, or Cal on the Mac) supplies to the MCP server. A backend belongs to
 * one user: everything it returns or stores is that user's, and nothing here carries an
 * owner id. Plain JSON throughout, so it can cross IPC or a Convex mutation unchanged.
 */

export interface CalSettings {
  // The user's IANA zone.
  timeZone: string;
  // 0 = Sunday, 1 = Monday (default).
  weekStartsOn?: number;
  // Default: 9:00 to 18:00, Monday to Friday.
  workingHours?: CompileContext["workingHours"];
}

export interface CalendarEvent {
  id?: string;
  // Left out where only busy times are known.
  title?: string;
  calendar?: string;
  // ISO 8601 with offset.
  start: string;
  end: string;
  allDay?: boolean;
  // Whether it takes up time the scheduler must avoid.
  busy: boolean;
}

export interface CalendarView {
  coverage: CalendarCoverage;
  events: readonly CalendarEvent[];
}

export interface DiffEntry {
  action: "added" | "moved" | "changed" | "removed";
  kind: "area" | "project" | "to-do" | "block" | "habit" | "habit log" | "pause" | "other";
  title: string;
  summary: string;
  // Why the scheduler chose this time.
  reason?: string;
  // The day to show it under, when it has one.
  day?: DayKey;
  // A block's times, ISO 8601 with offset; `from` is where a moved one was.
  start?: string;
  end?: string;
  from?: { start: string; end: string };
  // Other fields, in words, e.g. "Deadline: 2026-10-30 → 2026-11-02".
  details?: string[];
}

/** A proposal as callers see it: nothing about how it will be checked or stored. */
export interface ProposalView {
  proposalId: string;
  label: string;
  status: ProposalStatus;
  createdAt: string;
  expiresAt: string;
  // The one zone every time and day here is in: the plan's own, or else the user's.
  reviewTimeZone: string;
  coverage: CalendarCoverage;
  summary: string[];
  diff: DiffEntry[];
  // Deadlines with less free time than work.
  risks: { deadline: DayKey; workMin: number; freeMin: number; titles: string[] }[];
  // Work that didn't fit.
  unplaced: { title: string; remainingMin: number; reason: string }[];
  requiredScopes: McpScope[];
  requiresLocalFinalization: boolean;
  // Opens it in Cal on the Mac, which can see every calendar.
  deepLink?: string;
}

/** A diff entry in full, and what a caller must be allowed to read to see all of it. */
export interface StoredDiffEntry extends DiffEntry {
  reads: McpScope[];
}

export interface StoredProposal {
  // `proposal.id` is the handle callers get, `prop_…`. The backend keeps `proposal.status`.
  proposal: Proposal;
  // Everything it shows. What a caller gets of it depends on their scopes: see `viewOf`.
  view: Omit<ProposalView, "status" | "summary" | "diff"> & {
    // The lines that aren't about one entry of `diff`.
    notes: string[];
    diff: StoredDiffEntry[];
  };
  // Epoch ms.
  expiresAt: number;
  idempotencyKey?: string;
  // Tells a retry apart from another request reusing its key.
  requestHash: string;
  applied?: { at: number; idempotencyKey?: string };
  // Busy times (epoch ms) its blocks overlapped from the start, e.g. where the user asked for
  // just that time. Any other found when it is applied is new. See `clashesOf`. Only ever on the
  // user's own Mac: a remote backend must not keep them.
  clashes?: Interval[];
}

export interface CommitRequest {
  proposalId: string;
  // The user was told that some calendars weren't visible, and agreed.
  allowPartialCoverage?: boolean;
  idempotencyKey?: string;
}

export type CommitOutcome =
  | { status: "applied"; appliedAt: number }
  | {
      status:
        | "not_found"
        | "already_applied"
        // The user is applying it on a Mac right now, or has.
        | "already_claimed"
        | "expired"
        | "rejected"
        | "stale"
        | "local_finalization_required";
    };

export type EventSpan = "this" | "future" | "all";

export interface CalendarEventFields {
  title: string;
  // ISO 8601 with offset. All-day events run from one midnight to another.
  start: string;
  end: string;
  allDay: boolean;
  calendarId?: string;
  location?: string;
  notes?: string;
}

export type CalendarEventChange =
  | { action: "create"; event: CalendarEventFields }
  | { action: "update"; eventId: string; span: EventSpan; event: Partial<CalendarEventFields> }
  | { action: "delete"; eventId: string; span: EventSpan };

export interface MeetingInfo {
  id: string;
  title: string;
  // Epoch ms.
  startedAt: number;
  durationMs?: number;
}

export interface TranscriptSegment {
  speaker: "you" | "remote";
  startMs: number;
  endMs: number;
  text: string;
}

/** Meeting summaries, off unless the user turned them on for assistants. */
export interface MeetingsBackend {
  enabled: boolean;
  // Raw transcripts, a separate choice. Never offered by a remote backend, whatever this says.
  allowTranscripts: boolean;
  // Newest first. `summary` is Markdown; the server shortens it.
  listNotes(limit: number): Promise<readonly (MeetingInfo & { summary: string })[]>;
  // `structured` is unchecked: the server copies only the summary's own fields out of it.
  getNotes(
    meetingId: string,
  ): Promise<(MeetingInfo & { markdown: string; structured?: unknown }) | undefined>;
  // Matches in titles and summaries.
  searchNotes(
    query: string,
    limit: number,
  ): Promise<readonly (MeetingInfo & { excerpt: string })[]>;
  getTranscript?(
    meetingId: string,
    page: { offset: number; limit: number },
  ): Promise<(MeetingInfo & { total: number; segments: readonly TranscriptSegment[] }) | undefined>;
  searchTranscripts?(
    query: string,
    limit: number,
  ): Promise<readonly (MeetingInfo & { segment: TranscriptSegment })[]>;
}

export interface CalMcpBackend {
  readonly origin: Extract<ProposalOrigin, "local_mcp" | "remote_mcp">;
  settings(): Promise<CalSettings>;
  snapshot(): Promise<CalSnapshot>;
  // Calendar events overlapping `range` (epoch ms), and how much of the calendar that is.
  calendar(range: Interval): Promise<CalendarView>;

  /**
   * Stores a new proposal and returns it. If its `idempotencyKey` already names one that
   * `isReusable`, returns that one instead and stores nothing; decide in one transaction.
   */
  saveProposal(proposal: StoredProposal): Promise<StoredProposal>;
  getProposal(proposalId: string): Promise<StoredProposal | undefined>;
  getProposalByKey(idempotencyKey: string): Promise<StoredProposal | undefined>;
  /**
   * In one transaction: load the proposal, return `commitVerdict` if it gives one, check the
   * preconditions (when they fail, mark it stale and write nothing else), make all of its
   * changes, and record `applied`.
   */
  commitProposal(request: CommitRequest): Promise<CommitOutcome>;

  // Only where device calendars can be written, i.e. on the Mac. Ignored on a remote backend.
  manageCalendarEvent?(change: CalendarEventChange): Promise<{ eventId: string }>;
  readonly meetings?: MeetingsBackend;
}
