import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { timingSafeEqual } from "./crypto";

/*
 * The OAuth server's records. Each step that uses something up is one mutation, so of two
 * requests with the same code or token only one can win. A refusal is returned, not thrown:
 * throwing would undo the revocation that goes with it.
 */

const MINUTE_MS = 60_000;
export const CODE_TTL_MS = 5 * MINUTE_MS;
export const REFRESH_TTL_MS = 30 * 24 * 60 * MINUTE_MS;
const CLIENT_TTL_MS = 5 * MINUTE_MS;
const FETCH_WINDOW_MS = 10 * MINUTE_MS;
const FETCHES_PER_WINDOW = 20;

/** The Cal user behind a Better Auth session. */
export const userByAuthId = internalQuery({
  args: { authId: v.string() },
  handler: async (ctx, { authId }) => {
    const user = await ctx.db
      .query("users")
      .withIndex("authId", (q) => q.eq("authId", authId))
      .unique();
    return user && { userId: user._id, email: user.email ?? "" };
  },
});

const findClient = (ctx: Pick<MutationCtx, "db">, clientId: string) =>
  ctx.db
    .query("oauth_clients")
    .withIndex("by_client_id", (q) => q.eq("client_id", clientId))
    .unique();

/**
 * A client's document from the cache. Without one, counts a fetch against the user, and says
 * whether they have any left.
 */
export const takeClient = internalMutation({
  args: { ownerId: v.id("users"), clientId: v.string() },
  handler: async (ctx, { ownerId, clientId }) => {
    const now = Date.now();
    const client = await findClient(ctx, clientId);
    if (client && client.expires_at > now)
      return {
        client: {
          clientId,
          name: client.client_name,
          host: client.client_host,
          redirectUris: client.redirect_uris,
        },
        mayFetch: false,
      };
    const limit = await ctx.db
      .query("oauth_fetch_limits")
      .withIndex("by_owner_id", (q) => q.eq("owner_id", ownerId))
      .unique();
    if (!limit || limit.window_start + FETCH_WINDOW_MS <= now) {
      const fresh = { owner_id: ownerId, window_start: now, count: 1 };
      if (limit) await ctx.db.replace(limit._id, fresh);
      else await ctx.db.insert("oauth_fetch_limits", fresh);
      return { client: null, mayFetch: true };
    }
    if (limit.count >= FETCHES_PER_WINDOW) return { client: null, mayFetch: false };
    await ctx.db.patch(limit._id, { count: limit.count + 1 });
    return { client: null, mayFetch: true };
  },
});

export const saveClient = internalMutation({
  args: {
    clientId: v.string(),
    name: v.string(),
    host: v.string(),
    redirectUris: v.array(v.string()),
  },
  handler: async (ctx, { clientId, name, host, redirectUris }) => {
    const old = await findClient(ctx, clientId);
    const row = {
      client_id: clientId,
      client_name: name,
      client_host: host,
      redirect_uris: redirectUris,
      expires_at: Date.now() + CLIENT_TTL_MS,
    };
    if (old) await ctx.db.replace(old._id, row);
    else await ctx.db.insert("oauth_clients", row);
  },
});

export const saveCode = internalMutation({
  args: {
    codeHash: v.string(),
    ownerId: v.id("users"),
    clientId: v.string(),
    clientName: v.string(),
    clientHost: v.string(),
    redirectUri: v.string(),
    resource: v.string(),
    scopes: v.array(v.string()),
    codeChallenge: v.string(),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("oauth_codes", {
      code_hash: args.codeHash,
      owner_id: args.ownerId,
      client_id: args.clientId,
      client_name: args.clientName,
      client_host: args.clientHost,
      redirect_uri: args.redirectUri,
      resource: args.resource,
      scopes: args.scopes,
      code_challenge: args.codeChallenge,
      expires_at: Date.now() + CODE_TTL_MS,
      family_id: crypto.randomUUID(),
    });
  },
});

const findFamily = (ctx: MutationCtx, familyId: string) =>
  ctx.db
    .query("oauth_families")
    .withIndex("by_family_id", (q) => q.eq("family_id", familyId))
    .unique();

/** The user's grants that still work, as rows. */
export async function activeFamilies(ctx: QueryCtx, ownerId: Id<"users">) {
  const families = await ctx.db
    .query("oauth_families")
    .withIndex("by_owner_id", (q) => q.eq("owner_id", ownerId))
    .collect();
  // By then its last refresh token has expired.
  const expired = Date.now() - REFRESH_TTL_MS;
  return families.filter((each) => each.revoked_at === undefined && each.last_used_at > expired);
}

/** Ends one of the user's own grants. False when they have no such one. */
export async function revokeOwnFamily(ctx: MutationCtx, ownerId: Id<"users">, familyId: string) {
  const family = await findFamily(ctx, familyId);
  if (family?.owner_id !== ownerId) return false;
  if (family.revoked_at === undefined) await ctx.db.patch(family._id, { revoked_at: Date.now() });
  return true;
}

// Ends a grant. Its tokens stay as they are: none is good without its family.
async function revokeFamily(ctx: MutationCtx, familyId: string) {
  const family = await findFamily(ctx, familyId);
  if (family && family.revoked_at === undefined)
    await ctx.db.patch(family._id, { revoked_at: Date.now() });
}

