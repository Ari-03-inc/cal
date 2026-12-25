import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { requireUserId } from "./auth";
import { applySyncOps, currentRecord, syncOp } from "./syncApply";

/**
 * Takes in one batch of a device's queued local writes. Called only by the `@cal/sync` client
 * engine, with its persisted device id as `device`. The rules are in `applySyncOps`.
 */
export const upload = mutation({
  args: { device: v.string(), ops: v.array(syncOp) },
  handler: async (ctx, { device, ops }) => applySyncOps(ctx, await requireUserId(ctx), device, ops),
});

// Records per `pull` page: up to two reads each, far below Convex's per-query limits.
const PULL_PAGE = 200;

/**
 * Returns the caller's records changed after change number `after`, oldest first, as
 * their current values (or `row: null` once deleted). `seq` is the change number to pass
 * next; `more` means another page is waiting. Devices subscribe to this reactively, so
 * a new page arrives as soon as any of the user's devices uploads.
 */
export const pull = query({
  args: { after: v.number() },
  handler: async (ctx, { after }) => {
    const ownerId = await requireUserId(ctx);
    const states = await ctx.db
      .query("sync_state")
      .withIndex("by_owner_id_and_seq", (q) => q.eq("owner_id", ownerId).gt("seq", after))
      .take(PULL_PAGE);
    const changes = await Promise.all(
      states.map(({ table, uuid, seq }) => currentRecord(ctx, table, uuid, seq)),
    );
    return {
      changes,
      seq: states.at(-1)?.seq ?? after,
      more: states.length === PULL_PAGE,
    };
  },
});
