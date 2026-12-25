import Foundation

/*
 * Keeps a tap open on what it should be recording. `Plan` describes that (which processes,
 * say): when it changes the tap is reopened. A tap that won't open, as happens while the
 * Mac switches outputs, is tried again after a growing delay until it does, whether or not
 * anything else changes.
 */
@MainActor
public final class TapSupervisor<Plan: Equatable> {
  public typealias Cancel = () -> Void
  public typealias Schedule = (Double, @escaping @MainActor () -> Void) -> Cancel

  private let delays: [Double]
  private let plan: () -> Plan
  private let openTap: (Plan) throws -> Void
  private let closeTap: () -> Void
  private let schedule: Schedule
  // What the open tap was opened for; nil while there isn't one.
  private var opened: Plan?
  private var running = false
  private var attempts = 0
  private var cancelRetry: Cancel?
  // Why the last attempt to open failed; nil once one succeeds.
  public private(set) var failure: Error?

  // `open` cleans up after itself when it throws. The last of `delays` repeats.
  public init(
    delays: [Double] = [0.25, 0.5, 1, 2], plan: @escaping () -> Plan,
    open: @escaping (Plan) throws -> Void, close: @escaping () -> Void,
    schedule: @escaping Schedule = TapSupervisor.afterDelay
  ) {
    self.delays = delays
    self.plan = plan
    openTap = open
    closeTap = close
    self.schedule = schedule
  }

  // Fails if the tap can't be opened now. Whatever calls `planMayHaveChanged` should be
  // listening already, so no change falls between the two.
  public func start() throws {
    let first = plan()
    try openTap(first)
    opened = first
    running = true
    planMayHaveChanged()
  }

  public func stop() {
    running = false
    cancelRetry?()
    cancelRetry = nil
    if opened != nil { closeTap() }
    opened = nil
  }

  public func planMayHaveChanged() {
    if running, opened != plan() { reopen() }
  }

  // For changes the plan doesn't show, such as a different output device.
  public func reopen() {
    guard running else { return }
    cancelRetry?()
    cancelRetry = nil
    if opened != nil { closeTap() }
    opened = nil
    let next = plan()
    do {
      try openTap(next)
      opened = next
      failure = nil
      attempts = 0
    } catch {
      failure = error
      let delay = delays[min(attempts, delays.count - 1)]
      attempts += 1
      cancelRetry = schedule(delay) { [weak self] in self?.reopen() }
    }
  }

  public nonisolated static func afterDelay(
    _ seconds: Double, _ action: @escaping @MainActor () -> Void
  ) -> Cancel {
    let task = Task { @MainActor in
      try? await Task.sleep(for: .seconds(seconds))
      if !Task.isCancelled { action() }
    }
    return { task.cancel() }
  }
}
