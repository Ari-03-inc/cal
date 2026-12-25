import type { SyncedRow } from "@cal/backend/sync";
import { fingerprint, inCollection } from "./collections";
import type {
  CalSnapshot,
  CollectionPrecondition,
  IntentTable,
  ProposedChange,
  RecordFields,
  RecordPrecondition,
} from "./types";

type Rows = { [T in IntentTable]: Map<string, SyncedRow<T>> };
type Stamps = "uuid" | "created_at" | "updated_at";
type NewFields<T extends IntentTable> = Omit<SyncedRow<T>, Stamps>;
// `null` clears a field; `undefined` leaves it alone.
type Patch<T extends IntentTable> = {
  [K in keyof NewFields<T>]?: NewFields<T>[K] | null;
};

// Parents before the records that refer to them. Inserts are applied in this order and
// removes in reverse, so undoing either restores a parent before its children.
const ORDER: readonly IntentTable[] = [
  "areas",
  "projects",
  "tasks",
  "habits",
  "time_blocks",
  "habit_entries",
  "habit_pauses",
];

const STAMPS: ReadonlySet<string> = new Set<Stamps>(["uuid", "created_at", "updated_at"]);

const index = <R extends { uuid: string }>(rows: readonly R[]) =>
  new Map(rows.map((row) => [row.uuid, row]));

const indexAll = (snapshot: CalSnapshot): Rows => ({
  areas: index(snapshot.areas),
  projects: index(snapshot.projects),
  tasks: index(snapshot.tasks),
  time_blocks: index(snapshot.time_blocks),
  habits: index(snapshot.habits),
  habit_entries: index(snapshot.habit_entries),
  habit_pauses: index(snapshot.habit_pauses),
});

// A record's own fields, without the stamps the store sets.
function fieldsOf(row: object): RecordFields {
  const fields: RecordFields = {};
  for (const [key, value] of Object.entries(row)) {
    if (!STAMPS.has(key) && (typeof value === "string" || typeof value === "number"))
      fields[key] = value;
  }
  return fields;
}

// Only the fields that differ, on each side; undefined when none do.
function difference(before: RecordFields, after: RecordFields) {
  const old: RecordFields = {};
  const next: RecordFields = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if ((before[key] ?? null) === (after[key] ?? null)) continue;
    old[key] = before[key] ?? null;
    next[key] = after[key] ?? null;
  }
  return Object.keys(next).length ? { before: old, after: next } : undefined;
}

interface Touched {
  table: IntentTable;
  uuid: string;
  summaries: Set<string>;
  reason?: string;
}

/**
 * A working copy of the user's records. Intents edit it one after another, each seeing
 * the ones before; `changes` then compares it with the original, so a record touched
 * twice still gives one change, and one made and deleted again gives none.
 */
export class Draft {
  private readonly original: Rows;
  private readonly rows: Rows;
  private readonly touched = new Map<string, Touched>();
  private readonly created: string[] = [];
  private readonly reads = new Map<string, { table: IntentTable; uuid: string }>();
  private readonly collections = new Map<string, Omit<CollectionPrecondition, "expected">>();

  constructor(
    snapshot: CalSnapshot,
    private readonly now: number,
    readonly newId: () => string,
  ) {
    this.original = indexAll(snapshot);
    this.rows = indexAll(snapshot);
  }

  list<T extends IntentTable>(table: T): SyncedRow<T>[] {
    return [...this.rows[table].values()];
  }

  get<T extends IntentTable>(table: T, uuid: string): SyncedRow<T> | undefined {
    return this.rows[table].get(uuid);
  }

  // Notes that the outcome depends on this record, so the proposal is stale once it
  // changes. Records made in this draft don't exist elsewhere yet and are ignored.
  read(table: IntentTable, uuid: string) {
    if (this.original[table].has(uuid)) this.reads.set(`${table}/${uuid}`, { table, uuid });
  }

  // Notes that the outcome depends on exactly which rows these are.
  readAll(collection: Omit<CollectionPrecondition, "expected">) {
    this.collections.set(JSON.stringify(collection), collection);
  }

  /**
   * Orders records the same way every time the same request is compiled: existing ones by
   * uuid, then new ones as they were made, whose uuids are random.
   */
  orderKey(uuid: string) {
    const at = this.created.indexOf(uuid);
    return at < 0 ? `0:${uuid}` : `1:${String(at).padStart(6, "0")}`;
  }

