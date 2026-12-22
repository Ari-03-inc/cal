import { AiError } from "./errors";

/**
 * Runs `work` for at most `ms`. It ends with "timeout" at the deadline and "cancelled" when
 * `outer` aborts, at once, even if `work` ignores the signal it was given. (Written with a
 * plain AbortController because React Native has no `AbortSignal.any` or `.timeout`.)
 * `context` names what the work is for, in those two errors.
 */
export function withDeadline<T>(
  ms: number,
  outer: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
  context?: { connectionId?: string; modelId?: string },
): Promise<T> {
  if (outer?.aborted) return Promise.reject(new AiError("cancelled", undefined, context));
  const controller = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      outer?.removeEventListener("abort", cancel);
    };
    const stop = (code: "timeout" | "cancelled") => {
      // Not left to `work`, which may never settle.
      cleanup();
      reject(new AiError(code, undefined, context));
      controller.abort();
    };
    const cancel = () => stop("cancelled");
    const timer = setTimeout(() => stop("timeout"), ms);
    outer?.addEventListener("abort", cancel, { once: true });
    // Async, so that a `work` that throws right away is cleaned up after too.
    (async () => work(controller.signal))().then(resolve, reject).finally(cleanup);
  });
}
