import { type DataSource, type History, readProposalReply } from "@cal/app-core";
import type { CalBridge } from "../../../shared/api";

/*
 * The window's DataSource: main's, over the bridge. Proposals are applied there as well, so
 * that two windows can't both apply changes based on the same records.
 */
export const bridgeSource = ({
  data,
  applyProposal,
}: Pick<CalBridge, "data" | "applyProposal">): DataSource => ({
  ...data,
  applyProposal: async (proposal, options) =>
    readProposalReply(await applyProposal(proposal, options)),
});

/**
 * Gives assistants' changes a turn in this window's undo history, so that each lands wholly
 * before or after every edit made here, and ⌘Z reverses them in the order they were made.
 */
export const serveHistoryTurns = (
  history: History,
  { onHistoryTurn, takeHistoryTurn }: Pick<CalBridge, "onHistoryTurn" | "takeHistoryTurn">,
) =>
  onHistoryTurn((id) => {
    history
      // A step without writes is dropped.
      .adopt(async () => (await takeHistoryTurn(id)) ?? { label: "", ops: [] })
      .catch((error: unknown) => console.error("An assistant's change:", error));
  });
