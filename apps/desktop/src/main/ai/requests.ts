// The requests under way, so any of them can be stopped.
export function createRequests() {
  const active = new Map<string, { abort: AbortController; connectionId: string }>();
  const stop = (requestId: string) => active.get(requestId)?.abort.abort();
  return {
    has: (requestId: string) => active.has(requestId),
    // The signal for a new request.
    start(requestId: string, connectionId: string): AbortSignal {
      const abort = new AbortController();
      active.set(requestId, { abort, connectionId });
      return abort.signal;
    },
    finish: (requestId: string) => void active.delete(requestId),
    cancel: stop,
    cancelConnection(connectionId: string) {
      for (const [id, request] of active) if (request.connectionId === connectionId) stop(id);
    },
    cancelAll() {
      for (const id of active.keys()) stop(id);
    },
  };
}
