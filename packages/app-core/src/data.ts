import type { SyncedTable } from "@cal/backend/sync";
import type { LocalStore, NewRow, Row, RowPatch } from "@cal/sync";
import type { SerializedEntry } from "./history";
import type { ApplicableProposal, ProposalOptions } from "./proposals";

/**
 * What must outlive this process for proposals to stay single-use: which were applied, and
 * which uuids were deleted for good.
 */
export interface ProposalLedger {
  isApplied(proposalId: string): Promise<boolean>;
  // Called once a transaction's writes are made, with every proposal it applied. Marks all
  // of them or, by throwing, none; the writes are then rolled back.
  markApplied(proposalIds: readonly string[]): Promise<void>;
  isDeleted(table: SyncedTable, uuid: string): Promise<boolean>;
  // Optional cross-History lock for a shared local store so concurrent History instances
  // cannot interleave proposal checks and writes.
  serialize?<R>(fn: () => Promise<R>): Promise<R>;
}

const storeQueues = new WeakMap<LocalStore, Promise<unknown>>();

function serializeStore<R>(store: LocalStore, fn: () => Promise<R>): Promise<R> {
  const prev = storeQueues.get(store) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  storeQueues.set(
    store,
    run.catch(() => undefined),
  );
  return run;
}

/**
 * How the UI reads and writes the user's records, whatever the platform. On iOS it is
 * the LocalStore itself (`storeSource`); in Electron the store lives in the main
 * process and the window reaches it over IPC. Reads return whole tables: a personal
 * calendar holds thousands of rows at most, and views filter in memory.
 */
export interface DataSource {
  list<T extends SyncedTable>(table: T): Promise<Row<T>[]>;
  get<T extends SyncedTable>(table: T, uuid: string): Promise<Row<T> | undefined>;
  insert<T extends SyncedTable>(table: T, row: NewRow<T>): Promise<string>;
  update<T extends SyncedTable>(table: T, uuid: string, patch: RowPatch<T>): Promise<boolean>;
  remove(table: SyncedTable, uuid: string): Promise<boolean>;
  // Calls `listener` with the tables that changed, after local or synced writes.
  subscribe(listener: (tables: readonly SyncedTable[]) => void): () => void;
  // Without one, History remembers used proposals only for as long as it lives.
  ledger?: ProposalLedger;
  // Checks and makes a proposal's changes in one go that no other writer, another window
  // included, can get between, and resolves with how to undo them. Without one, `History`
  // does it write by write.
  applyProposal?(proposal: ApplicableProposal, options?: ProposalOptions): Promise<SerializedEntry>;
}

// A DataSource over a LocalStore in the same process.
export const storeSource = (
  store: LocalStore,
): DataSource & Required<Pick<DataSource, "ledger">> => ({
  list: async (table) => store.list(table),
  get: async (table, uuid) => store.get(table, uuid),
  insert: async (table, row) => store.insert(table, row),
  update: async (table, uuid, patch) => store.update(table, uuid, patch),
  remove: async (table, uuid) => store.remove(table, uuid),
  subscribe: (listener) => store.subscribe(({ tables }) => listener([...tables])),
  ledger: {
    isApplied: async (id) => store.isProposalApplied(id),
    markApplied: async (ids) => store.markProposalsApplied(ids),
    isDeleted: async (table, uuid) => store.isDeleted(table, uuid),
    serialize: (fn) => serializeStore(store, fn),
  },
});
