import {
  type CalendarCoverage,
  type CalSnapshot,
  fingerprint,
  type IntentTable,
  inCollection,
  type McpScope,
  type Proposal,
} from "@cal/intents";
import {
  type CalendarEvent,
  type CalendarEventChange,
  type CalMcpBackend,
  commitVerdict,
  createMcpServer,
  handleMcpMessage,
  isReusable,
  type McpContext,
  type MeetingsBackend,
  type StoredProposal,
} from "../src";

type Row<T extends IntentTable> = CalSnapshot[T][number];
type Tables = { [T in IntentTable]: Row<T>[] };

// Wednesday 2026-10-28, 08:00 in Los Angeles. The tests themselves run in UTC.
export const zone = "America/Los_Angeles";
export const la = (time: string, day = 28) => `2026-10-${day}T${time}:00-07:00`;
const NOW = Date.parse(la("08:00"));

export const task = (uuid: string, fields: Partial<Row<"tasks">> = {}): Row<"tasks"> => ({
  uuid,
  created_at: 1,
  updated_at: 10,
  title: uuid,
  position: 0,
  when: "anytime",
  ...fields,
});
export const block = (
  uuid: string,
  task_uuid: string,
  start: string,
  end: string,
): Row<"time_blocks"> => ({
  uuid,
  created_at: 1,
  updated_at: 20,
  task_uuid,
  start_at: la(start),
  end_at: la(end),
  time_zone: zone,
  source: "scheduler",
});
export const habit = (uuid: string, fields: Partial<Row<"habits">> = {}): Row<"habits"> => ({
  uuid,
  created_at: Date.parse(la("09:00", 20)),
  updated_at: 30,
  title: uuid,
  kind: "check",
  schedule: "fixed",
  display: "strip",
  position: 0,
  ...fields,
});

/** A backend in memory that keeps the contract in types.ts, over the real compiler. */
export class MemoryBackend implements CalMcpBackend {
  origin: CalMcpBackend["origin"] = "local_mcp";
  coverage: CalendarCoverage = { level: "full" };
  events: CalendarEvent[] = [];
  now = NOW;
  // Record writes so far.
  writes = 0;
  readonly proposals = new Map<string, StoredProposal>();
  readonly eventChanges: CalendarEventChange[] = [];
  meetings?: MeetingsBackend;
  manageCalendarEvent?: CalMcpBackend["manageCalendarEvent"];
  readonly rows: Tables;

  constructor(rows: Partial<Tables> = {}) {
    this.rows = {
      areas: [],
      projects: [],
      tasks: [],
      time_blocks: [],
      habits: [],
      habit_entries: [],
      habit_pauses: [],
      ...rows,
    };
  }

  settings = async () => ({ timeZone: zone });
  snapshot = async () => structuredClone(this.rows);
  calendar = async () => ({ coverage: this.coverage, events: this.events });
  getProposal = async (id: string) => structuredClone(this.proposals.get(id));
  getProposalByKey = async (key: string) =>
    [...this.proposals.values()].findLast((each) => each.idempotencyKey === key);

  async saveProposal(stored: StoredProposal) {
    const { idempotencyKey: key } = stored;
    const earlier = key === undefined ? undefined : await this.getProposalByKey(key);
    if (earlier && isReusable(earlier, this.now)) return earlier;
    this.proposals.set(stored.proposal.id, structuredClone(stored));
    return stored;
  }

  async commitProposal(request: Parameters<CalMcpBackend["commitProposal"]>[0]) {
    const stored = this.proposals.get(request.proposalId);
    const verdict = commitVerdict(stored, request, this.now);
    if (verdict) return verdict;
    if (!stored) return { status: "not_found" as const };
    if (this.isStale(stored.proposal)) {
      stored.proposal.status = "stale";
      return { status: "stale" as const };
    }
    for (const change of stored.proposal.changes) this.apply(change);
    stored.proposal.status = "applied";
    stored.applied = { at: this.now, idempotencyKey: request.idempotencyKey };
    return { status: "applied" as const, appliedAt: this.now };
  }

