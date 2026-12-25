import { toZonedDayKey, toZonedOffsetIso } from "@cal/domain";
import {
  type CalSnapshot,
  compileIntents,
  type Intent,
  IntentError,
  type McpScope,
  type Proposal,
  type ProposedChange,
  type RecordFields,
} from "@cal/intents";
import type { Interval } from "@cal/scheduler";
import { readCalendar } from "./calendar";
import type { Session } from "./dispatch";
import { ToolError } from "./errors";
import { sha256Hex } from "./protocol";
import type {
  CalendarEvent,
  CommitOutcome,
  CommitRequest,
  DiffEntry,
  ProposalView,
  StoredDiffEntry,
  StoredProposal,
} from "./types";
import { blockReads, HIDDEN_TITLE } from "./views";

/*
 * A proposal's life outside the compiler: stored under an opaque handle, good for fifteen
 * minutes and one use. The rules a backend must apply inside its own transaction are the
 * pure functions here, so Convex and the Mac can't come to differ on them.
 */

export const PROPOSAL_TTL_MS = 15 * 60_000;
const DAY_MS = 86_400_000;

const isExpired = ({ proposal, expiresAt }: StoredProposal, now: number) =>
  proposal.status === "expired" || (proposal.status === "pending" && now >= expiresAt);

/** Whether a retry with this proposal's idempotency key gets it back, rather than a new one. */
export const isReusable = (stored: StoredProposal, now: number) =>
  stored.proposal.status === "applied" ||
  (stored.proposal.status === "pending" && !isExpired(stored, now));

/**
 * The answer to a commit when it is already decided without looking at the user's records;
 * undefined when the proposal may be applied if its preconditions hold.
 */
export function commitVerdict(
  stored: StoredProposal | undefined,
  { allowPartialCoverage, idempotencyKey }: CommitRequest,
  now: number,
): CommitOutcome | undefined {
  if (!stored) return { status: "not_found" };
  const { proposal, applied } = stored;
  if (applied || proposal.status === "applied")
    return applied && idempotencyKey !== undefined && applied.idempotencyKey === idempotencyKey
      ? { status: "applied", appliedAt: applied.at }
      : { status: "already_applied" };
  if (isExpired(stored, now)) return { status: "expired" };
  if (proposal.status === "rejected" || proposal.status === "stale")
    return { status: proposal.status };
  if (proposal.requiresLocalFinalization && !allowPartialCoverage)
    return { status: "local_finalization_required" };
  return undefined;
}

/** When the blocks that a proposal adds, moves or resizes would be. `blockOf` finds one as it is. */
export function chosenTimes(
  { changes }: Pick<Proposal, "changes">,
  blockOf: (uuid: string) => { start_at: string; end_at: string } | undefined,
): Interval[] {
  return changes.flatMap((change) => {
    if (change.table !== "time_blocks" || change.kind === "remove") return [];
    const { start_at, end_at } = change.after;
    if (start_at === undefined && end_at === undefined) return [];
    // An update lists only what differs.
    const old = change.kind === "update" ? blockOf(change.uuid) : undefined;
    const start = Date.parse(String(start_at ?? old?.start_at));
    const end = Date.parse(String(end_at ?? old?.end_at));
    return end > start ? [{ start, end }] : [];
  });
}

/** From the first start to the last end of `times`, which can't be empty. */
export const spanOf = (times: readonly Interval[]): Interval => ({
  start: Math.min(...times.map(({ start }) => start)),
  end: Math.max(...times.map(({ end }) => end)),
});

/** The busy times among `events` that overlap any of `times`. */
export const clashesOf = (
  times: readonly Interval[],
  events: readonly Pick<CalendarEvent, "start" | "end" | "busy">[],
): Interval[] =>
  events
    .filter(({ busy }) => busy)
    .map(({ start, end }) => ({ start: Date.parse(start), end: Date.parse(end) }))
    .filter((busy) => times.some(({ start, end }) => busy.start < end && start < busy.end));

/** Whether `stored` was proposed in full view of `clash`. */
export const isKnownClash = ({ clashes = [] }: StoredProposal, clash: Interval) =>
  clashes.some(({ start, end }) => start === clash.start && end === clash.end);

const VERBS = { added: "Schedule", moved: "Move", changed: "Change", removed: "Remove" };

