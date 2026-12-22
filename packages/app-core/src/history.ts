import type { SyncedTable } from "@cal/backend/sync";
import type { NewRow, RowPatch, SqlValue } from "@cal/sync";
import type { DataSource, ProposalLedger } from "./data";

type Fields = Record<string, SqlValue>;

// A recorded write to one of Cal's tables, kept as plain data so undo can replay its
// inverse later, and so it can be stored or sent between processes.
export type TableOp =
  // `dangling` names the row's list fields (see `LIST_FIELDS`) whose record was already gone.
  | { kind: "insert"; table: SyncedTable; row: Fields; dangling?: string[] }
  | { kind: "update"; table: SyncedTable; uuid: string; patch: Fields }
  | { kind: "remove"; table: SyncedTable; uuid: string };

// An undo step made only of table writes: `ops` are the inverses, in the order the
// writes they reverse were made.
export interface SerializedEntry {
  label: string;
  ops: TableOp[];
}

// A change outside Cal's tables (e.g. a device calendar event) with its own do/undo.
export interface ExternalChange {
  run: () => Promise<void>;
  inverse: () => Promise<void>;
}

type Op = TableOp | ({ kind: "external" } & ExternalChange);

interface Entry {
  id: number;
  label: string;
  ops: Op[];
}

// The fields that refer to another record, and its table.
const PARENTS = {
  task_uuid: "tasks",
  habit_uuid: "habits",
  project_uuid: "projects",
  area_uuid: "areas",
} as const satisfies Record<string, SyncedTable>;

// Parents a record can do without: it is only listed under them. A sync can leave a to-do
// pointing at a project deleted elsewhere, and deleting that to-do must still be undoable.
const LIST_FIELDS: ReadonlySet<string> = new Set(["project_uuid", "area_uuid"]);
export const isListField = (field: string) => LIST_FIELDS.has(field);

// The records `row` refers to, by field.
export const parentsOf = (row: Fields) =>
  Object.entries(PARENTS).flatMap(([field, table]) => {
    const uuid = row[field];
    return typeof uuid === "string" ? [{ field, table, uuid }] : [];
  });

// What every transaction of one History shares.
interface Shared {
  // Restored records' old uuids to their new ones; see `Writer.apply`.
  aliases: Map<string, string>;
  // "table/uuid" of every record deleted, by any step, undo or rollback. The server never
  // brings one back, so none of these uuids can be inserted again.
  deleted: Set<string>;
  applied: Set<string>;
  ledger?: ProposalLedger;
}

// The current uuid of a record that may have been restored under a new one.
function resolveUuid(aliases: ReadonlyMap<string, string>, uuid: string): string {
  const next = aliases.get(uuid);
  return next === undefined ? uuid : resolveUuid(aliases, next);
}

// A replayed write found its record, or one it belongs to, gone.
class MissingRecordError extends Error {}

/**
 * A step can't be undone or redone because records it needs are gone, usually deleted on
 * another device. Trying again won't help; `discardNextUndo` or `discardNextRedo` drops the
 * step so older ones can be reached.
 */
export class HistoryStaleError extends Error {
  override readonly name = "HistoryStaleError";

  constructor(
    // The step's label.
    readonly label: string,
    readonly reason: string,
    // Identifies the specific failed entry so `discardNextUndo` / `discardNextRedo`
    // cannot accidentally drop a newer step that landed concurrently.
    readonly entryId?: number,
  ) {
    super(`"${label}" can't be reversed: ${reason}`);
  }
}

/** Undoing part of a step failed too, so some of its writes are still there. */
export class RollbackError extends Error {
  override readonly name = "RollbackError";

  // `failures` says why each change couldn't be reversed; `cause` is the first error.
  constructor(
    readonly failures: readonly unknown[],
    cause: unknown,
  ) {
    super(`Couldn't roll back ${failures.length} of the step's changes`, { cause });
  }
}

/**
 * Writes made through a History transaction. Each write records its inverse, so the
 * whole transaction can be undone as one step (⌘Z).
 */
export class Writer {
  readonly inverses: Op[] = [];
  // Proposals applied in this transaction, which count only once it succeeds.
  readonly proposals = new Set<string>();

