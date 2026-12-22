import type { SyncedRow } from "@cal/backend/sync";
import type { IntentTable, McpScope } from "@cal/intents";
import {
  type CalendarView,
  type CalMcpBackend,
  type Interval,
  type StoredProposal,
  ToolError,
} from "@cal/mcp-server";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { utf8Bytes } from "../syncTables";

/*
 * One user's synced records as the MCP server reads and changes them. Device calendars never
 * leave the Mac, so there is only Cal's own schedule here, with the times the user is busy if
 * they share those, and no way to write an event.
 */

const store = internal.mcp.store;
const MISSING = "Apple/Google EventKit calendars";
// A document holds 1 MiB at most.
const MAX_PROPOSAL_BYTES = 900 * 1024;

const read = (json: string | null): StoredProposal | undefined =>
  json === null ? undefined : JSON.parse(json);

export function remoteBackend(
  ctx: Pick<ActionCtx, "runQuery" | "runMutation">,
  ownerId: Id<"users">,
  scopes: readonly McpScope[],
): CalMcpBackend {
  async function readTable<T extends IntentTable>(table: T): Promise<SyncedRow<T>[]> {
    const rows: unknown[] = [];
    let cursor: string | null = null;
    do {
      const page: { rows: unknown[]; next: string | null } = await ctx.runQuery(store.page, {
        ownerId,
        table,
        cursor,
      });
      rows.push(...page.rows);
      cursor = page.next;
    } while (cursor !== null);
    // The schema checked every row of `table`.
    return rows as SyncedRow<T>[];
  }

  return {
    origin: "remote_mcp",
    settings: () => ctx.runQuery(store.settings, { ownerId }),
    // The tables are read one after another, not in one transaction. A plan made from records
    // that changed in between fails its preconditions when it is committed.
    async snapshot() {
      const [areas, projects, tasks, time_blocks, habits, habit_entries, habit_pauses] =
        await Promise.all([
          readTable("areas"),
          readTable("projects"),
          readTable("tasks"),
          readTable("time_blocks"),
          readTable("habits"),
          readTable("habit_entries"),
          readTable("habit_pauses"),
        ]);
      return { areas, projects, tasks, time_blocks, habits, habit_entries, habit_pauses };
    },
    // Never "full": even shared busy times leave out hidden calendars, and may be hours old.
    async calendar({ start, end }) {
      const calOnly: CalendarView = {
        coverage: { level: "cal_only", missing: [MISSING] },
        events: [],
      };
      // Without the scope, not even whether they share any may show.
      if (!scopes.includes("schedule:read")) return calOnly;
      const slots: Interval[] | null = await ctx.runQuery(store.busySlots, {
        ownerId,
        start,
        end,
        now: Date.now(),
      });
      if (!slots) return calOnly;
      const iso = (ms: number) => new Date(ms).toISOString();
      return {
        coverage: { level: "partial", missing: [`${MISSING} (busy times only)`] },
        events: slots.map((slot) => ({ start: iso(slot.start), end: iso(slot.end), busy: true })),
      };
    },

    async saveProposal(proposal) {
      const json = JSON.stringify(proposal);
      if (utf8Bytes(json) > MAX_PROPOSAL_BYTES)
        throw new ToolError("INVALID_INPUT", "That is too much for one proposal. Split it up.");
      return read(await ctx.runMutation(store.saveProposal, { ownerId, json })) ?? proposal;
    },
    getProposal: async (proposalId) =>
      read(await ctx.runQuery(store.getProposal, { ownerId, proposalId })),
    getProposalByKey: async (key) =>
      read(await ctx.runQuery(store.getProposalByKey, { ownerId, key })),
    commitProposal: ({ proposalId, allowPartialCoverage, idempotencyKey }) =>
      ctx.runMutation(store.commitProposal, {
        ownerId,
        proposalId,
        allowPartialCoverage,
        idempotencyKey,
      }),

    // Missing, not refused, without the scope: the tools for it aren't even listed.
    ...(scopes.includes("meetings:read") && {
      meetings: {
        enabled: true,
        allowTranscripts: false,
        listNotes: (limit) => ctx.runQuery(store.listNotes, { ownerId, limit }),
        getNotes: async (meetingId) =>
          (await ctx.runQuery(store.getNotes, { ownerId, meetingId })) ?? undefined,
        async searchNotes(query, limit) {
          const words = query.toLowerCase().split(/\s+/).filter(Boolean);
          const matches: Awaited<
            ReturnType<NonNullable<CalMcpBackend["meetings"]>["searchNotes"]>
          >[number][] = [];
          let cursor: string | null = null;
          do {
            const page: { matches: typeof matches; next: string | null } = await ctx.runQuery(
              store.searchNotes,
              { ownerId, words, cursor },
            );
            matches.push(...page.matches);
            cursor = page.next;
          } while (cursor !== null && matches.length < limit);
          return matches.slice(0, limit);
        },
      },
    }),
  };
}
