import {
  applyToStore,
  ProposalReusedError,
  ProposalStaleError,
  type SerializedEntry,
} from "@cal/app-core";
import {
  type CommitOutcome,
  type CommitRequest,
  commitVerdict,
  isReusable,
  type StoredProposal,
} from "@cal/mcp-server";
import type { LocalStore, SqlDatabase } from "@cal/sync";
import { checkProposalTables } from "../data";

/*
 * Assistants' proposals, waiting for a yes or already applied. They are kept in a table of
 * their own in cal.sqlite, so that applying one and recording that it was applied are a single
 * transaction. The sync engine sends only what is in its outbox and never looks at this table.
 */

const HOUR_MS = 3_600_000;
// One that wasn't applied is kept a while longer, to be told apart from one that never was.
const KEEP_EXPIRED_MS = HOUR_MS;
// An applied one, for as long as its request may be retried.
const KEEP_APPLIED_MS = 30 * 24 * HOUR_MS;

export type McpProposalStore = ReturnType<typeof createProposalStore>;

// `db` is the database under `store`.
export function createProposalStore(db: SqlDatabase, store: LocalStore, now: () => number) {
  db.run(`CREATE TABLE IF NOT EXISTS _mcp_proposals (
    id TEXT PRIMARY KEY,
    account TEXT NOT NULL,
    idempotency_key TEXT,
    delete_at INTEGER NOT NULL,
    json TEXT NOT NULL
  )`);
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS _mcp_proposals_key
    ON _mcp_proposals (account, idempotency_key)`);

  // A proposal is about one account's records, and means nothing in another's.
  const account = () => store.user ?? "";
  const sweep = () => db.run("DELETE FROM _mcp_proposals WHERE delete_at <= ?", [now()]);
  const find = (column: "id" | "idempotency_key", value: string): StoredProposal | undefined => {
    const [row] = db.all(`SELECT json FROM _mcp_proposals WHERE account = ? AND ${column} = ?`, [
      account(),
      value,
    ]);
    // Only `put` writes these.
    return row && (JSON.parse(String(row.json)) as StoredProposal);
  };
  const put = (stored: StoredProposal) => {
    const { proposal, expiresAt, applied, idempotencyKey } = stored;
    const deleteAt = applied ? applied.at + KEEP_APPLIED_MS : expiresAt + KEEP_EXPIRED_MS;
    db.run(
      `INSERT INTO _mcp_proposals (id, account, idempotency_key, delete_at, json)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET delete_at = excluded.delete_at, json = excluded.json`,
      [proposal.id, account(), idempotencyKey ?? null, deleteAt, JSON.stringify(stored)],
    );
  };
  const withStatus = (
    stored: StoredProposal,
    status: StoredProposal["proposal"]["status"],
  ): StoredProposal => ({ ...stored, proposal: { ...stored.proposal, status } });
  const markStale = (id: string) => {
    const stored = find("id", id);
    if (stored) put(withStatus(stored, "stale"));
  };
  sweep();

  return {
    // For one that can't be applied any more.
    markStale,

    get(id: string) {
      sweep();
      return find("id", id);
    },

    getByKey(key: string) {
      sweep();
      return find("idempotency_key", key);
    },

    // Stores the proposal, or returns the one its key already stands for.
    save(stored: StoredProposal): StoredProposal {
      checkProposalTables(stored.proposal);
      return store.transaction(() => {
        sweep();
        const { idempotencyKey: key } = stored;
        const earlier = key === undefined ? undefined : find("idempotency_key", key);
        if (earlier && isReusable(earlier, now())) return earlier;
        // The key goes to the new one; the old can still be asked for by its id.
        if (earlier)
          db.run("UPDATE _mcp_proposals SET idempotency_key = NULL WHERE id = ?", [
            earlier.proposal.id,
          ]);
        put(stored);
        return stored;
      });
    },

    /**
     * Applies a proposal and records that it was, all or nothing, or says why not. `entry`
     * is the undo step, when something was applied just now.
     */
    commit(request: CommitRequest): { outcome: CommitOutcome; entry?: SerializedEntry } {
      const { proposalId, allowPartialCoverage, idempotencyKey } = request;
      try {
        return store.transaction(() => {
          const at = now();
          const stored = find("id", proposalId);
          const verdict = commitVerdict(stored, request, at);
          if (verdict || !stored) return { outcome: verdict ?? { status: "not_found" } };
          checkProposalTables(stored.proposal);
          const entry = applyToStore(store, stored.proposal, { allowPartialCoverage });
          put({ ...withStatus(stored, "applied"), applied: { at, idempotencyKey } });
          return { outcome: { status: "applied", appliedAt: at }, entry };
        });
      } catch (error) {
        if (!(error instanceof ProposalStaleError || error instanceof ProposalReusedError))
          throw error;
        // All of it was rolled back, and nothing else has run since: this only notes it.
        markStale(proposalId);
        return { outcome: { status: "stale" } };
      }
    },
  };
}