  constructor(
    private readonly source: DataSource,
    private readonly shared: Shared,
  ) {}

  async insert<T extends SyncedTable>(table: T, row: NewRow<T>) {
    const uuid = await this.source.insert(table, this.remap(row));
    this.inverses.push({ kind: "remove", table, uuid });
    return uuid;
  }

  async update<T extends SyncedTable>(table: T, uuid: string, patch: RowPatch<T>) {
    const id = this.resolve(uuid);
    const current: Record<string, unknown> | undefined = await this.source.get(table, id);
    if (!current) return false;
    const previous = fieldsOf(current, Object.keys(patch));
    const changed = await this.source.update(table, id, this.remap(patch));
    if (changed) this.inverses.push({ kind: "update", table, uuid: id, patch: previous });
    return changed;
  }

  async remove(table: SyncedTable, uuid: string) {
    const id = this.resolve(uuid);
    const current: Record<string, unknown> | undefined = await this.source.get(table, id);
    if (!current) return false;
    const row = fieldsOf(current);
    const dangling = (await this.missingParents(row)).filter(isListField);
    if (!(await this.source.remove(table, id))) return false;
    this.inverses.push({ kind: "insert", table, row, ...(dangling.length && { dangling }) });
    this.shared.deleted.add(`${table}/${id}`);
    return true;
  }

  /**
   * Makes a change outside Cal's tables (`apply`) as part of this step, with `revert`
   * to undo it, e.g. moving a device calendar event and moving it back.
   */
  async external(apply: () => Promise<void>, revert: () => Promise<void>) {
    await apply();
    this.inverses.push({ kind: "external", run: revert, inverse: apply });
  }

  /*
   * Replays a recorded op. Deletes are final on the server, so a removed record comes
   * back under a new uuid; `aliases` maps the old uuid to the new one. Every write
   * resolves uuids and `*_uuid` references through it, so older undo steps and ids the
   * UI still holds keep pointing at the restored record. Resolves false, with nothing
   * written, when the record to change is gone, or when one that a restored record belongs
   * to is. `exact` skips that last check: a rollback puts back whatever was there.
   */
  async apply(op: Op, exact = false): Promise<boolean> {
    if (op.kind === "external") {
      await this.external(op.run, op.inverse);
      return true;
    }
    if (op.kind === "remove") return this.remove(op.table, op.uuid);
    if (op.kind === "update") return this.update(op.table, op.uuid, op.patch);
    if (!exact) {
      const missing = await this.missingParents(op.row);
      if (missing.some((field) => !op.dangling?.includes(field))) return false;
    }
    const { uuid, created_at, updated_at, ...fields } = op.row;
    // Recorded rows are plain data; the store checks field types again on insert.
    const restored = await this.insert(op.table, fields as NewRow<SyncedTable>);
    if (typeof uuid === "string") this.shared.aliases.set(uuid, restored);
    return true;
  }

  // Whether a proposal was already applied, even if undone since.
  async isApplied(proposalId: string) {
    const { applied, ledger } = this.shared;
    if (this.proposals.has(proposalId) || applied.has(proposalId)) return true;
    return (await ledger?.isApplied(proposalId)) ?? false;
  }

  // Whether a record with this exact uuid was deleted, so it can't be inserted again.
  async isDeleted(table: SyncedTable, uuid: string) {
    const { deleted, ledger } = this.shared;
    return deleted.has(`${table}/${uuid}`) || ((await ledger?.isDeleted(table, uuid)) ?? false);
  }

  // The current uuid of a record that may have been restored under a new one.
  resolve(uuid: string) {
    return resolveUuid(this.shared.aliases, uuid);
  }

  // The fields of `row` that refer to a record that isn't there.
  private async missingParents(row: Fields) {
    const missing: string[] = [];
    for (const { field, table, uuid } of parentsOf(row))
      if (!(await this.source.get(table, this.resolve(uuid)))) missing.push(field);
    return missing;
  }

  private remap<R extends object>(fields: R): R {
    const remapped = Object.fromEntries(
      Object.entries(fields).map(([key, value]) => [
        key,
        key.endsWith("_uuid") && typeof value === "string" ? this.resolve(value) : value,
      ]),
    );
    // Same keys, and string values stay strings.
    return remapped as R;
  }
}