// A block's change in one line, in the zone its times are given in.
function blockSummary({ action, start, end, from }: DiffEntry, name: string) {
  const at = (times: { start?: string; end?: string }) => {
    const startPart = times.start?.slice(0, 16).replace("T", " ") ?? "";
    const sameDay = times.start?.slice(0, 10) === times.end?.slice(0, 10);
    const endPart = sameDay
      ? (times.end?.slice(11, 16) ?? "")
      : (times.end?.slice(0, 16).replace("T", " ") ?? "");
    return `${startPart}-${endPart}`;
  };
  const when = from ? `from ${at(from)} to ${at({ start, end })}` : at({ start, end });
  return `${VERBS[action]} ${name} ${when}`;
}

// An entry as a caller without all of its `reads` may see it: that time is taken, not by what.
function entryFor({ reads, ...entry }: StoredDiffEntry, { can }: Session): DiffEntry {
  if (reads.every(can)) return entry;
  const { action, kind, day, start, end, from } = entry;
  const summary = kind === "block" ? blockSummary(entry, "a block") : "Something private";
  return { action, kind, title: HIDDEN_TITLE, summary, day, start, end, from };
}

/**
 * A proposal as this caller may see it. Every answer that shows one goes through here,
 * whether it was just made, asked for again with its key, or read as a resource.
 */
export function viewOf(stored: StoredProposal, session: Session): ProposalView {
  const { notes, diff, coverage, risks, unplaced, ...view } = stored.view;
  const { backend, can, now } = session;
  // How much of the calendar a caller may not read was seen. A remote one isn't even told
  // whether the user shares busy times.
  const level = backend.origin === "remote_mcp" ? "cal_only" : coverage.level;
  const entries = diff.map((entry) => entryFor(entry, session));
  return {
    ...view,
    status: isExpired(stored, now.getTime()) ? "expired" : stored.proposal.status,
    // The rest are the names of the user's calendars.
    coverage: can("schedule:read") ? coverage : { level },
    summary: [...new Set(entries.map((entry) => entry.summary)), ...notes],
    diff: entries,
    risks,
    unplaced,
  };
}

const deepLinkOf = (proposalId: string) => `dev.aritra.cal://proposal/${proposalId}`;

// What a preview of each request shows of the user's existing records.
const PREVIEW_SCOPES: Record<Intent["kind"], readonly McpScope[]> = {
  create_task: ["tasks:read"],
  update_task: ["tasks:read"],
  complete_task: ["tasks:read"],
  delete_task: ["tasks:read", "schedule:read"],
  // Names the to-dos it places, and those it can't.
  schedule_plan: ["schedule:read", "tasks:read"],
  move_block: ["schedule:read"],
  delete_block: ["schedule:read"],
  log_habit: ["habits:read"],
  pause_habit: ["habits:read"],
  resume_habits: ["habits:read"],
  create_project: ["tasks:read"],
  create_area: ["tasks:read"],
};

// Blocks of to-dos and habits the caller may not read are shown without their names, since
// whose a block is isn't known from the request.
export const previewScopes = (intents: readonly Intent[]) => [
  ...new Set(intents.flatMap(({ kind }) => PREVIEW_SCOPES[kind])),
];

const KINDS: Partial<Record<ProposedChange["table"], DiffEntry["kind"]>> = {
  areas: "area",
  projects: "project",
  tasks: "to-do",
  time_blocks: "block",
  habits: "habit",
  habit_entries: "habit log",
  habit_pauses: "pause",
};

// The fields worth a reviewer's attention; titles, times and check-offs show elsewhere.
const DETAILS: Record<string, string> = {
  title: "Title",
  notes: "Notes",
  when: "When",
  when_date: "Day",
  deadline: "Deadline",
  estimate_min: "Estimate (min)",
  priority: "Priority",
  project_uuid: "Project",
  area_uuid: "Area",
  tags: "Tags",
  reminder_at: "Reminder",
  recurrence_rule: "Repeats",
  recurrence_mode: "Repeat mode",
  end_date: "Until",
  label: "Label",
};

const text = (value: string | number | null | undefined) =>
  typeof value === "string" ? value : undefined;
const shorten = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;

type TitleTable = "areas" | "projects" | "tasks" | "habits";
type TitleMaps = Record<TitleTable, Map<string, string>>;

const FIELD_TABLE: Record<string, TitleTable> = {
  area_uuid: "areas",
  project_uuid: "projects",
  task_uuid: "tasks",
  habit_uuid: "habits",
};

const isTitleTable = (table: string): table is TitleTable =>
  table === "areas" || table === "projects" || table === "tasks" || table === "habits";

