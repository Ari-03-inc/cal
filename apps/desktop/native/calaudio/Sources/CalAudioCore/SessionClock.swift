/*
 * A recording's timeline, shared by both tracks. It is fed host times (seconds on the
 * Mac's monotonic clock) and runs only while recording, so time spent paused takes up no
 * room in the files; the manifest lists the pauses for getting back to clock time.
 */
public struct SessionClock {
  private var spans: [(start: Double, end: Double?)]

  public init(start: Double) { spans = [(start, nil)] }

  public var isRunning: Bool { spans.last?.end == nil }

  // When the current or latest stretch of recording began.
  public var runningSince: Double { spans.last?.start ?? 0 }

  public mutating func pause(at time: Double) {
    guard isRunning else { return }
    spans[spans.count - 1].end = max(time, runningSince)
  }

  public mutating func resume(at time: Double) {
    guard let end = spans.last?.end else { return }
    spans.append((max(time, end), nil))
  }

  // Seconds recorded by `time`.
  public func elapsed(at time: Double) -> Double {
    spans.reduce(0) { $0 + max(0, min($1.end ?? time, time) - $1.start) }
  }

  // Whether `time` fell in a stretch that was being recorded.
  public func isActive(at time: Double) -> Bool {
    spans.contains { time >= $0.start && time < ($0.end ?? .infinity) }
  }

  public struct Span: Equatable {
    // Which stretch of recording this belongs to, counting from 0.
    public let index: Int
    public let start: Double
    public let end: Double
  }

  // The parts of `start..<end` that were being recorded, earliest first.
  public func active(from start: Double, to end: Double) -> [Span] {
    spans.enumerated().compactMap { index, span in
      let from = max(start, span.start)
      let to = min(end, span.end ?? .infinity)
      return from < to ? Span(index: index, start: from, end: to) : nil
    }
  }

  // When stretch `index` ended, or nil while it is still running.
  func end(ofSpan index: Int) -> Double? { spans[index].end }

  public var pauses: [Pause] {
    zip(spans, spans.dropFirst()).map { before, after in
      let end = before.end ?? after.start
      return Pause(atMs: milliseconds(elapsed(at: end)), durationMs: milliseconds(after.start - end))
    }
  }
}

func milliseconds(_ seconds: Double) -> Int { Int((seconds * 1000).rounded()) }
func milliseconds(samples: Int) -> Int { samples * 1000 / outputSampleRate }