  insert<T extends IntentTable>(
    table: T,
    fields: NewFields<T>,
    summary: string,
    reason?: string,
  ): string {
    const uuid = this.newId();
    const row = { ...fields, uuid, created_at: this.now, updated_at: this.now };
    // The stamps complete the row, which TypeScript can't see through a generic Omit.
    this.rows[table].set(uuid, row as unknown as SyncedRow<T>);
    this.created.push(uuid);
    this.touch(table, uuid, summary, reason);
    return uuid;
  }

  update<T extends IntentTable>(
    table: T,
    uuid: string,
    patch: Patch<T>,
    summary: string,
    reason?: string,
  ) {
    const current = this.rows[table].get(uuid);
    if (!current) return;
    const given = Object.entries(patch).filter(([, value]) => value !== undefined);
    const merged = { ...current, ...Object.fromEntries(given) };
    const row = Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== null));
    // Same fields as `current`, minus optional ones a null cleared.
    this.rows[table].set(uuid, row as SyncedRow<T>);
    if (difference(fieldsOf(current), fieldsOf(row))) this.touch(table, uuid, summary, reason);
  }

  remove(table: IntentTable, uuid: string, summary: string) {
    if (!this.rows[table].delete(uuid)) return;
    this.touched.delete(`${table}/${uuid}`);
    this.touch(table, uuid, summary);
  }

  changes() {
    const inserts: ProposedChange[] = [];
    const updates: ProposedChange[] = [];
    const removes: ProposedChange[] = [];
    const preconditions = new Map<string, RecordPrecondition>();
    for (const { table, uuid, summaries, reason } of this.touched.values()) {
      const before = this.original[table].get(uuid);
      const after = this.rows[table].get(uuid);
      const base = { table, uuid, summary: [...summaries].join("; "), ...(reason && { reason }) };
      if (before && after) {
        const changed = difference(fieldsOf(before), fieldsOf(after));
        if (!changed) continue;
        updates.push({ kind: "update", ...base, ...changed });
      } else if (after) inserts.push({ kind: "insert", ...base, after: fieldsOf(after) });
      else if (before) removes.push({ kind: "remove", ...base, before: fieldsOf(before) });
      else continue;
      preconditions.set(`${table}/${uuid}`, this.precondition(table, uuid));
    }
    // With nothing to apply, nothing can make it stale.
    if (!inserts.length && !updates.length && !removes.length)
      return { changes: [], preconditions: [], collectionPreconditions: [] };

    for (const [key, { table, uuid }] of this.reads)
      preconditions.set(key, this.precondition(table, uuid));
    // Nothing outside this draft can refer to a record it made.
    const created = new Set(this.created);
    const collectionPreconditions = [...this.collections.values()]
      .filter(({ where = {} }) => !Object.values(where).some((value) => created.has(value)))
      .map((collection) => ({
        ...collection,
        expected: [...this.original[collection.table].values()]
          .filter((row) => inCollection(collection, row))
          .map((row) => ({
            uuid: row.uuid,
            updatedAt: row.updated_at,
            fingerprint: fingerprint(collection.table, row),
          })),
      }));
    const rank = new Map<string, number>(ORDER.map((table, at) => [table, at]));
    const byRank = (a: ProposedChange, b: ProposedChange) =>
      (rank.get(a.table) ?? 0) - (rank.get(b.table) ?? 0);
    inserts.sort(byRank);
    removes.sort((a, b) => byRank(b, a));
    return {
      changes: [...inserts, ...updates, ...removes],
      preconditions: [...preconditions.values()],
      collectionPreconditions,
    };
  }

  private precondition(table: IntentTable, uuid: string): RecordPrecondition {
    const row = this.original[table].get(uuid);
    return {
      table,
      uuid,
      expectedUpdatedAt: row?.updated_at ?? null,
      expectedFingerprint: row ? fingerprint(table, row) : null,
    };
  }

  // Remembers what was done to a record, so a reviewer sees every edit folded into it.
  private touch(table: IntentTable, uuid: string, summary: string, reason?: string) {
    const key = `${table}/${uuid}`;
    const entry: Touched = this.touched.get(key) ?? { table, uuid, summaries: new Set() };
    entry.summaries.add(summary);
    // Only the last edit's: a block moved again isn't where the scheduler put it.
    entry.reason = reason;
    this.touched.set(key, entry);
  }
}