// The title of every record a change can name, keyed separately per table so matching UUIDs
// across tables can never cross scope boundaries.
function titlesOf(
  { changes }: Proposal,
  { areas, projects, tasks, habits }: CalSnapshot,
): TitleMaps {
  const maps: TitleMaps = {
    areas: new Map(areas.map(({ uuid, title }) => [uuid, title])),
    projects: new Map(projects.map(({ uuid, title }) => [uuid, title])),
    tasks: new Map(tasks.map(({ uuid, title }) => [uuid, title])),
    habits: new Map(habits.map(({ uuid, title }) => [uuid, title])),
  };
  for (const change of changes) {
    const title = change.kind === "remove" ? undefined : text(change.after.title);
    if (title && isTitleTable(change.table)) maps[change.table].set(change.uuid, title);
  }
  return maps;
}

function diffOf(
  { changes }: Proposal,
  snapshot: CalSnapshot,
  titles: TitleMaps,
  zone: string,
): StoredDiffEntry[] {
  const nameOf = (table: TitleTable, uuid: string | undefined) =>
    uuid ? titles[table].get(uuid) : undefined;
  // Stored times keep the offset they were made with, which can differ from block to block.
  const inZone = (time: string) => toZonedOffsetIso(new Date(time), zone);
  const show = (field: string, value: string | number | null | undefined) => {
    if (value === null || value === undefined) return "none";
    if (field === "reminder_at" && !Number.isNaN(Date.parse(String(value))))
      return inZone(String(value));
    const table = FIELD_TABLE[field];
    const named = table ? nameOf(table, String(value)) : undefined;
    return shorten(named ?? String(value), 200);
  };

  return changes.map((change): StoredDiffEntry => {
    const { table, uuid, summary, reason } = change;
    const kind = KINDS[table] ?? "other";
    const before: RecordFields = change.kind === "insert" ? {} : change.before;
    const after: RecordFields = change.kind === "remove" ? {} : change.after;
    const base = { kind, summary, ...(reason && { reason }) };
    if (table === "time_blocks") {
      // An update lists only what differs, and a resize only one end.
      const old = snapshot.time_blocks.find((block) => block.uuid === uuid);
      const owners = {
        task_uuid: text(after.task_uuid) ?? old?.task_uuid,
        habit_uuid: text(after.habit_uuid) ?? old?.habit_uuid,
      };
      const title =
        (owners.task_uuid
          ? nameOf("tasks", owners.task_uuid)
          : owners.habit_uuid
            ? nameOf("habits", owners.habit_uuid)
            : undefined) ?? "Untitled";
      const startAt = text(after.start_at) ?? old?.start_at;
      const endAt = text(after.end_at) ?? old?.end_at;
      const start = startAt && inZone(startAt);
      const end = endAt && inZone(endAt);
      const moved = "start_at" in after || "end_at" in after;
      const entry: DiffEntry = {
        action:
          change.kind === "insert"
            ? "added"
            : change.kind === "remove"
              ? "removed"
              : moved
                ? "moved"
                : "changed",
        ...base,
        title,
        day: startAt && toZonedDayKey(Date.parse(startAt), zone),
        start,
        end,
        ...(change.kind === "update" &&
          moved &&
          old && { from: { start: inZone(old.start_at), end: inZone(old.end_at) } }),
      };
      // The compiler's own line may give times in another zone.
      return {
        ...entry,
        summary: blockSummary(entry, `"${title}"`),
        reads: blockReads(owners),
      };
    }
    const details = Object.entries(DETAILS).flatMap(([field, name]) => {
      if (change.kind === "remove" || !(field in after)) return [];
      if (change.kind === "insert" && (field === "title" || after[field] === null)) return [];
      const next = show(field, after[field]);
      return [
        change.kind === "insert"
          ? `${name}: ${next}`
          : `${name}: ${show(field, before[field])} → ${next}`,
      ];
    });
    const title =
      (isTitleTable(table) ? nameOf(table, uuid) : undefined) ??
      nameOf("habits", text(after.habit_uuid) ?? text(before.habit_uuid)) ??
      (table === "habit_pauses" ? "All habits" : "Untitled");
    return {
      action: change.kind === "insert" ? "added" : change.kind === "remove" ? "removed" : "changed",
      ...base,
      title,
      day:
        text(after.when_date) ??
        text(after.date) ??
        text(before.date) ??
        text(after.start_date) ??
        text(before.start_date),
      ...(details.length && { details }),
      reads: [table.startsWith("habit") ? "habits:read" : "tasks:read"],
    };
  });
}

