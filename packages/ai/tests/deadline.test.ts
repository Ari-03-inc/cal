import { expect, test } from "bun:test";
import { withDeadline } from "../src";
import { rejection } from "./helpers";

// An abort signal that knows how many listeners it has.
function countedSignal() {
  const abort = new AbortController();
  const { signal } = abort;
  let listeners = 0;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (...args: Parameters<typeof add>) => {
    listeners++;
    add(...args);
  };
  signal.removeEventListener = (...args: Parameters<typeof remove>) => {
    listeners--;
    remove(...args);
  };
  return { abort, signal, listeners: () => listeners };
}

// Runs `work` with the timers it leaves behind counted.
async function countingTimers(work: (pending: Set<unknown>) => Promise<void>) {
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  const pending = new Set<unknown>();
  globalThis.setTimeout = Object.assign((run: () => void, ms?: number) => {
    const timer = set(run, ms);
    pending.add(timer);
    return timer;
  }, set);
  globalThis.clearTimeout = (timer) => {
    pending.delete(timer);
    clear(Number(timer));
  };
  try {
    await work(pending);
  } finally {
    globalThis.setTimeout = set;
    globalThis.clearTimeout = clear;
  }
}

const never = () => new Promise<never>(() => {});
const context = { connectionId: "c", modelId: "m" };

test("work that never settles leaves no timer or listener once cancelled", () =>
  countingTimers(async (pending) => {
    const { abort, signal, listeners } = countedSignal();
    const running = rejection(withDeadline(300_000, signal, never, context));
    expect([pending.size, listeners()]).toEqual([1, 1]);
    abort.abort();
    expect([pending.size, listeners()]).toEqual([0, 0]);
    expect(await running).toMatchObject({ code: "cancelled", ...context });
  }));

test("nor once it is out of time", () =>
  countingTimers(async (pending) => {
    const { signal, listeners } = countedSignal();
    const running = rejection(withDeadline(1, signal, never, context));
    expect(await running).toMatchObject({ code: "timeout", ...context });
    expect([pending.size, listeners()]).toEqual([0, 0]);
  }));

test("nor when it throws right away", () =>
  countingTimers(async (pending) => {
    const { signal, listeners } = countedSignal();
    const thrown = new Error("no");
    const running = withDeadline(300_000, signal, () => {
      throw thrown;
    });
    expect(await rejection(running)).toBe(thrown);
    await Promise.resolve();
    expect([pending.size, listeners()]).toEqual([0, 0]);
  }));