  private table(name: string): { uuid: string; updated_at: number }[] {
    return this.rows[name as IntentTable];
  }

  private isStale({ preconditions, collectionPreconditions }: Proposal) {
    return (
      preconditions.some(({ table, uuid, expectedFingerprint }) => {
        const row = this.table(table).find((each) => each.uuid === uuid);
        return (row ? fingerprint(table, row) : null) !== expectedFingerprint;
      }) ||
      collectionPreconditions.some((collection) => {
        const print = (rows: { uuid: string; fingerprint: string }[]) =>
          JSON.stringify(rows.map((row) => [row.uuid, row.fingerprint]).sort());
        const rows = this.table(collection.table).filter((row) => inCollection(collection, row));
        const now = rows.map((row) => ({
          uuid: row.uuid,
          fingerprint: fingerprint(collection.table, row),
        }));
        return print(now) !== print(collection.expected);
      })
    );
  }

  private apply(change: Proposal["changes"][number]) {
    const rows = this.table(change.table);
    const at = rows.findIndex((row) => row.uuid === change.uuid);
    this.writes++;
    if (change.kind === "remove") rows.splice(at, 1);
    else {
      const stamps = { uuid: change.uuid, created_at: this.now, updated_at: this.now };
      const row = { ...(rows[at] ?? stamps), ...change.after, updated_at: this.now };
      const kept = Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null));
      rows.splice(at < 0 ? rows.length : at, 1, kept as typeof row);
    }
  }
}

export const serverFor = (backend: CalMcpBackend, onError?: (error: unknown) => void) =>
  createMcpServer({
    backend,
    version: "1.2.3",
    onError,
    now: () => new Date(backend instanceof MemoryBackend ? backend.now : NOW),
  });

/** A caller trusted with everything, as over a socket on the user's own Mac. */
export const local: McpContext = { trustedLocal: true };

export const ALL_SCOPES: readonly McpScope[] = [
  "tasks:read",
  "habits:read",
  "schedule:read",
  "proposals:create",
  "tasks:write",
  "habits:write",
  "schedule:write",
  "meetings:read",
  "meetings:transcripts:read",
];

/** What 2026-07-28 wants said with every request. */
export const modern = {
  _meta: {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
  },
};

// biome-ignore format: one object per line reads best
export const request = (method: string, params: object = {}) => ({ jsonrpc: "2.0", id: 1, method, params });

/** The result of one request, which must not be a protocol error. */
export async function ask<T = Record<string, unknown>>(
  backend: CalMcpBackend,
  method: string,
  params: object = {},
  context: McpContext = local,
) {
  const response = await handleMcpMessage(serverFor(backend), request(method, params), context);
  if (!response || !("result" in response))
    throw new Error(`${method} failed: ${JSON.stringify(response)}`);
  return response.result as T;
}

/** What a tool returned, which must not be an error. */
export async function call<T = Record<string, unknown>>(
  backend: CalMcpBackend,
  name: string,
  args: object = {},
  context: McpContext = local,
) {
  const result = await ask<{ isError: boolean; structuredContent: T }>(
    backend,
    "tools/call",
    { name, arguments: args },
    context,
  );
  if (result.isError) throw new Error(JSON.stringify(result.structuredContent));
  return result.structuredContent;
}

/** The `error` a tool refused with. */
export async function refusal(
  backend: CalMcpBackend,
  name: string,
  args: object = {},
  context: McpContext = local,
) {
  const result = await ask<{
    isError: boolean;
    structuredContent: { error: Record<string, unknown> };
  }>(backend, "tools/call", { name, arguments: args }, context);
  if (!result.isError) throw new Error(`${name} was not refused`);
  return result.structuredContent.error;
}

export async function toolNames(backend: CalMcpBackend) {
  const { tools } = await ask<{ tools: { name: string }[] }>(backend, "tools/list");
  return tools.map((tool) => tool.name);
}
