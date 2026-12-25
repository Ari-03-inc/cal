import { authTables } from "@convex-dev/auth/server";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { syncedTable, syncedTables } from "./syncTables";

// Replicated tables on the server: the device fields plus the owning user.
const owner_id = v.id("users");

export default defineSchema({
  // Convex Auth's tables from before Google sign-in, kept so this deploy drops no data;
  // they can go once exported. Better Auth keeps its own tables in its component.
  ...authTables,

  // Cal's users. `authId` is the Better Auth user id (the JWT subject); the other fields
  // are Convex Auth's, so rows from before still validate.
  users: defineTable({
    name: v.optional(v.string()),
    image: v.optional(v.string()),
    email: v.optional(v.string()),
    emailVerificationTime: v.optional(v.number()),
    phone: v.optional(v.string()),
    phoneVerificationTime: v.optional(v.number()),
    isAnonymous: v.optional(v.boolean()),
    authId: v.optional(v.string()),
  })
    .index("email", ["email"])
    .index("phone", ["phone"])
    .index("authId", ["authId"]),

  // Each user's change counter. Every write to a user's records takes the next number,
  // so devices can pull "everything after N" (see sync.ts).
  sync_cursors: defineTable({
    owner_id: v.id("users"),
    seq: v.number(),
  }).index("by_owner_id", ["owner_id"]),

  // Server-only sync bookkeeping per replicated record: the version that last set each
  // field, the change number of its latest write, and a tombstone once it is deleted.
  sync_state: defineTable({
    table: syncedTable,
    uuid: v.string(),
    owner_id: v.id("users"),
    seq: v.number(),
    versions: v.record(v.string(), v.string()),
    deleted_at: v.optional(v.number()),
  })
    .index("by_table_and_uuid", ["table", "uuid"])
    .index("by_owner_id_and_seq", ["owner_id", "seq"]),

  areas: defineTable({ ...syncedTables.areas, owner_id })
    .index("by_uuid", ["uuid"])
    .index("by_owner_id", ["owner_id"]),
  projects: defineTable({ ...syncedTables.projects, owner_id })
    .index("by_uuid", ["uuid"])
    .index("by_owner_id", ["owner_id"]),
  tasks: defineTable({ ...syncedTables.tasks, owner_id })
    .index("by_uuid", ["uuid"])
    .index("by_owner_id", ["owner_id"])
    .index("by_owner_and_when", ["owner_id", "when"]),
  time_blocks: defineTable({ ...syncedTables.time_blocks, owner_id })
    .index("by_uuid", ["uuid"])
    .index("by_owner_id", ["owner_id"])
    .index("by_owner_and_start_at", ["owner_id", "start_at"]),
  habits: defineTable({ ...syncedTables.habits, owner_id })
    .index("by_uuid", ["uuid"])
    .index("by_owner_id", ["owner_id"]),
  habit_entries: defineTable({ ...syncedTables.habit_entries, owner_id })
    .index("by_uuid", ["uuid"])
    .index("by_owner_id", ["owner_id"])
    .index("by_owner_and_date", ["owner_id", "date"]),
  habit_pauses: defineTable({ ...syncedTables.habit_pauses, owner_id })
    .index("by_uuid", ["uuid"])
    .index("by_owner_id", ["owner_id"]),
  meeting_notes: defineTable({ ...syncedTables.meeting_notes, owner_id })
    .index("by_uuid", ["uuid"])
    .index("by_owner_id", ["owner_id"])
    // Newest first, for assistants (mcp/store.ts).
    .index("by_owner_and_meeting_started_at", ["owner_id", "meeting_started_at"]),
  settings: defineTable({ ...syncedTables.settings, owner_id })
    .index("by_uuid", ["uuid"])
    .index("by_owner_id", ["owner_id"])
    .index("by_owner_and_key", ["owner_id", "key"]),

  /*
   * Remote MCP (mcp/, oauth/). Never replicated to devices. Codes and refresh tokens are kept
   * only as SHA-256 hashes. All times are epoch milliseconds; crons.ts clears what has expired.
   */

  // Assistants' proposals, waiting for a yes or already applied (`StoredProposal` in
  // @cal/mcp-server).
  mcp_proposals: defineTable({
    proposal_id: v.string(),
    owner_id,
    status: v.union(
      v.literal("pending"),
      v.literal("applied"),
      v.literal("rejected"),
      v.literal("stale"),
      v.literal("expired"),
    ),
    // When a pending one can no longer be applied. An applied one is kept until then, so that
    // retries of its request are recognized.
    expires_at: v.number(),
    idempotency_key: v.optional(v.string()),
    request_hash: v.string(),
    proposal_json: v.string(),
    view_json: v.string(),
    // No longer written: busy times must not outlive `busy_slots`. Rows from before may have it
    // until the user's times are cleared (`clearSlots` in mcp/store.ts).
    clashes: v.optional(v.array(v.object({ start: v.number(), end: v.number() }))),
    applied_at: v.optional(v.number()),
    // The idempotency key of the commit that applied it.
    applied_key: v.optional(v.string()),
    // The Mac that alone may apply it now, by an id that Mac made up (see `claimProposal` in
    // mcp/store.ts). Kept once applied, to recognize that Mac saying so again.
    claim_id: v.optional(v.string()),
    claimed_at: v.optional(v.number()),
    claim_expires_at: v.optional(v.number()),
    created_at: v.number(),
  })
    .index("by_proposal_id", ["proposal_id"])
    .index("by_owner_id", ["owner_id"])
    .index("by_owner_and_key", ["owner_id", "idempotency_key"])
    .index("by_expires_at", ["expires_at"])
    .index("by_owner_and_status", ["owner_id", "status"]),

  // When a user who shares it is busy, by the Mac that read it. Times alone, on purpose: never
  // add anything that says what an event is, or whose calendar it is in.
  busy_slots: defineTable({
    owner_id,
    // A random id the Mac made up for this.
    device_id: v.string(),
    start_at: v.number(),
    end_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_owner_id", ["owner_id"])
    .index("by_owner_and_device", ["owner_id", "device_id"])
    .index("by_owner_and_start", ["owner_id", "start_at"])
    .index("by_end_at", ["end_at"])
    .index("by_updated_at", ["updated_at"]),

  // Client ID metadata documents fetched lately (oauth/cimd.ts).
  oauth_clients: defineTable({
    client_id: v.string(),
    client_name: v.string(),
    client_host: v.string(),
    redirect_uris: v.array(v.string()),
    expires_at: v.number(),
  })
    .index("by_client_id", ["client_id"])
    .index("by_expires_at", ["expires_at"]),

  // How many documents each user has had fetched lately, one row each.
  oauth_fetch_limits: defineTable({
    owner_id,
    window_start: v.number(),
    count: v.number(),
  }).index("by_owner_id", ["owner_id"]),

  oauth_codes: defineTable({
    code_hash: v.string(),
    owner_id,
    client_id: v.string(),
    client_name: v.string(),
    client_host: v.string(),
    redirect_uri: v.string(),
    resource: v.string(),
    scopes: v.array(v.string()),
    code_challenge: v.string(),
    expires_at: v.number(),
    used_at: v.optional(v.number()),
    // Shared by every refresh token that comes of it.
    family_id: v.string(),
  })
    .index("by_code_hash", ["code_hash"])
    .index("by_expires_at", ["expires_at"]),

  // One grant: everything that came of one consent. Ending it is one write here, however many
  // tokens it has had, since every use of a token looks at its family first.
  oauth_families: defineTable({
    family_id: v.string(),
    owner_id,
    client_id: v.string(),
    client_name: v.string(),
    client_host: v.string(),
    resource: v.string(),
    scopes: v.array(v.string()),
    created_at: v.number(),
    // When its newest refresh token was made.
    last_used_at: v.number(),
    revoked_at: v.optional(v.number()),
  })
    .index("by_family_id", ["family_id"])
    .index("by_owner_id", ["owner_id"])
    .index("by_last_used_at", ["last_used_at"]),

  oauth_refresh_tokens: defineTable({
    token_hash: v.string(),
    family_id: v.string(),
    owner_id,
    client_id: v.string(),
    client_name: v.string(),
    client_host: v.string(),
    resource: v.string(),
    scopes: v.array(v.string()),
    expires_at: v.number(),
    // Traded for a newer one. It is kept, since using it again gives a thief away.
    rotated_at: v.optional(v.number()),
    last_used_at: v.optional(v.number()),
    created_at: v.number(),
  })
    .index("by_token_hash", ["token_hash"])
    .index("by_owner_id", ["owner_id"])
    .index("by_expires_at", ["expires_at"]),
});
