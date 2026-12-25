import { type History, HistoryStaleError } from "@cal/app-core";
import { dismissToast, showToast, type Toast } from "./toast";

/*
 * ⌘Z and ⇧⌘Z, and every Undo button. A step that can never be reversed (its records were
 * deleted on another device) offers Skip, so it doesn't block the steps before it.
 */

// Shows a toast whose button is for the next step alone: any other change takes it away.
function offer(history: History, message: string, action: NonNullable<Toast["action"]>) {
  const id = showToast(message, action);
  const stop = history.subscribe(() => {
    stop();
    dismissToast(id);
  });
}

async function run(
  history: History,
  verb: "undo" | "redo",
  skip: (entryId?: number) => Promise<unknown>,
  entryId?: number,
) {
  try {
    await (verb === "undo" ? history.undo(entryId) : history.redo());
  } catch (error) {
    if (!(error instanceof HistoryStaleError)) {
      showToast(`Couldn't ${verb}: ${error instanceof Error ? error.message : error}`);
      return;
    }
    offer(history, `Couldn't ${verb} “${error.label}”: its items were deleted`, {
      label: "Skip",
      run: () => void skip(error.entryId),
    });
  }
}

// With `expectedEntryId`, only if that step is still the last one.
export const undoStep = (history: History, expectedEntryId?: number) =>
  run(history, "undo", (entryId) => history.discardNextUndo(entryId), expectedEntryId);
export const redoStep = (history: History) =>
  run(history, "redo", (entryId) => history.discardNextRedo(entryId));

/**
 * Says what was just done, with an Undo for that step (`entryId`) and never for another: the
 * offer goes once anything else changes, and isn't made if something already has.
 */
export function offerUndo(history: History, message: string, entryId = history.nextUndoId) {
  if (entryId === undefined || entryId !== history.nextUndoId) showToast(message);
  else offer(history, message, { label: "Undo", run: () => void undoStep(history, entryId) });
}
