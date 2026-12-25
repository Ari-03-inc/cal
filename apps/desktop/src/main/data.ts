import type { ApplicableProposal, DataSource } from "@cal/app-core";
import type { DataCall } from "../shared/api";

/*
 * What windows may do with the synced records. They read all of them, but a meeting's summary
 * is sent or removed only through main/meetings/publisher.ts, which checks that the user
 * allowed it first.
 */

const readOnly = (table: string) => {
  if (table === "meeting_notes")
    throw new Error("Synced summaries can only be changed from Meeting Notes.");
};

export const checkProposalTables = ({ changes }: ApplicableProposal) => {
  for (const { table } of changes) readOnly(table);
};

export const dataHandler =
  (data: DataSource & Required<Pick<DataSource, "ledger">>) => (call: DataCall) => {
    switch (call.method) {
      case "list":
        return data.list(...call.args);
      case "get":
        return data.get(...call.args);
      case "insert":
        readOnly(call.args[0]);
        return data.insert(...call.args);
      case "update":
        readOnly(call.args[0]);
        return data.update(...call.args);
      case "remove":
        readOnly(call.args[0]);
        return data.remove(...call.args);
      case "isApplied":
        return data.ledger.isApplied(...call.args);
      case "markApplied":
        return data.ledger.markApplied(...call.args);
      case "isDeleted":
        return data.ledger.isDeleted(...call.args);
    }
  };
