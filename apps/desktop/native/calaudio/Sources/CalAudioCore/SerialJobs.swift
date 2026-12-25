// Runs jobs one at a time, in the order they were asked for.
@MainActor
public final class SerialJobs {
  private var busy = false
  private var waiting: [CheckedContinuation<Void, Never>] = []

  public nonisolated init() {}

  // A job cancelled while it waits is never started.
  public func run<T>(_ job: () async throws -> T) async throws -> T {
    if busy { await withCheckedContinuation { waiting.append($0) } }
    busy = true
    defer {
      // The next job takes over directly, so none that arrives meanwhile gets ahead of it.
      if waiting.isEmpty { busy = false } else { waiting.removeFirst().resume() }
    }
    try Task.checkCancellation()
    return try await job()
  }
}
