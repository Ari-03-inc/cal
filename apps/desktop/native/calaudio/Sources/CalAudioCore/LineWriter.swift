import Foundation

/*
 * Sends lines of output from its own queue, so a reader that falls behind holds up neither
 * recording nor replies being made. A line given a `replacing` key takes the place of one
 * with the same key that is still waiting: of the levels, only the latest is worth sending.
 */
public final class LineWriter: @unchecked Sendable {
  private let queue = DispatchQueue(label: "dev.aritra.cal.calaudio.output", qos: .utility)
  private let lock = NSLock()
  private var waiting: [(key: String?, line: Data)] = []
  private let write: (Data) -> Void

  public init(write: @escaping (Data) -> Void) { self.write = write }

  public func send(_ line: Data, replacing key: String? = nil) {
    let replaced = lock.withLock {
      let before = waiting.count
      if let key { waiting.removeAll { $0.key == key } }
      waiting.append((key, line))
      return waiting.count == before
    }
    // One turn on the queue for each line waiting, so a replacement uses the old one's.
    if replaced { return }
    queue.async { [self] in write(lock.withLock { waiting.removeFirst().line }) }
  }

  // Waits for what was sent so far to go out, but no longer than `timeout` seconds.
  public func flush(timeout: Double) {
    let done = DispatchSemaphore(value: 0)
    queue.async { done.signal() }
    _ = done.wait(timeout: .now() + timeout)
  }
}