// The zone a proposal is reviewed in: the one its plan asked for, or else the user's. Plans
// that ask for different ones share no zone but the user's.
function reviewZone(intents: readonly Intent[], userZone: string) {
  const [zone, ...others] = new Set(
    intents.flatMap((intent) => (intent.kind === "schedule_plan" ? (intent.timeZone ?? []) : [])),
  );
  return zone === undefined || others.length > 0 ? userZone : zone;
}

/** Works out what `intents` would change now. Writes nothing. */
async function compile(intents: readonly Intent[], session: Session): Promise<StoredProposal> {
  const { backend, now, newId } = session;
  const days = intents.map((intent) =>
    intent.kind === "schedule_plan" ? (intent.horizonDays ?? 7) : 7,
  );
  const start = now.getTime();
  // Two days over, since the last day ends later in some zones than in others.
  const range = { start, end: start + (Math.max(...days) + 2) * DAY_MS };
  const [settings, snapshot, calendar] = await Promise.all([
    backend.settings(),
    backend.snapshot(),
    readCalendar(backend, range),
  ]);
  const compiled = compileIntents(snapshot, intents, {
    now,
    timeZone: settings.timeZone,
    origin: backend.origin,
    coverage: calendar.coverage,
    externalBusy: calendar.events
      .filter((event) => event.busy)
      .map((event) => ({ start: Date.parse(event.start), end: Date.parse(event.end) })),
    workingHours: settings.workingHours,
    weekStartsOn: settings.weekStartsOn,
    newId,
  });
  const proposal: Proposal = { ...compiled, id: `prop_${newId().replaceAll("-", "")}` };
  const { requiresLocalFinalization } = proposal;
  const times = chosenTimes(proposal, (uuid) =>
    snapshot.time_blocks.find((block) => block.uuid === uuid),
  );
  // Only the Mac looks at these again, when it commits. Kept anywhere else, they would be busy
  // times that outlive the ones the user shares.
  const clashes: Interval[] = [];
  if (backend.origin === "local_mcp") {
    // A block can be put on any day, seen or not.
    const unseen = times.filter((time) => time.start < range.start || time.end > range.end);
    const further = unseen.length > 0 ? await readCalendar(backend, spanOf(unseen)) : undefined;
    clashes.push(...clashesOf(times, [...calendar.events, ...(further?.events ?? [])]));
  }
  const titles = titlesOf(proposal, snapshot);
  const titleOf = (uuid: string) => titles.tasks.get(uuid) ?? "Untitled";
  const reviewTimeZone = reviewZone(intents, settings.timeZone);
  // The compiler lists its changes first, then what it has to say about the whole.
  const changeLines = new Set(proposal.changes.map((change) => change.summary)).size;
  const expiresAt = start + PROPOSAL_TTL_MS;
  const iso = (ms: number) => toZonedOffsetIso(new Date(ms), reviewTimeZone);
  return {
    proposal,
    expiresAt,
    requestHash: "",
    ...(clashes.length > 0 && { clashes }),
    view: {
      proposalId: proposal.id,
      label: proposal.label,
      createdAt: iso(start),
      expiresAt: iso(expiresAt),
      reviewTimeZone,
      coverage: proposal.coverage,
      notes: proposal.summary.slice(changeLines),
      diff: diffOf(proposal, snapshot, titles, reviewTimeZone),
      risks: proposal.risks.map(({ deadline, workMin, freeMin, ids }) => ({
        deadline,
        workMin,
        freeMin: Math.floor(freeMin),
        titles: ids.map(titleOf),
      })),
      unplaced: proposal.unplaced.map(({ id, remainingMin, reason }) => ({
        title: titleOf(id),
        remainingMin,
        reason,
      })),
      requiredScopes: proposal.requiredScopes,
      requiresLocalFinalization,
      // One made on the Mac has seen all that Cal there can show, so opening it changes nothing.
      ...(requiresLocalFinalization &&
        backend.origin === "remote_mcp" && { deepLink: deepLinkOf(proposal.id) }),
    },
  };
}

/**
 * Compiles and stores a proposal, or finds the one an earlier try with the same
 * idempotency key made. `request` is everything that makes two tries the same. With
 * `requireWriteScopes`, a caller who couldn't commit it is refused before it is stored.
 */