const toSql = (value: unknown): SqlValue =>
  typeof value === "string" || typeof value === "number" ? value : null;

// A record's values as an undo step keeps them: all of them, or those of `keys`.
export const fieldsOf = (
  record: Record<string, unknown>,
  keys: readonly string[] = Object.keys(record),
): Fields => Object.fromEntries(keys.map((key) => [key, toSql(record[key])]));

const rowId = (op: TableOp) => (op.kind === "insert" ? op.row.uuid : op.uuid);

/**
 * Undo and redo for the user's edits. Every UI write goes through `transact`, which
 * runs writes one transaction at a time and records how to reverse them. Undoing
 * replays the inverses, and the inverse of that becomes the redo step. Every step, undo
 * and redo happens whole or not at all: a failure partway reverses what was done.
 */
export class History {
  private readonly undos: Entry[] = [];
  private redos: Entry[] = [];
  private readonly shared: Shared;
  private readonly listeners = new Set<() => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private nextEntryId = 1;

  constructor(
    readonly source: DataSource,
    private readonly limit = 200,
    ledger: ProposalLedger | undefined = source.ledger,
  ) {
    this.shared = { aliases: new Map(), deleted: new Set(), applied: new Set(), ledger };
  }

  /**
   * Runs `fn`'s writes as one undoable step named `label` (e.g. "Move Block"). If `fn`
   * throws, the writes it had made are reversed first and no step is added.
   */
  transact<R>(label: string, fn: (writer: Writer) => Promise<R>) {
    return this.serial(async () => {
      const writer = new Writer(this.source, this.shared);
      let result: R;
      try {
        result = await fn(writer);
        if (writer.proposals.size) await this.shared.ledger?.markApplied([...writer.proposals]);
      } catch (error) {
        await this.rollBack(writer, error);
        throw error;
      }
      for (const id of writer.proposals) this.shared.applied.add(id);
      this.push({ id: this.nextEntryId++, label, ops: writer.inverses });
      return result;
    });
  }

  /**
   * Adds an undo step for writes already made outside `transact`, e.g. by another
   * process. `ops` are their inverses, in the order the writes were made.
   */
  record({ label, ops }: SerializedEntry): void {
    const opsCopy = [...ops];
    void this.serial(async () => this.push({ id: this.nextEntryId++, label, ops: opsCopy }));
  }

