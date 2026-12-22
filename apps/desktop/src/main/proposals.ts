import {
  type ApplicableProposal,
  applyToStore,
  type ProposalOptions,
  type ProposalReply,
  proposalReply,
  type SerializedEntry,
} from "@cal/app-core";
import type { LocalStore } from "@cal/sync";
import { checkProposalTables } from "./data";

/*
 * Proposals from every window are applied here, over the one store they share. The checks
 * and the writes are one synchronous transaction, so nothing gets between them.
 */
export function applyFromWindow(
  store: LocalStore,
  proposal: ApplicableProposal,
  options: ProposalOptions | undefined,
  // `record` gives a step to the main window's undo history. The window that applied it
  // keeps its own step, except the capture panel, which has no undo to speak of.
  { fromCapture, record }: { fromCapture: boolean; record: (entry: SerializedEntry) => void },
): ProposalReply {
  const reply = proposalReply(() => {
    checkProposalTables(proposal);
    return applyToStore(store, proposal, options);
  });
  if (reply.ok && fromCapture) record(reply.entry);
  return reply;
}
