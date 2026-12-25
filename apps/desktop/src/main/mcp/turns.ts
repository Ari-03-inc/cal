import type { SerializedEntry } from "@cal/app-core";
import { McpError } from "@cal/mcp-server";
import { UNAVAILABLE } from "../../mcp/wire";
import { channels } from "../../shared/api";

/*
 * Undo steps of changes made outside the main window (the capture panel, an assistant), and
 * the order they are made in. The window's `History` writes one step at a time over IPC, so a
 * write by main in the middle of one would end up inside that step's undo. An assistant's
 * commit therefore waits its turn in the window's queue: main asks for a turn, the window
 * takes it from inside its queue, and gets the undo step as the answer. With no window there
 * is nothing to come between, and the step waits for one to open.
 */

// How long the window may take to get to it, e.g. behind a slow calendar write.
const TURN_WAIT_MS = 30_000;

interface Turn<W> {
  window: W;
  run: () => Promise<SerializedEntry | undefined>;
  // Without the window, which has gone.
  runAlone: () => void;
}

export interface HistoryTurnsOptions<W> {
  // The open main windows.
  windows: () => readonly W[];
  send: (window: W, channel: string, payload: unknown) => void;
  waitMs?: number;
}

export function createHistoryTurns<W extends object>({
  windows,
  send,
  waitMs = TURN_WAIT_MS,
}: HistoryTurnsOptions<W>) {
  // Steps waiting for a window to claim them.
  const unclaimed: SerializedEntry[] = [];
  // The windows that have claimed theirs, each with a mark of the page that did.
  const pages = new Map<W, symbol>();
  const turns = new Map<number, Turn<W>>();
  let nextId = 1;
  const listening = () => windows().find((window) => pages.has(window));

  // Gives a step to one window only, so it can't be undone twice.
  const record = (entry: SerializedEntry) => {
    const window = listening();
    if (window) send(window, channels.historyRecord, entry);
    else unclaimed.push(entry);
  };

  return {
    record,

    // The steps that waited for `window`, which from now on hears of the next as it happens.
    claim(window: W) {
      pages.set(window, Symbol("page"));
      return unclaimed.splice(0);
    },

    // Undo steps belong to the account that made them.
    clear() {
      unclaimed.length = 0;
    },

    // `window` closed, crashed or is loading another page.
    gone(window: W) {
      pages.delete(window);
      for (const [id, turn] of turns) {
        if (turn.window !== window) continue;
        turns.delete(id);
        turn.runAlone();
      }
    },

    // Runs `commit` between the window's own steps, and adds its undo step there.
    inTurn<T extends { entry?: SerializedEntry }>(commit: () => Promise<T>): Promise<T> {
      const alone = async () => {
        const done = await commit();
        if (done.entry) record(done.entry);
        return done;
      };
      const window = listening();
      if (!window) return alone();
      return new Promise<T>((resolve, reject) => {
        const id = nextId++;
        // Given up on, it can't be taken any more, so nothing is written later.
        const timer = setTimeout(() => {
          turns.delete(id);
          reject(
            new McpError(
              UNAVAILABLE,
              "Cal is still busy with another change. Nothing was written. Try again.",
            ),
          );
        }, waitMs);
        turns.set(id, {
          window,
          async run() {
            clearTimeout(timer);
            try {
              const done = await commit();
              resolve(done);
              return done.entry;
            } catch (error) {
              // The assistant's to hear, not the window's.
              reject(error);
              return undefined;
            }
          },
          runAlone() {
            clearTimeout(timer);
            alone().then(resolve, reject);
          },
        });
        send(window, channels.historyTurn, id);
      });
    },

    // `window` has reached turn `id`. Resolves with its undo step, if it wrote anything.
    async take(window: W, id: number): Promise<SerializedEntry | undefined> {
      const turn = turns.get(id);
      if (turn?.window !== window) return undefined;
      turns.delete(id);
      const page = pages.get(window);
      const entry = await turn.run();
      if (!entry || (page && pages.get(window) === page)) return entry;
      // The page that asked is no longer there to undo it.
      record(entry);
      return undefined;
    },
  };
}
