import type { Intent, Proposal, ProposalStatus } from "@cal/intents";
import { ConvexError, v } from "convex/values";
import { mutation, type QueryCtx, query } from "./_generated/server";
import { requireUserId } from "./auth";
import {
  type ClaimOutcome,
  claimProposal,
  clearSlots,
  markApplied,
  ownProposal,
  replaceSlots,
} from "./mcp/store";
import { activeFamilies, revokeOwnFamily } from "./oauth/store";

/*
 * A proposal made over Remote MCP, for Cal on the user's own Mac. The Mac sees every calendar,
 * so it works the same request out again there. Before it applies that it claims the proposal
 * here, so that neither an assistant nor another Mac can apply it too, and afterwards it says
 * that it did.
 */

export interface RemoteProposal {
  proposalId: string;
  // The user it belongs to, for the Mac to check against whose records it holds.
  ownerId: string;
  label: string;
  status: ProposalStatus;
  // Epoch ms. The caller compares it with its clock: a query's answer must not depend on one.
  expiresAt: number;
  intents: Intent[];
}

/** The caller's own proposal, as JSON of `RemoteProposal`; null when they have no such one. */
export const getPendingProposal = query({
  args: { proposalId: v.string() },
  handler: async (ctx, { proposalId }): Promise<string | null> => {
    const ownerId = await requireUserId(ctx);
    const row = await ownProposal(ctx, ownerId, proposalId);
    if (!row) return null;
    const { label, intents }: Proposal = JSON.parse(row.proposal_json);
    return JSON.stringify({
      proposalId,
      ownerId,
      label,
      status: row.status,
      expiresAt: row.expires_at,
      intents,
    } satisfies RemoteProposal);
  },
});

/**
 * Reserves the caller's pending proposal for one Mac, which must do this before it writes
 * anything. Asking again with the same `claimId` gives the same answer.
 */
export const claimProposalFinalization = mutation({
  args: { proposalId: v.string(), claimId: v.string() },
  handler: async (ctx, { proposalId, claimId }): Promise<ClaimOutcome> => {
    const row = await ownProposal(ctx, await requireUserId(ctx), proposalId);
    return claimProposal(ctx, row, claimId, Date.now());
  },
});

/** Gives a claim back when nothing was written. False when there was no such claim. */
export const releaseProposalClaim = mutation({
  args: { proposalId: v.string(), claimId: v.string() },
  handler: async (ctx, { proposalId, claimId }) => {
    const row = await ownProposal(ctx, await requireUserId(ctx), proposalId);
    if (row?.status !== "pending" || row.claim_id !== claimId) return false;
    await ctx.db.patch(row._id, {
      claim_id: undefined,
      claimed_at: undefined,
      claim_expires_at: undefined,
    });
    return true;
  },
});

/**
 * Records that the Mac holding the claim applied the proposal. True also when it is told
 * again, since the first answer may have been lost; false for any other claim. The proposal
 * may have expired meanwhile: it was claimed in time, and has been applied.
 */
export const markProposalFinalized = mutation({
  args: { proposalId: v.string(), claimId: v.string() },
  handler: async (ctx, { proposalId, claimId }) => {
    const row = await ownProposal(ctx, await requireUserId(ctx), proposalId);
    if (!row || row.claim_id !== claimId) return false;
    if (row.status === "pending") await markApplied(ctx, row, Date.now());
    return row.status === "pending" || row.status === "applied";
  },
});

/*
 * What the user's Mac shares with Remote MCP, and whom it lets in: Settings > Connected apps.
 *
 * A Mac says whose records it means in `accountId`. While another account is signing in there,
 * the token may already be that one's, and then nothing is done.
 */
const accountId = v.optional(v.string());

async function requireAccount(ctx: Pick<QueryCtx, "auth" | "db">, expected?: string) {
  const ownerId = await requireUserId(ctx);
  if (expected !== undefined && expected !== ownerId)
    throw new ConvexError({ code: "ACCOUNT_CHANGED" });
  return ownerId;
}

/** Shares when the user is busy, in place of what this Mac shared before. Times alone. */
export const replaceBusySlots = mutation({
  args: {
    deviceId: v.string(),
    slots: v.array(v.object({ startAt: v.number(), endAt: v.number() })),
    accountId,
  },
  handler: async (ctx, { deviceId, slots, accountId }) => {
    await replaceSlots(ctx, await requireAccount(ctx, accountId), deviceId, slots);
    return null;
  },
});

/** Deletes all busy times the user shares, whichever Mac they came from. */
export const clearBusySlots = mutation({
  args: { accountId },
  handler: async (ctx, { accountId }) => {
    await clearSlots(ctx, await requireAccount(ctx, accountId));
    return null;
  },
});

export interface OAuthGrant {
  familyId: string;
  clientId: string;
  // What the assistant calls itself. Only the host is verified.
  clientName: string;
  clientHost: string;
  scopes: string[];
  createdAt: number;
  lastUsedAt: number;
}

/**
 * The assistants the user has let in, latest used first. Asked for once at a time, never
 * subscribed to, so it can go by the clock.
 */
export const listOAuthGrants = query({
  args: { accountId },
  handler: async (ctx, { accountId }): Promise<OAuthGrant[]> => {
    const families = await activeFamilies(ctx, await requireAccount(ctx, accountId));
    return families
      .sort((a, b) => b.last_used_at - a.last_used_at)
      .map((family) => ({
        familyId: family.family_id,
        clientId: family.client_id,
        clientName: family.client_name,
        clientHost: family.client_host,
        scopes: family.scopes,
        createdAt: family.created_at,
        lastUsedAt: family.last_used_at,
      }));
  },
});

/**
 * Ends one grant: none of its refresh tokens work from now on, and its last access token runs
 * out within 15 minutes. True also when it had ended already.
 */
export const revokeOAuthGrant = mutation({
  args: { familyId: v.string(), accountId },
  handler: async (ctx, { familyId, accountId }) => ({
    revoked: await revokeOwnFamily(ctx, await requireAccount(ctx, accountId), familyId),
  }),
});

/** Ends every grant of the user's. Returns how many there were. */
export const revokeAllOAuthGrants = mutation({
  args: { accountId },
  handler: async (ctx, { accountId }) => {
    const families = await activeFamilies(ctx, await requireAccount(ctx, accountId));
    const revoked_at = Date.now();
    for (const { _id } of families) await ctx.db.patch(_id, { revoked_at });
    return { revoked: families.length };
  },
});
