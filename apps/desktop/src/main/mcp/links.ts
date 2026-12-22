import { channels } from "../../shared/api";

/*
 * Links to proposals (dev.aritra.cal://proposal/<id>), on their way to the main window. A page
 * that has finished loading may still not be listening: React mounts later. So a link waits
 * here until the window asks for what has come (`take`), which also says that it listens from
 * now on, until its page goes.
 */

export interface ProposalLinksOptions<W> {
  // The open main windows.
  windows: () => readonly W[];
  send: (window: W, channel: string, payload: unknown) => void;
}

export function createProposalLinks<W extends object>({ windows, send }: ProposalLinksOptions<W>) {
  const waiting: string[] = [];
  const ready = new Set<W>();

  return {
    open(proposalId: string) {
      const window = windows().find((each) => ready.has(each));
      if (window) send(window, channels.proposal, proposalId);
      else waiting.push(proposalId);
    },

    // The links that waited, oldest first. `window` hears of the next as it comes.
    take(window: W) {
      ready.add(window);
      return waiting.splice(0);
    },

    // `window` closed, crashed or is loading another page.
    gone(window: W) {
      ready.delete(window);
    },
  };
}
