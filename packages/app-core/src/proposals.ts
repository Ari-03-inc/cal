import type { SyncedTable } from "@cal/backend/sync";
import { fingerprint, inCollection, type Proposal } from "@cal/intents";
import type { LocalStore, NewRow } from "@cal/sync";
import { fieldsOf, isListField, parentsOf, type SerializedEntry, type TableOp } from "./history";

/*
 * Applying a proposal: what must still hold before any of it is written, and doing it in
 * one database transaction where the store is at hand (Electron's main process).
 */

// The parts of a proposal that applying it needs.
export type ApplicableProposal = Pick<
  Proposal,
  | "id"
  | "label"
  | "preconditions"
  | "collectionPreconditions"
  | "changes"
  | "requiresLocalFinalization"
>;

export interface ProposalOptions {
  // Applies block times chosen without seeing every calendar, clashes and all. Only for a
  // user who was told so and agreed.
  allowPartialCoverage?: boolean;
}

/** Block times were chosen without seeing every calendar; compile the intents again here. */
export class ProposalRequiresLocalFinalizationError extends Error {
  override readonly name = "ProposalRequiresLocalFinalizationError";

  constructor() {
    super("This proposal was planned without seeing every calendar, so it must be planned again");
  }
}

/** The proposal, or a uuid it would insert, was used before; `recompileProposal` makes a new one. */
export class ProposalReusedError extends Error {
  override readonly name = "ProposalReusedError";
}

/** What a proposal was based on changed after it was made, so it may no longer make sense. */
export class ProposalStaleError extends Error {
  override readonly name = "ProposalStaleError";

  constructor(readonly records: readonly { table: SyncedTable; uuid: string }[]) {
    super("The records this proposal is based on have changed since it was made");
  }
}

type StoredRow = { uuid: string; updated_at: number };

// The records as they are now.
export interface ProposalRecords {
  isApplied(proposalId: string): boolean;
  isDeleted(table: SyncedTable, uuid: string): boolean;
  get(table: SyncedTable, uuid: string): StoredRow | undefined;
  list(table: SyncedTable): readonly StoredRow[];
}

// Throws unless `proposal` can be applied to `records` as they are.
export function checkProposal(
  proposal: ApplicableProposal,
  { allowPartialCoverage = false }: ProposalOptions,
  records: ProposalRecords,
) {
  const { id, preconditions, collectionPreconditions, changes } = proposal;
  if (proposal.requiresLocalFinalization && !allowPartialCoverage)
    throw new ProposalRequiresLocalFinalizationError();
  if (records.isApplied(id)) throw new ProposalReusedError("This proposal was already applied");
  const inserts = changes.filter((change) => change.kind === "insert");
  for (const { table, uuid } of inserts) {
    if (records.isDeleted(table, uuid))
      throw new ProposalReusedError(`The new record ${table}/${uuid} was already deleted once`);
  }

  const stale = new Map<string, { table: SyncedTable; uuid: string }>();
  const flag = (table: SyncedTable, uuid: string) => stale.set(`${table}/${uuid}`, { table, uuid });
  for (const { table, uuid, expectedUpdatedAt, expectedFingerprint } of preconditions) {
    const current = records.get(table, uuid);
    if (
      (current?.updated_at ?? null) !== expectedUpdatedAt ||
      (current ? fingerprint(table, current) : null) !== expectedFingerprint
    )
      flag(table, uuid);
  }
  for (const collection of collectionPreconditions) {
    const { table } = collection;
    const expected = new Map(collection.expected.map((each) => [each.uuid, each]));
    for (const row of records.list(table)) {
      if (!inCollection(collection, row)) continue;
      const then = expected.get(row.uuid);
      if (then?.updatedAt !== row.updated_at || then.fingerprint !== fingerprint(table, row))
        flag(table, row.uuid);
      expected.delete(row.uuid);
    }
    // Gone, or no longer among these rows.
    for (const uuid of expected.keys()) flag(table, uuid);
  }
  if (stale.size) throw new ProposalStaleError([...stale.values()]);
  for (const { table, uuid } of inserts) {
    if (records.get(table, uuid))
      throw new ProposalReusedError(`The new record ${table}/${uuid} already exists`);
  }
}

/**
 * Checks `proposal`, makes its changes and marks it used, all in one transaction of
 * `store`: whatever fails, nothing is written, and of two windows applying changes based
 * on the same records the second finds them stale. Returns the undo step.
 */
export function applyToStore(
  store: LocalStore,
  proposal: ApplicableProposal,
  options: ProposalOptions = {},
): SerializedEntry {
  return store.transaction(() => {
    checkProposal(proposal, options, {
      isApplied: (id) => store.isProposalApplied(id),
      isDeleted: (table, uuid) => store.isDeleted(table, uuid),
      get: (table, uuid) => store.get(table, uuid),
      list: (table) => store.list(table),
    });
    const ops: TableOp[] = [];
    for (const change of proposal.changes) {
      const { table, uuid } = change;
      if (change.kind === "insert") {
        // A proposal's fields are plain data; the store checks their types on insert.
        store.insert(table, { ...change.after, uuid } as NewRow<SyncedTable>);
        ops.push({ kind: "remove", table, uuid });
        continue;
      }
      const current = store.get(table, uuid);
      if (!current) throw new ProposalStaleError([{ table, uuid }]);
      if (change.kind === "update") {
        store.update(table, uuid, change.after);
        const patch = fieldsOf({ ...current }, Object.keys(change.after));
        ops.push({ kind: "update", table, uuid, patch });
      } else {
        const row = fieldsOf({ ...current });
        const dangling = parentsOf(row)
          .filter((parent) => isListField(parent.field) && !store.get(parent.table, parent.uuid))
          .map(({ field }) => field);
        store.remove(table, uuid);
        ops.push({ kind: "insert", table, row, ...(dangling.length && { dangling }) });
      }
    }
    store.markProposalsApplied([proposal.id]);
    return { label: proposal.label, ops };
  });
}

// How applying a proposal went, as plain data: an error loses its class between processes.
export type ProposalReply =
  | { ok: true; entry: SerializedEntry }
  | {
      ok: false;
      name: string;
      message: string;
      records?: readonly { table: SyncedTable; uuid: string }[];
    };

export function proposalReply(apply: () => SerializedEntry): ProposalReply {
  try {
    return { ok: true, entry: apply() };
  } catch (error) {
    if (!(error instanceof Error)) return { ok: false, name: "Error", message: String(error) };
    const { name, message } = error;
    const records = error instanceof ProposalStaleError ? error.records : undefined;
    return { ok: false, name, message, ...(records && { records }) };
  }
}

// The undo step in `reply`, or throws the error it stands for.
export function readProposalReply(reply: ProposalReply): SerializedEntry {
  if (reply.ok) return reply.entry;
  const { name, message, records = [] } = reply;
  if (name === "ProposalStaleError") throw new ProposalStaleError(records);
  if (name === "ProposalReusedError") throw new ProposalReusedError(message);
  if (name === "ProposalRequiresLocalFinalizationError")
    throw new ProposalRequiresLocalFinalizationError();
  throw new Error(message);
}
