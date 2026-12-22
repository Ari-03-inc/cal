import { type SyncedTable, syncedTables } from "@cal/backend/sync";
import type { CollectionPrecondition } from "./types";

/**
 * A record's contents as text, the same wherever it is worked out: every synced field, in
 * alphabetical order, leaving out empty ones and anything only the server or a device adds.
 */
export function fingerprint(table: SyncedTable, row: object) {
  const fields = new Map<string, unknown>(Object.entries(row));
  return JSON.stringify(
    Object.keys(syncedTables[table])
      .sort()
      .flatMap((field) => {
        const value = fields.get(field) ?? null;
        return value === null ? [] : [[field, value]];
      }),
  );
}

/**
 * Whether `row` is one of the rows `where` and `window` pick out. The compiler and
 * whoever applies the proposal both use this, so they always compare the same set.
 */
export function inCollection(
  { where = {}, window }: Pick<CollectionPrecondition, "where" | "window">,
  row: object,
) {
  const fields = new Map<string, unknown>(Object.entries(row));
  if (Object.entries(where).some(([field, value]) => fields.get(field) !== value)) return false;
  if (!window) return true;
  const [start, end] = ["start_at", "end_at"].map((field) => Date.parse(String(fields.get(field))));
  return start !== undefined && end !== undefined && start < window.end && end > window.start;
}
