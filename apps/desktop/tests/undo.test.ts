import { beforeEach, expect, test } from "bun:test";
import { type DataSource, History } from "@cal/app-core";
import { toasts } from "../src/renderer/src/lib/toast";
import { offerUndo, redoStep, undoStep } from "../src/renderer/src/lib/undo";

beforeEach(() => toasts.set({ toast: null }));

// A source whose records are always gone by the time a step is undone.
function setup() {
  const state = { broken: false };
  const source: DataSource = {
    list: async () => [],
    get: async () => undefined,
    insert: async () => "new",
    update: async () => false,
    remove: async () => false,
    subscribe: () => () => {},
  };
  const history = new History(source);
  // An older step that always works, under one whose record is gone.
  const calls: string[] = [];
  const older = () =>
    history.transact("Move Event", (tx) =>
      tx.external(
        async () => {
          if (state.broken) throw new Error("Calendar is busy");
          calls.push("do");
        },
        async () => {
          if (state.broken) throw new Error("Calendar is busy");
          calls.push("undo");
        },
      ),
    );
  return { history, state, calls, older };
}

test("a stale step offers Skip, which uncovers the step before it", async () => {
  const { history, calls, older } = setup();
  await older();
  await history.transact("New To-Do", (tx) =>
    tx.insert("tasks", { title: "A", position: 0, when: "inbox" }),
  );
  await undoStep(history);
  const { toast } = toasts.get();
  expect(toast?.message).toContain("New To-Do");
  expect(toast?.action?.label).toBe("Skip");

  toast?.action?.run();
  await history.settled();
  expect(history.nextUndo).toBe("Move Event");
  // The offer went with the step it was for.
  expect(toasts.get().toast).toBeNull();
  await undoStep(history);
  expect(calls).toEqual(["do", "undo"]);
  expect(toasts.get().toast).toBeNull();
});

test("any other error is shown, with nothing to skip", async () => {
  const { history, state, older } = setup();
  await older();
  state.broken = true;
  await undoStep(history);
  expect(toasts.get().toast).toMatchObject({ message: "Couldn't undo: Calendar is busy" });
  expect(toasts.get().toast?.action).toBeUndefined();
  expect(history.nextUndo).toBe("Move Event");

  state.broken = false;
  await undoStep(history);
  state.broken = true;
  await redoStep(history);
  expect(toasts.get().toast).toMatchObject({ message: "Couldn't redo: Calendar is busy" });
  expect(history.nextRedo).toBe("Move Event");
});

test("clicking Skip while a newer transaction is pending never discards the newer edit", async () => {
  const { history, older } = setup();
  await older();
  await history.transact("Stale Step", (tx) =>
    tx.insert("tasks", { title: "A", position: 0, when: "inbox" }),
  );
  await undoStep(history);
  const skip = toasts.get().toast?.action?.run;
  expect(skip).toBeDefined();

  // Start a newer edit that hasn't finished yet, then click the old Skip action.
  let finishNewEdit!: () => void;
  const gate = new Promise<void>((resolve) => {
    finishNewEdit = resolve;
  });
  const pendingEdit = history.transact("Fresh Edit", (tx) =>
    tx.external(
      () => gate,
      async () => {},
    ),
  );
  skip?.();
  finishNewEdit();
  await pendingEdit;
  await history.settled();
  expect(history.nextUndo).toBe("Fresh Edit");
});

test("an offered Undo is for its step alone, and goes with any change", async () => {
  const { history, calls, older } = setup();
  await older();
  offerUndo(history, "Moved");
  const first = toasts.get().toast?.action;
  await older();
  expect(toasts.get().toast).toBeNull();
  first?.run();
  await history.settled();
  expect(calls).toEqual(["do", "do"]);

  // Something else landed before it could be offered.
  const [step, latest] = [1, history.nextUndoId];
  offerUndo(history, "Moved", step);
  expect(toasts.get().toast).toMatchObject({ message: "Moved", action: undefined });
  offerUndo(history, "Moved", latest);
  toasts.get().toast?.action?.run();
  await history.settled();
  expect(calls).toEqual(["do", "do", "undo"]);
  expect(toasts.get().toast).toBeNull();
});