// Adds the next refresh token of a family.
function addToken(
  ctx: MutationCtx,
  from: Doc<"oauth_codes"> | Doc<"oauth_refresh_tokens">,
  tokenHash: string,
) {
  const now = Date.now();
  const { family_id, owner_id, client_id, client_name, client_host, resource, scopes } = from;
  return ctx.db.insert("oauth_refresh_tokens", {
    token_hash: tokenHash,
    family_id,
    owner_id,
    client_id,
    client_name,
    client_host,
    resource,
    scopes,
    expires_at: now + REFRESH_TTL_MS,
    last_used_at: now,
    created_at: now,
  });
}

export type GrantResult =
  | { ok: true; ownerId: Id<"users">; scopes: string[] }
  | { ok: false; error: "invalid_grant" | "invalid_target" | "invalid_scope" };

/** Trades a code for a new family of tokens, once. A second try revokes what the first got. */
export const useCode = internalMutation({
  args: {
    codeHash: v.string(),
    clientId: v.string(),
    redirectUri: v.string(),
    resource: v.string(),
    // The S256 of the verifier sent.
    codeChallenge: v.string(),
    refreshHash: v.string(),
  },
  handler: async (ctx, args): Promise<GrantResult> => {
    const now = Date.now();
    const code = await ctx.db
      .query("oauth_codes")
      .withIndex("by_code_hash", (q) => q.eq("code_hash", args.codeHash))
      .unique();
    if (!code) return { ok: false, error: "invalid_grant" };
    if (code.used_at !== undefined) {
      await revokeFamily(ctx, code.family_id);
      return { ok: false, error: "invalid_grant" };
    }
    if (
      code.expires_at <= now ||
      code.client_id !== args.clientId ||
      code.redirect_uri !== args.redirectUri ||
      !timingSafeEqual(code.code_challenge, args.codeChallenge)
    )
      return { ok: false, error: "invalid_grant" };
    if (code.resource !== args.resource) return { ok: false, error: "invalid_target" };
    await ctx.db.patch(code._id, { used_at: now });
    const { family_id, owner_id, client_id, client_name, client_host, resource, scopes } = code;
    await ctx.db.insert("oauth_families", {
      family_id,
      owner_id,
      client_id,
      client_name,
      client_host,
      resource,
      scopes,
      created_at: now,
      last_used_at: now,
    });
    await addToken(ctx, code, args.refreshHash);
    return { ok: true, ownerId: code.owner_id, scopes: code.scopes };
  },
});

const findToken = (ctx: MutationCtx, tokenHash: string) =>
  ctx.db
    .query("oauth_refresh_tokens")
    .withIndex("by_token_hash", (q) => q.eq("token_hash", tokenHash))
    .unique();

/**
 * Trades a refresh token for the next one. One that was traded before is in two hands, so its
 * whole family is revoked. `scopes` can ask for fewer than were granted; the next refresh
 * token keeps them all (RFC 6749, section 6).
 */
export const rotateToken = internalMutation({
  args: {
    tokenHash: v.string(),
    clientId: v.string(),
    resource: v.string(),
    scopes: v.optional(v.array(v.string())),
    refreshHash: v.string(),
  },
  handler: async (ctx, args): Promise<GrantResult> => {
    const now = Date.now();
    const token = await findToken(ctx, args.tokenHash);
    const family = token && (await findFamily(ctx, token.family_id));
    if (!family || family.revoked_at !== undefined) return { ok: false, error: "invalid_grant" };
    if (token.rotated_at !== undefined) {
      await revokeFamily(ctx, token.family_id);
      return { ok: false, error: "invalid_grant" };
    }
    if (token.expires_at <= now || token.client_id !== args.clientId)
      return { ok: false, error: "invalid_grant" };
    if (token.resource !== args.resource) return { ok: false, error: "invalid_target" };
    const { scopes = token.scopes } = args;
    if (!scopes.every((scope) => token.scopes.includes(scope)))
      return { ok: false, error: "invalid_scope" };
    await ctx.db.patch(token._id, { rotated_at: now, last_used_at: now });
    await ctx.db.patch(family._id, { last_used_at: now });
    await addToken(ctx, token, args.refreshHash);
    return { ok: true, ownerId: token.owner_id, scopes };
  },
});

/** Ends the grant a refresh token belongs to, if it is this client's. */
export const revokeToken = internalMutation({
  args: { tokenHash: v.string(), clientId: v.optional(v.string()) },
  handler: async (ctx, { tokenHash, clientId }) => {
    const token = await findToken(ctx, tokenHash);
    if (token && (clientId === undefined || token.client_id === clientId))
      await revokeFamily(ctx, token.family_id);
  },
});

// Rows cleared per table and run; the next run takes the rest.
const PRUNE = 500;

/**
 * Clears what has expired. Run hourly (crons.ts). A traded refresh token stays until it would
 * have expired, so that using it again is still noticed, and a family for as long as its last.
 */
export const prune = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const old = await Promise.all([
      ctx.db
        .query("oauth_codes")
        .withIndex("by_expires_at", (q) => q.lte("expires_at", now))
        .take(PRUNE),
      ctx.db
        .query("oauth_clients")
        .withIndex("by_expires_at", (q) => q.lte("expires_at", now))
        .take(PRUNE),
      ctx.db
        .query("oauth_refresh_tokens")
        .withIndex("by_expires_at", (q) => q.lte("expires_at", now))
        .take(PRUNE),
      ctx.db
        .query("oauth_families")
        .withIndex("by_last_used_at", (q) => q.lte("last_used_at", now - REFRESH_TTL_MS))
        .take(PRUNE),
    ]);
    const rows = old.flat();
    for (const { _id } of rows) await ctx.db.delete(_id);
    return rows.length;
  },
});