  /**
   * Runs `work`, which makes its writes somewhere else in one go, in turn with this
   * History's own steps, and adds the undo step it resolves with. If it rejects, it wrote
   * nothing and there is no step. `external` is a change that goes with it: made first,
   * taken back if `work` rejects, and part of the same step.
   */
  adopt(work: () => Promise<SerializedEntry>, external?: ExternalChange): Promise<void> {
    const step = async () => {
      await external?.run();
      let entry: SerializedEntry;
      try {
        entry = await work();
      } catch (error) {
        await external?.inverse();
        throw error;
      }
      const own: Op[] = external
        ? [{ kind: "external", run: external.inverse, inverse: external.run }]
        : [];
      this.push({ id: this.nextEntryId++, label: entry.label, ops: [...own, ...entry.ops] });
    };
    const run = this.queue.then(step, step);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Reverses the last step and resolves to its label. If a change can't be reversed this
   * throws, having put back what it had done, and the step stays where it was: a
   * `HistoryStaleError` when a record it needs is gone, else the error itself, which may
   * not happen again. The same goes for `redo`. With `expectedEntryId` it does nothing once
   * another step is the last, even one that landed while this waited its turn.
   */
  undo(expectedEntryId?: number) {
    return this.serial(async () => {
      if (expectedEntryId !== undefined && this.undos.at(-1)?.id !== expectedEntryId)
        return undefined;
      return this.replay(this.undos, this.redos);
    });
  }

  redo() {
    return this.serial(() => this.replay(this.redos, this.undos));
  }

  /**
   * Drops the step `undo` would reverse, without reversing it, and resolves to its label.
   * For a step that threw `HistoryStaleError`, which would block the older ones for good.
   * Passing `expectedEntryId` ensures a newer step that landed concurrently is never dropped.
   */
  discardNextUndo(expectedEntryId?: number) {
    return this.serial(async () => this.discard(this.undos, expectedEntryId));
  }

  discardNextRedo(expectedEntryId?: number) {
    return this.serial(async () => this.discard(this.redos, expectedEntryId));
  }

  // The uuid a record has now, if undo or redo restored it under a new one.
  resolve(uuid: string) {
    return resolveUuid(this.shared.aliases, uuid);
  }

  /**
   * Forgets every undo and redo step, e.g. when another account signs in: replaying a
   * step would write the previous account's data into the new one.
   */
  clear() {
    return this.serial(async () => {
      this.undos.length = 0;
      this.redos = [];
      this.shared.aliases.clear();
      this.emit();
    });
  }

  // The label of the step ⌘Z / ⇧⌘Z would reverse, for menus and toasts.
  get nextUndo() {
    return this.undos.at(-1)?.label;
  }

  // The id of that step, for an Undo button meant for it alone.
  get nextUndoId() {
    return this.undos.at(-1)?.id;
  }

  // The id of the step that made `change`, while it can be undone.
  undoIdOf(change: ExternalChange) {
    return this.undos.findLast(({ ops }) =>
      ops.some((op) => op.kind === "external" && op.inverse === change.run),
    )?.id;
  }

  get nextRedo() {
    return this.redos.at(-1)?.label;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // Adds a new step, which ends any chance to redo. A step with no writes is dropped.
  private push(entry: Entry) {
    if (!entry.ops.length) return;
    this.undos.push(entry);
    if (this.undos.length > this.limit) this.undos.shift();
    this.redos = [];
    this.emit();
  }

  private discard(entries: Entry[], expectedEntryId?: number) {
    const top = entries.at(-1);
    if (!top) return undefined;
    if (expectedEntryId !== undefined && top.id !== expectedEntryId) return undefined;
    entries.pop();
    this.emit();
    return top.label;
  }

  // Applies `ops` newest first. A record that's gone is a failure, not something to skip.
  private async reverse(
    writer: Writer,
    ops: readonly Op[],
    onFailure: (error: unknown) => void,
    exact = false,
  ) {
    for (const op of [...ops].reverse()) {
      try {
        if (await writer.apply(op, exact)) continue;
        const what = op.kind === "external" ? "" : ` ${op.table}/${rowId(op)}`;
        const gone = op.kind === "insert" ? "a record it belongs to" : "it";
        throw new MissingRecordError(`Couldn't ${op.kind}${what}: ${gone} no longer exists`);
      } catch (error) {
        onFailure(error);
      }
    }
  }

  // Reverses a failed step's writes. One that can't be reversed doesn't stop the rest, but
  // is reported, since it leaves a partial write behind.
  private async rollBack(failed: Writer, cause: unknown) {
    const failures: unknown[] = [];
    const writer = new Writer(this.source, this.shared);
    await this.reverse(writer, failed.inverses, (error) => failures.push(error), true);
    if (failures.length) throw new RollbackError(failures, cause);
  }

  // Moves the last entry of `from` to `to`, inverted, once all of it has been replayed.
  private async replay(from: Entry[], to: Entry[]) {
    const entry = from.at(-1);
    if (!entry) return undefined;
    const writer = new Writer(this.source, this.shared);
    try {
      await this.reverse(writer, entry.ops, (error) => {
        throw error;
      });
    } catch (error) {
      await this.rollBack(writer, error);
      if (error instanceof MissingRecordError)
        throw new HistoryStaleError(entry.label, error.message, entry.id);
      throw error;
    }
    from.pop();
    to.push({ id: this.nextEntryId++, label: entry.label, ops: writer.inverses });
    this.emit();
    return entry.label;
  }

  // Resolves once every write queued so far has finished, whether or not it succeeded.
  // A window about to close waits on this so nothing under way is cut off.
  settled() {
    return this.queue.then(() => undefined);
  }

  private serial<R>(fn: () => Promise<R>) {
    const exclusive = this.shared.ledger?.serialize;
    const step = exclusive ? () => exclusive(fn) : fn;
    const run = this.queue.then(step, step);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }
}
