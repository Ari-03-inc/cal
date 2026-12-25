import XCTest

@testable import CalAudioCore

@MainActor
final class TapSupervisorTests: XCTestCase {
  // A tap whose opening can be made to fail, and a clock moved by hand.
  @MainActor
  private final class World {
    var plan = 1
    var failures = 0
    var opened: [Int] = []
    var isOpen = false
    var delays: [Double] = []
    var retry: (@MainActor () -> Void)?
    var onOpen: () -> Void = {}

    lazy var supervisor = TapSupervisor<Int>(
      plan: { [unowned self] in plan },
      open: { [unowned self] plan in
        XCTAssertFalse(isOpen)
        if failures > 0 {
          failures -= 1
          throw FileFailure("no output device")
        }
        isOpen = true
        opened.append(plan)
        onOpen()
      },
      close: { [unowned self] in isOpen = false },
      schedule: { [unowned self] delay, action in
        delays.append(delay)
        retry = action
        return { [unowned self] in retry = nil }
      })

    func wait() {
      let action = retry
      retry = nil
      action?()
    }
  }

  func testAnOutputChangeThatFailsOnceRecoversByItself() throws {
    let world = World()
    try world.supervisor.start()
    world.failures = 1
    world.supervisor.reopen()
    XCTAssertFalse(world.isOpen)
    XCTAssertNotNil(world.supervisor.failure)
    world.wait()
    XCTAssertTrue(world.isOpen)
    XCTAssertNil(world.supervisor.failure)
    XCTAssertEqual(world.opened, [1, 1])
    XCTAssertEqual(world.delays, [0.25])
    XCTAssertNil(world.retry)
  }

  func testDelaysGrowToALimitAndStartOver() throws {
    let world = World()
    try world.supervisor.start()
    world.failures = 6
    world.supervisor.reopen()
    while world.retry != nil { world.wait() }
    XCTAssertEqual(world.delays, [0.25, 0.5, 1, 2, 2, 2])
    XCTAssertTrue(world.isOpen)
    world.failures = 1
    world.supervisor.reopen()
    XCTAssertEqual(world.delays.last, 0.25)
  }

  func testAnyChangeRetriesAtOnceEvenToTheSamePlan() throws {
    let world = World()
    try world.supervisor.start()
    world.failures = 1
    world.supervisor.reopen()
    world.supervisor.planMayHaveChanged()
    XCTAssertTrue(world.isOpen)
    XCTAssertNil(world.retry)
    // Open on the right plan, so there's nothing to do.
    world.supervisor.planMayHaveChanged()
    XCTAssertEqual(world.opened, [1, 1])
    world.plan = 2
    world.supervisor.planMayHaveChanged()
    XCTAssertEqual(world.opened, [1, 1, 2])
  }

  func testAChangeWhileOpeningIsNotMissed() throws {
    let world = World()
    world.onOpen = { [unowned world] in world.plan = 2 }
    try world.supervisor.start()
    XCTAssertEqual(world.opened, [1, 2])
  }

  func testStoppingCancelsTheRetry() throws {
    let world = World()
    try world.supervisor.start()
    world.failures = 1
    world.supervisor.reopen()
    world.supervisor.stop()
    XCTAssertNil(world.retry)
    world.supervisor.reopen()
    world.supervisor.planMayHaveChanged()
    XCTAssertEqual(world.opened, [1])
  }

  func testFailingToStartIsTheCallersToHandle() {
    let world = World()
    world.failures = 1
    XCTAssertThrowsError(try world.supervisor.start())
    XCTAssertNil(world.retry)
  }

  func testTheRealDelayRunsUnlessCancelled() async throws {
    let ran = expectation(description: "ran")
    _ = TapSupervisor<Int>.afterDelay(0.01) { ran.fulfill() }
    let cancel = TapSupervisor<Int>.afterDelay(0.01) { XCTFail("cancelled") }
    cancel()
    await fulfillment(of: [ran], timeout: 5)
    try await Task.sleep(for: .milliseconds(50))
  }
}

@MainActor
final class SpeechJobTests: XCTestCase {
  func testJobsNeverOverlapAndKeepTheirOrder() async throws {
    let jobs = SerialJobs()
    var log: [String] = []
    let tasks = (1...4).map { number in
      Task { @MainActor in
        try await jobs.run {
          log.append("start \(number)")
          for _ in 0..<5 { await Task.yield() }
          log.append("end \(number)")
          if number == 2 { throw FileFailure("bad file") }
        }
      }
    }
    for task in tasks { _ = await task.result }
    XCTAssertEqual(log, (1...4).flatMap { ["start \($0)", "end \($0)"] })
  }

  func testACancelledJobNeverStartsAndLetsTheNextOneRun() async throws {
    let jobs = SerialJobs()
    var ran: [Int] = []
    let tasks = (1...3).map { number in
      Task { @MainActor in
        try await jobs.run {
          for _ in 0..<5 { await Task.yield() }
          ran.append(number)
        }
      }
    }
    await Task.yield()
    tasks[1].cancel()
    for task in tasks { _ = await task.result }
    XCTAssertEqual(ran, [1, 3])
  }

  private func hold(
    reserved: [String], reserve: () async throws -> Bool
  ) async -> (released: [String], code: String?) {
    var released: [String] = []
    do {
      try await SpeechReservation.hold("en-US", reserved: reserved, maximum: 2) {
        released.append($0)
      } reserve: {
        try await reserve()
      }
      return (released, nil)
    } catch { return (released, (error as? RPCError)?.code) }
  }

  func testReservations() async {
    let kept = await hold(reserved: ["de-DE", "en-US"]) {
      XCTFail("already reserved")
      return true
    }
    XCTAssertEqual(kept.released, [])
    let roomy = await hold(reserved: ["de-DE"]) { true }
    XCTAssertEqual(roomy.released, [])
    XCTAssertNil(roomy.code)
    let full = await hold(reserved: ["de-DE", "fr-FR"]) { true }
    XCTAssertEqual(full.released, ["de-DE"])
    let refused = await hold(reserved: []) { false }
    XCTAssertEqual(refused.code, "asset_unavailable")
    let failed = await hold(reserved: []) { throw FileFailure("offline") }
    XCTAssertEqual(failed.code, "asset_unavailable")
  }
}