export async function propose(
  session: Session,
  {
    intents,
    request,
    key,
    requireWriteScopes = false,
  }: {
    intents: readonly Intent[];
    request: unknown;
    key?: string;
    requireWriteScopes?: boolean;
  },
): Promise<StoredProposal> {
  const { backend, now } = session;
  const requestHash = await sha256Hex(JSON.stringify(request));
  const same = (stored: StoredProposal) => {
    if (stored.requestHash !== requestHash)
      throw new ToolError(
        "IDEMPOTENCY_KEY_REUSED",
        "This idempotencyKey was used for a different request. Use a new one.",
      );
    return stored;
  };
  const checkScopes = ({ proposal }: StoredProposal) => {
    if (requireWriteScopes) session.need(proposal.requiredScopes);
  };
  // Looked up first: once applied, the same request may no longer compile.
  const earlier = key === undefined ? undefined : await backend.getProposalByKey(key);
  if (earlier && isReusable(earlier, now.getTime())) {
    checkScopes(earlier);
    return same(earlier);
  }
  try {
    const stored = await compile(intents, session);
    checkScopes(stored);
    return same(await backend.saveProposal({ ...stored, requestHash, idempotencyKey: key }));
  } catch (error) {
    if (error instanceof IntentError) throw new ToolError("INVALID_INPUT", error.message);
    throw error;
  }
}

/**
 * Applies a stored proposal, or throws the `ToolError` that says why not. `extraScopes` are
 * the calling tool's own, so a refusal asks for everything the retry will need.
 */
export async function commit(
  session: Session,
  request: CommitRequest,
  extraScopes: readonly McpScope[] = [],
) {
  const { backend, now } = session;
  const { proposalId } = request;
  const stored = await backend.getProposal(proposalId);
  if (!stored) throw new ToolError("PROPOSAL_NOT_FOUND", "There is no such proposal.");
  // Before anything else is said about it.
  session.need([...new Set([...extraScopes, ...stored.proposal.requiredScopes])]);
  const outcome =
    commitVerdict(stored, request, now.getTime()) ?? (await backend.commitProposal(request));
  switch (outcome.status) {
    case "applied": {
      const { diff, label, reviewTimeZone } = stored.view;
      // Being allowed to write a record isn't being allowed to read it.
      const reads = [
        ...previewScopes(stored.proposal.intents),
        ...diff.flatMap((entry) => entry.reads),
      ];
      return {
        proposal: stored.proposal,
        receipt: {
          proposalId,
          status: "applied",
          appliedAt: toZonedOffsetIso(new Date(outcome.appliedAt), reviewTimeZone),
          label,
          ...(reads.every(session.can) && { summary: viewOf(stored, session).summary }),
        },
      };
    }
    case "not_found":
      throw new ToolError("PROPOSAL_NOT_FOUND", "There is no such proposal.");
    case "already_applied":
      throw new ToolError(
        "PROPOSAL_ALREADY_APPLIED",
        "This proposal was already applied. Nothing was changed this time.",
        { proposalId },
      );
    case "already_claimed":
      throw new ToolError(
        "PROPOSAL_ALREADY_CLAIMED",
        "The user is applying this proposal in Cal on their Mac. Nothing was changed here. Don't propose it again unless they say it wasn't applied.",
        { proposalId },
      );
    case "expired":
      throw new ToolError("PROPOSAL_EXPIRED", "This proposal has expired. Propose it again.", {
        proposalId,
      });
    case "rejected":
      throw new ToolError("PROPOSAL_REJECTED", "The user turned this proposal down.", {
        proposalId,
      });
    case "stale":
      throw new ToolError(
        "PROPOSAL_STALE",
        "The records this is based on have changed since. Nothing was written. Propose it again.",
        { proposalId },
      );
    case "local_finalization_required":
      if (backend.origin === "local_mcp")
        throw new ToolError(
          "LOCAL_FINALIZATION_REQUIRED",
          "Cal can't see all of the user's calendars, so these times may clash and nothing was written. Ask the user to grant Calendar access in Cal (or in macOS System Settings > Privacy & Security > Calendars), then propose again, or, if they accept possible clashes, call commit_proposal with allowPartialCoverage: true.",
          { proposalId },
        );
      throw new ToolError(
        "LOCAL_FINALIZATION_REQUIRED",
        "These times were chosen without seeing all of the user's calendars, so nothing was written. Ask the user to open deepLink on their Mac, or, if they accept possible clashes, call commit_proposal with allowPartialCoverage: true.",
        { proposalId, deepLink: deepLinkOf(proposalId) },
      );
  }
}
