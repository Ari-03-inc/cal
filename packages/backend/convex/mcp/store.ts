import { readAccountSettings } from "@cal/app-core/settings";
import { fingerprint, type IntentTable, inCollection, type Proposal } from "@cal/intents";
import {
  type CalSettings,
  type CommitOutcome,
  commitVerdict,
  type Interval,
  isReusable,
  type MeetingInfo,
  mergeIntervals,
  type StoredProposal,
} from "@cal/mcp-server";
import { ConvexError, v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { applySyncOps, clientRow, findRow, findState, type SyncOp } from "../syncApply";
import { utf8Bytes } from "../syncTables";

/*
 * What Remote MCP reads and writes in the database. Internal: the caller (backend.ts) has
 * checked the token, and `ownerId` is the user it is for. Every read here is by owner.
 */

const HOUR_MS = 3_600_000;
// An applied proposal is kept for as long as its request may be retried, as on the Mac.
const KEEP_APPLIED_MS = 30 * 24 * HOUR_MS;
// One that wasn't applied is kept a while longer, to be told apart from one that never was.
const KEEP_EXPIRED_MS = HOUR_MS;

// The tables a proposal may read or change: neither settings nor meeting notes.
const intentTable = v.union(
  v.literal("areas"),
  v.literal("projects"),
  v.literal("tasks"),
  v.literal("time_blocks"),
  v.literal("habits"),
  v.literal("habit_entries"),
  v.literal("habit_pauses"),
);
const INTENT_TABLES: ReadonlySet<string> = new Set(
  intentTable.members.map((member) => member.value),
);
const isIntentTable = (table: string): table is IntentTable => INTENT_TABLES.has(table);

// Pages stay well under what a query may read (16 MiB) and return in one array (8192).
const PAGE = { numItems: 2_000, maximumBytesRead: 4 * 1024 * 1024 };
const cursor = v.union(v.string(), v.null());

/** One page of a table, as devices store its records. */
export const page = internalQuery({
  args: { ownerId: v.id("users"), table: intentTable, cursor },
  handler: async (ctx, { ownerId, table, cursor }) => {
    const found = await ctx.db
      .query(table)
      .withIndex("by_owner_id", (q) => q.eq("owner_id", ownerId))
      .paginate({ ...PAGE, cursor });
    return { rows: found.page.map(clientRow), next: found.isDone ? null : found.continueCursor };
  },
});

function isZone(zone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export const settings = internalQuery({
  args: { ownerId: v.id("users") },
  handler: async (ctx, { ownerId }): Promise<CalSettings> => {
    const rows = await Promise.all(
      ["primaryZone", "weekStart", "workingHours"].map((key) =>
        ctx.db
          .query("settings")
          .withIndex("by_owner_and_key", (q) => q.eq("owner_id", ownerId).eq("key", key))
          .collect(),
      ),
    );
    const { primaryZone, weekStart, workingHours } = readAccountSettings(rows.flat());
    // Without a zone of their own, devices go by where they are, which only they know. The
    // last block on the calendar says where that was.
    const lastBlock = primaryZone
      ? null
      : await ctx.db
          .query("time_blocks")
          .withIndex("by_owner_and_start_at", (q) => q.eq("owner_id", ownerId))
          .order("desc")
          .first();
    const zone = primaryZone ?? lastBlock?.time_zone;
    const { start, end } = workingHours;
    return {
      timeZone: zone && isZone(zone) ? zone : "UTC",
      weekStartsOn: weekStart,
      workingHours: Object.fromEntries(
        [1, 2, 3, 4, 5].map((day) => [day, [{ startMin: start, endMin: end }]]),
      ),
    };
  },
});

// A proposal's row as the MCP server knows it. Only `saveProposal` writes the JSON.
function toStored(row: Doc<"mcp_proposals">): StoredProposal {
  const proposal: Proposal = JSON.parse(row.proposal_json);
  const view: StoredProposal["view"] = JSON.parse(row.view_json);
  return {
    proposal: { ...proposal, status: row.status },
    view,
    expiresAt: row.expires_at,
    requestHash: row.request_hash,
    ...(row.idempotency_key !== undefined && { idempotencyKey: row.idempotency_key }),
    ...(row.applied_at !== undefined && {
      applied: { at: row.applied_at, idempotencyKey: row.applied_key },
    }),
  };
}

/** The user's own proposal; another user's is as good as not there. */
export async function ownProposal(ctx: QueryCtx, ownerId: Id<"users">, proposalId: string) {
  const row = await ctx.db
    .query("mcp_proposals")
    .withIndex("by_proposal_id", (q) => q.eq("proposal_id", proposalId))
    .unique();
  return row?.owner_id === ownerId ? row : null;
}

const byKey = (ctx: QueryCtx, ownerId: Id<"users">, key: string) =>
  ctx.db
    .query("mcp_proposals")
    .withIndex("by_owner_and_key", (q) => q.eq("owner_id", ownerId).eq("idempotency_key", key))
    .unique();

// `StoredProposal` crosses between functions as JSON, since its records may have field names
// and nesting that Convex values don't allow.
const parsed = (row: Doc<"mcp_proposals"> | null) => (row ? JSON.stringify(toStored(row)) : null);

export const getProposal = internalQuery({
  args: { ownerId: v.id("users"), proposalId: v.string() },
  handler: async (ctx, { ownerId, proposalId }) =>
    parsed(await ownProposal(ctx, ownerId, proposalId)),
});

export const getProposalByKey = internalQuery({
  args: { ownerId: v.id("users"), key: v.string() },
  handler: async (ctx, { ownerId, key }) => parsed(await byKey(ctx, ownerId, key)),
});

/** Stores a proposal, or returns the one its key already stands for. */
export const saveProposal = internalMutation({
  args: { ownerId: v.id("users"), json: v.string() },
  handler: async (ctx, { ownerId, json }): Promise<string> => {
    // Busy times never go in: they would outlive the ones the user shares.
    const { clashes: _clashes, ...stored }: StoredProposal = JSON.parse(json);
    const { proposal, view, expiresAt, idempotencyKey, requestHash } = stored;
    const now = Date.now();
    if (idempotencyKey !== undefined) {
      const earlier = await byKey(ctx, ownerId, idempotencyKey);
      if (earlier) {
        const known = toStored(earlier);
        if (isReusable(known, now)) return JSON.stringify(known);
        // The key goes to the new one; the old can still be asked for by its id.
        await ctx.db.patch(earlier._id, { idempotency_key: undefined });
      }
    }
    await ctx.db.insert("mcp_proposals", {
      proposal_id: proposal.id,
      owner_id: ownerId,
      status: "pending",
      expires_at: expiresAt,
      idempotency_key: idempotencyKey,
      request_hash: requestHash,
      proposal_json: JSON.stringify(proposal),
      view_json: JSON.stringify(view),
      created_at: now,
    });
    return JSON.stringify(stored);
  },
});

/** Records that a proposal was applied, here or on the user's Mac. */
export const markApplied = (
  ctx: MutationCtx,
  { _id }: Doc<"mcp_proposals">,
  at: number,
  key?: string,
) =>
  ctx.db.patch(_id, {
    status: "applied",
    applied_at: at,
    applied_key: key,
    expires_at: at + KEEP_APPLIED_MS,
  });

/** Whether a Mac has reserved a pending proposal, and so may have applied it already. */
const isClaimed = ({ claim_id, claim_expires_at = 0 }: Doc<"mcp_proposals">, now: number) =>
  claim_id !== undefined && claim_expires_at > now;

export type ClaimOutcome =
  | "claimed"
  | "already_claimed"
  | "already_applied"
  | "expired"
  | "not_found"
  // Turned down, or gone stale.
  | "settled";

/**
 * Reserves a pending proposal for the Mac that made up `claimId`. The claim lasts until the
 * proposal expires. A shorter one could run out after that Mac wrote its changes but before
 * it could say so, e.g. offline, and the proposal could then be applied a second time here.
 */
export async function claimProposal(
  ctx: MutationCtx,
  row: Doc<"mcp_proposals"> | null,
  claimId: string,
  now: number,
): Promise<ClaimOutcome> {
  if (!row) return "not_found";
  if (row.status === "applied") return "already_applied";
  if (row.status === "expired") return "expired";
  if (row.status !== "pending") return "settled";
  if (row.expires_at <= now) return "expired";
  if (row.claim_id === claimId) return "claimed";
  if (isClaimed(row, now)) return "already_claimed";
  await ctx.db.patch(row._id, {
    claim_id: claimId,
    claimed_at: now,
    claim_expires_at: row.expires_at,
  });
  return "claimed";
}

/*
 * Whether anything the proposal was based on has changed, by the same rules as `checkProposal`
 * in @cal/app-core: each record's stamp and contents, each set of rows, and new uuids unused.
 */
async function isStale(
  ctx: QueryCtx,
  ownerId: Id<"users">,
  { preconditions, collectionPreconditions, changes }: Proposal,
) {
  for (const { table, uuid, expectedUpdatedAt, expectedFingerprint } of preconditions) {
    const found = await findRow(ctx, table, uuid);
    const row = found?.owner_id === ownerId ? found : null;
    if (
      (row?.updated_at ?? null) !== expectedUpdatedAt ||
      (row ? fingerprint(table, row) : null) !== expectedFingerprint
    )
      return true;
  }

  // Sets of one table share a read of it.
  const tables = new Map<IntentTable, Promise<Doc<IntentTable>[]>>();
  const rowsOf = (table: IntentTable) => {
    const rows =
      tables.get(table) ??
      ctx.db
        .query(table)
        .withIndex("by_owner_id", (q) => q.eq("owner_id", ownerId))
        .collect();
    tables.set(table, rows);
    return rows;
  };
  for (const collection of collectionPreconditions) {
    const { table, where } = collection;
    const date = where?.date;
    const rows =
      // The one table that grows by the day.
      table === "habit_entries" && date !== undefined
        ? await ctx.db
            .query("habit_entries")
            .withIndex("by_owner_and_date", (q) => q.eq("owner_id", ownerId).eq("date", date))
            .collect()
        : await rowsOf(table);
    const expected = new Map(collection.expected.map((each) => [each.uuid, each]));
    for (const row of rows) {
      if (!inCollection(collection, row)) continue;
      const then = expected.get(row.uuid);
      if (then?.updatedAt !== row.updated_at || then.fingerprint !== fingerprint(table, row))
        return true;
      expected.delete(row.uuid);
    }
    // Gone, or no longer among these rows.
    if (expected.size > 0) return true;
  }

  for (const { kind, table, uuid } of changes) {
    if (kind !== "insert") continue;
    // A deleted uuid never comes back, so the new record would be lost.
    if ((await findRow(ctx, table, uuid)) || (await findState(ctx, table, uuid))) return true;
  }
  return false;
}

const toOp = (change: Proposal["changes"][number], now: number): SyncOp => {
  const { table, uuid: id } = change;
  // The compiler makes no other kind of change.
  if (!isIntentTable(table)) throw new Error(`A proposal can't change ${table}`);
  switch (change.kind) {
    case "insert":
      return { op: "PUT", table, id, data: { ...change.after, created_at: now } };
    case "update":
      return { op: "PATCH", table, id, data: change.after };
    case "remove":
      return { op: "DELETE", table, id };
  }
};

/** Checks a proposal and makes all of its changes, or says why not. One transaction. */
export const commitProposal = internalMutation({
  args: {
    ownerId: v.id("users"),
    proposalId: v.string(),
    allowPartialCoverage: v.optional(v.boolean()),
    idempotencyKey: v.optional(v.string()),
  },
  handler: async (ctx, { ownerId, ...request }): Promise<CommitOutcome> => {
    const now = Date.now();
    const row = await ownProposal(ctx, ownerId, request.proposalId);
    const stored = row ? toStored(row) : undefined;
    const verdict = commitVerdict(stored, request, now);
    if (verdict || !row || !stored) return verdict ?? { status: "not_found" };
    if (isClaimed(row, now)) return { status: "already_claimed" };
    if (await isStale(ctx, ownerId, stored.proposal)) {
      await ctx.db.patch(row._id, { status: "stale" });
      return { status: "stale" };
    }
    const ops = stored.proposal.changes.map((change) => toOp(change, now));
    await applySyncOps(ctx, ownerId, "remote_mcp", ops, { clockFloor: true });
    await markApplied(ctx, row, now, request.idempotencyKey);
    return { status: "applied", appliedAt: now };
  },
});

/*
 * Busy times a user's Macs share: nothing but when each starts and ends. They count until they
 * are cleared, or their Mac hasn't sent them again for a week.
 */
const STALE_SLOTS_MS = 7 * 24 * HOUR_MS;
const PAST_SLOTS_MS = 24 * HOUR_MS;
const MAX_SLOTS = 500;
const MAX_DEVICES = 10;
const MAX_DEVICE_ID = 100;
// As many as a user can have, so one mutation can always clear them all.
const MAX_OWNER_SLOTS = MAX_SLOTS * MAX_DEVICES;
// The furthest from 1970 a `Date` can be.
const MAX_DATE_MS = 8.64e15;

const isTime = (ms: number) => Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS;

/** Puts `slots` in place of all that this Mac shared before. */
export async function replaceSlots(
  ctx: MutationCtx,
  ownerId: Id<"users">,
  deviceId: string,
  slots: readonly { startAt: number; endAt: number }[],
) {
  const invalid = (message: string) => new ConvexError({ code: "INVALID_INPUT", message });
  if (!deviceId.trim() || deviceId.length > MAX_DEVICE_ID) throw invalid("Bad deviceId");
  if (slots.length > MAX_SLOTS) throw invalid(`At most ${MAX_SLOTS} slots`);
  if (!slots.every(({ startAt, endAt }) => isTime(startAt) && isTime(endAt) && endAt > startAt))
    throw invalid("Each slot must end after it starts");

  const old = await ctx.db
    .query("busy_slots")
    .withIndex("by_owner_and_device", (q) => q.eq("owner_id", ownerId).eq("device_id", deviceId))
    .take(MAX_SLOTS);
  if (old.length === 0 && slots.length > 0 && (await countDevices(ctx, ownerId)) >= MAX_DEVICES)
    throw new ConvexError({ code: "TOO_MANY_DEVICES" });
  for (const { _id } of old) await ctx.db.delete(_id);
  const merged = mergeIntervals(
    slots.map(({ startAt, endAt }) => ({ start: startAt, end: endAt })),
  );
  const updated_at = Date.now();
  for (const { start, end } of merged)
    await ctx.db.insert("busy_slots", {
      owner_id: ownerId,
      device_id: deviceId,
      start_at: start,
      end_at: end,
      updated_at,
    });
}

// How many Macs share times, going from one's first row to the next one's.
async function countDevices(ctx: QueryCtx, ownerId: Id<"users">) {
  let count = 0;
  let last = "";
  while (count < MAX_DEVICES) {
    const next = await ctx.db
      .query("busy_slots")
      .withIndex("by_owner_and_device", (q) => q.eq("owner_id", ownerId).gt("device_id", last))
      .first();
    if (!next) break;
    last = next.device_id;
    count += 1;
  }
  return count;
}

/**
 * Deletes every busy time of the user's, from all of their Macs, in one transaction. Proposals
 * from before those stopped keeping busy times are cleared of them too.
 */
export async function clearSlots(ctx: MutationCtx, ownerId: Id<"users">) {
  const rows = await ctx.db
    .query("busy_slots")
    .withIndex("by_owner_id", (q) => q.eq("owner_id", ownerId))
    .take(MAX_OWNER_SLOTS);
  for (const { _id } of rows) await ctx.db.delete(_id);
  await clearClashesFrom(ctx, ownerId, null);
}

// Proposals can be large, so what doesn't fit in one page is left to runs of its own.
// Uses the immutable `by_owner_id` index so status transitions between pages never slip behind the cursor.
async function clearClashesFrom(ctx: MutationCtx, ownerId: Id<"users">, cursor: string | null) {
  const found = await ctx.db
    .query("mcp_proposals")
    .withIndex("by_owner_id", (q) => q.eq("owner_id", ownerId))
    .paginate({ ...PAGE, cursor });
  for (const { _id, clashes } of found.page)
    if (clashes) await ctx.db.patch(_id, { clashes: undefined });
  if (!found.isDone)
    await ctx.scheduler.runAfter(0, internal.mcp.store.clearClashes, {
      ownerId,
      cursor: found.continueCursor,
    });
}

export const clearClashes = internalMutation({
  args: { ownerId: v.id("users"), cursor },
  handler: async (ctx, { ownerId, cursor }): Promise<null> => {
    await clearClashesFrom(ctx, ownerId, cursor);
    return null;
  },
});

/** When the user is busy between `start` and `end`; null when they share no busy times. */
export const busySlots = internalQuery({
  args: { ownerId: v.id("users"), start: v.number(), end: v.number(), now: v.number() },
  handler: async (ctx, { ownerId, start, end, now }): Promise<Interval[] | null> => {
    const isFresh = (row: Doc<"busy_slots">) => row.updated_at >= now - STALE_SLOTS_MS;
    const before = await ctx.db
      .query("busy_slots")
      .withIndex("by_owner_and_start", (q) => q.eq("owner_id", ownerId).lt("start_at", end))
      .take(MAX_OWNER_SLOTS);
    const shared = before.filter(isFresh);
    if (shared.length === 0) {
      // None before the end of the range. They may still share later ones.
      const later = await ctx.db
        .query("busy_slots")
        .withIndex("by_owner_and_start", (q) => q.eq("owner_id", ownerId).gte("start_at", end))
        .take(MAX_OWNER_SLOTS);
      if (!later.some(isFresh)) return null;
    }
    // Two Macs with the same calendars share the same times.
    return mergeIntervals(
      shared.flatMap(({ start_at, end_at }) =>
        end_at > start ? [{ start: start_at, end: end_at }] : [],
      ),
    );
  },
});

// Busy times cleared for each reason in one run.
const PRUNE_SLOTS = 1_000;

/**
 * Clears busy times that are over, or whose Mac has stopped sending them. Started hourly
 * (crons.ts); runs itself again when more may be left. Returns how many this run cleared.
 */
export const pruneBusySlots = internalMutation({
  args: {},
  handler: async (ctx): Promise<number> => {
    const now = Date.now();
    const past = await ctx.db
      .query("busy_slots")
      .withIndex("by_end_at", (q) => q.lt("end_at", now - PAST_SLOTS_MS))
      .take(PRUNE_SLOTS);
    const stale = await ctx.db
      .query("busy_slots")
      .withIndex("by_updated_at", (q) => q.lt("updated_at", now - STALE_SLOTS_MS))
      .take(PRUNE_SLOTS);
    const ids = new Set([...past, ...stale].map(({ _id }) => _id));
    for (const id of ids) await ctx.db.delete(id);
    if (past.length === PRUNE_SLOTS || stale.length === PRUNE_SLOTS)
      await ctx.scheduler.runAfter(0, internal.mcp.store.pruneBusySlots, {});
    return ids.size;
  },
});

/*
 * Meeting summaries the user sent to their other devices. Transcripts, recordings and
 * attendees were never uploaded, so there are none to give.
 */
const infoOf = ({ uuid, title, meeting_started_at }: Doc<"meeting_notes">): MeetingInfo => ({
  id: uuid,
  title,
  startedAt: meeting_started_at,
});

const newestNotes = (ctx: QueryCtx, ownerId: Id<"users">) =>
  ctx.db
    .query("meeting_notes")
    .withIndex("by_owner_and_meeting_started_at", (q) => q.eq("owner_id", ownerId))
    .order("desc");

export const listNotes = internalQuery({
  args: { ownerId: v.id("users"), limit: v.number() },
  handler: async (ctx, { ownerId, limit }) =>
    (await newestNotes(ctx, ownerId).take(limit)).map((note) => ({
      ...infoOf(note),
      summary: note.markdown,
    })),
});

export const getNotes = internalQuery({
  args: { ownerId: v.id("users"), meetingId: v.string() },
  handler: async (ctx, { ownerId, meetingId }) => {
    const note = await ctx.db
      .query("meeting_notes")
      .withIndex("by_uuid", (q) => q.eq("uuid", meetingId))
      .unique();
    return note?.owner_id === ownerId ? { ...infoOf(note), markdown: note.markdown } : null;
  },
});

/** The matches in one page of summaries; ask again with `next` for more. */
export const searchNotes = internalQuery({
  args: { ownerId: v.id("users"), words: v.array(v.string()), cursor },
  handler: async (ctx, { ownerId, words, cursor }) => {
    const found = await newestNotes(ctx, ownerId).paginate({ ...PAGE, cursor });
    const matches = found.page.flatMap((note) => {
      const text = `${note.title}\n${note.markdown}`.toLowerCase();
      if (!words.every((word) => text.includes(word))) return [];
      const at = Math.max(0, note.markdown.toLowerCase().indexOf(words[0] ?? "") - 100);
      return [{ ...infoOf(note), excerpt: note.markdown.slice(at, at + 600) }];
    });
    return { matches, next: found.isDone ? null : found.continueCursor };
  },
});

// What one run of the cleanup takes on. A proposal can be nearly 1 MiB, and a mutation may read
// 16 MiB, so rows are counted in bytes too.
const CLEANUP_ROWS = 10;
const CLEANUP_BYTES = 4 * 1024 * 1024;

/**
 * Clears proposals that can no longer be applied or retried, a few at a time: when some are
 * left it runs itself again. Started hourly (crons.ts). Returns how many this run cleared.
 */
export const cleanupExpired = internalMutation({
  args: {},
  handler: async (ctx): Promise<number> => {
    const old = ctx.db
      .query("mcp_proposals")
      .withIndex("by_expires_at", (q) => q.lte("expires_at", Date.now() - KEEP_EXPIRED_MS));
    let rows = 0;
    let bytes = 0;
    // Read one by one, so that no more is read than is cleared, but for the last.
    for await (const row of old) {
      const size = utf8Bytes(JSON.stringify(row));
      if (rows === CLEANUP_ROWS || (rows > 0 && bytes + size > CLEANUP_BYTES)) {
        await ctx.scheduler.runAfter(0, internal.mcp.store.cleanupExpired, {});
        break;
      }
      await ctx.db.delete(row._id);
      rows += 1;
      bytes += size;
    }
    return rows;
  },
});
