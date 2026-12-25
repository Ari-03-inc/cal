import XCTest

@testable import CalAudioCore

@MainActor
final class RouterTests: XCTestCase {
  private func reply(to line: String) async throws -> NSDictionary? {
    nonisolated(unsafe) var sent: [[String: Any]] = []
    let router = Router { sent.append($0) }
    router.on("double") { params in
      guard let value = params["value"] as? Int else {
        throw RPCError("invalid_params", "expected a value")
      }
      await Task.yield()
      return ["value": value * 2]
    }
    router.on("nothing") { _ in NSNull() }
    router.on("fails") { _ in throw FileFailure("disk full") }
    await router.accept(line)?.value
    XCTAssertLessThanOrEqual(sent.count, 1)
    return sent.first as NSDictionary?
  }

  func testReplies() async throws {
    let doubled = try await reply(to: #"{"id":7,"method":"double","params":{"value":21}}"#)
    XCTAssertEqual(doubled, ["id": 7, "result": ["value": 42]])
    let nothing = try await reply(to: #"{"id":"a","method":"nothing"}"#)
    XCTAssertEqual(nothing, ["id": "a", "result": NSNull()])
  }

  func testErrorsCarryACode() async throws {
    let invalid = try await reply(to: #"{"id":1,"method":"double"}"#)
    XCTAssertEqual(invalid, ["id": 1, "error": "expected a value", "code": "invalid_params"])
    let unknown = try await reply(to: #"{"id":2,"method":"nope"}"#)
    XCTAssertEqual(unknown, ["id": 2, "error": "unknown method nope", "code": "unknown_method"])
    let failed = try await reply(to: #"{"id":3,"method":"fails"}"#)
    XCTAssertEqual(failed, ["id": 3, "error": "disk full", "code": "failed"])
  }

  func testAFailedRecordingSaysWhereItIs() async throws {
    nonisolated(unsafe) var sent: [[String: Any]] = []
    let router = Router { sent.append($0) }
    router.on("stop") { _ in throw RPCError("storage_failed", "full", manifestPath: "/r/m.json") }
    await router.accept(#"{"id":1,"method":"stop"}"#)?.value
    XCTAssertEqual(
      sent as NSArray,
      [["id": 1, "error": "full", "code": "storage_failed", "manifestPath": "/r/m.json"]])
  }

  func testCancelling() async throws {
    nonisolated(unsafe) var sent: [[String: Any]] = []
    let router = Router { sent.append($0) }
    router.on("wait") { _ in
      try await Task.sleep(for: .seconds(60))
      return 1
    }
    let task = router.accept(#"{"id":1,"method":"wait"}"#)
    XCTAssertNil(router.accept(#"{"method":"cancel","params":{"id":2}}"#))
    XCTAssertNil(router.accept(#"{"method":"cancel","params":{"id":1}}"#))
    await task?.value
    XCTAssertEqual(sent.count, 1)
    XCTAssertEqual(sent[0]["code"] as? String, "cancelled")
  }

  func testIgnoresLinesThatAreNotRequests() async throws {
    for line in ["", "garbage", "[1]", #"{"method":"double"}"#, #"{"id":1}"#] {
      let answer = try await reply(to: line)
      XCTAssertNil(answer, line)
    }
  }

  func testFramesAreSingleLines() throws {
    let frame = try XCTUnwrap(Router.frame(["event": "stalled", "reason": "a\nb"]))
    XCTAssertEqual(frame.filter { $0 == 0x0A }.count, 1)
    XCTAssertEqual(frame.last, 0x0A)
    XCTAssertNil(Router.frame(["value": Double.nan]))
  }

  func testEventShapes() {
    let segment = SegmentRecord(track: .app, index: 2, startSample: 480_000, sampleCount: 16_000)
    XCTAssertEqual(
      RecorderEvent.segment(segment, path: "/r/app-0002.wav").json as NSDictionary,
      [
        "event": "segment", "track": "app", "index": 2, "path": "/r/app-0002.wav",
        "startMs": 30_000, "endMs": 31_000,
      ])
    XCTAssertEqual(
      RecorderEvent.levels(mic: 0.5, app: 0, elapsedMs: 9, paused: false, micMuted: true).json
        as NSDictionary,
      [
        "event": "levels", "mic": 0.5, "app": 0.0, "elapsedMs": 9, "paused": false,
        "micMuted": true,
      ])
    XCTAssertEqual(
      RecorderEvent.silent(.app, reason: "no_signal").json as NSDictionary,
      ["event": "silent", "track": "app", "reason": "no_signal"])
    XCTAssertEqual(
      RecorderEvent.recovered(.mic, .stalled).json as NSDictionary,
      ["event": "recovered", "track": "mic", "kind": "stalled"])
    XCTAssertEqual(
      RecorderEvent.overflow(.app, droppedFrames: 512).json as NSDictionary,
      ["event": "overflow", "track": "app", "droppedFrames": 512])
    XCTAssertEqual(
      RecorderEvent.error(code: "storage_failed", manifestPath: "/m", message: "full").json
        as NSDictionary,
      ["event": "error", "code": "storage_failed", "manifestPath": "/m", "message": "full"])
  }

  func testTargets() throws {
    XCTAssertNil(try RecordingTarget.parse(nil))
    XCTAssertNil(try RecordingTarget.parse(NSNull()))
    XCTAssertEqual(try RecordingTarget.parse(["kind": "all_mac_audio"]), .allMacAudio)
    XCTAssertEqual(
      try RecordingTarget.parse(["kind": "app", "pid": 12, "bundleId": "us.zoom.xos"]),
      .app(pid: 12, bundleId: "us.zoom.xos"))
    for value in ["app", ["kind": "app"], ["kind": "screen"]] as [Any] {
      XCTAssertThrowsError(try RecordingTarget.parse(value))
    }
  }
}

final class AppsTests: XCTestCase {
  let chrome = RunningApp(pid: 10, bundleId: "com.google.Chrome", name: "Chrome")
  let beta = RunningApp(pid: 11, bundleId: "com.google.Chrome.beta", name: "Chrome Beta")
  let safari = RunningApp(pid: 12, bundleId: "com.apple.Safari", name: "Safari")
  let zoom = RunningApp(pid: 13, bundleId: "us.zoom.xos", name: "Zoom")

  func testKinds() {
    XCTAssertEqual([chrome, beta, safari, zoom].map(\.isBrowser), [true, true, true, false])
    XCTAssertEqual([chrome, zoom].map(\.isMeetingApp), [false, true])
  }

  func testTracesHelpersToTheirApp() {
    let apps = [chrome, beta, safari, zoom]
    let owner = { (pid: Int32, bundleId: String, lineage: [Int32]) in
      AudioProcess(pid: pid, bundleId: bundleId, lineage: lineage).owner(among: apps)
    }
    XCTAssertEqual(owner(13, "us.zoom.xos", []), zoom)
    XCTAssertEqual(owner(99, "com.google.Chrome.helper", [10]), chrome)
    XCTAssertEqual(owner(99, "com.apple.WebKit.GPU", [12]), safari)
    // Bundle-name prefix alone never claims ownership without positive lineage evidence.
    XCTAssertNil(owner(99, "com.google.Chrome.beta.helper", []))
    XCTAssertEqual(owner(99, "com.google.Chrome.beta.helper", [11]), beta)
    XCTAssertNil(owner(99, "com.apple.audio", []))
    // An app without a bundle id matches nothing by name.
    XCTAssertNil(
      AudioProcess(pid: 99, bundleId: "", lineage: [])
        .owner(among: [RunningApp(pid: 1, bundleId: "", name: "x")]))
  }

  // Two copies of one app, each with a helper.
  let first = RunningApp(pid: 20, bundleId: "org.app", name: "App")
  let second = RunningApp(pid: 30, bundleId: "org.app", name: "App")

  func testACopyIsRecordedWithItsOwnHelpersOnly() {
    var target = TargetApp(pid: 30, bundleId: "org.app")
    XCTAssertEqual(target.find(among: [first, second]), .running(pid: 30))
    let owner = { [first, second] (pid: Int32, lineage: [Int32]) in
      AudioProcess(pid: pid, bundleId: "org.app.helper", lineage: lineage)
        .owner(among: [first, second])
    }
    XCTAssertEqual(owner(21, [20]), first)
    XCTAssertEqual(owner(31, [25, 30]), second)
    // Nothing but its name to go by, which fits both.
    XCTAssertNil(owner(40, []))
  }

  func testFollowsARelaunchOnlyWhenThereIsOneCandidate() {
    var target = TargetApp(pid: 20, bundleId: "org.app")
    XCTAssertEqual(target.find(among: [first, chrome]), .running(pid: 20))
    XCTAssertEqual(target.find(among: [chrome]), .notRunning)
    let third = RunningApp(pid: 31, bundleId: "org.app", name: "App")
    XCTAssertEqual(target.find(among: [second, third]), .ambiguous)
    XCTAssertEqual(target.find(among: [second]), .running(pid: 30))
    // Now that one is chosen, another copy starting changes nothing.
    XCTAssertEqual(target.find(among: [third, second]), .running(pid: 30))
  }

  func testAReusedPidIsNotTheSameApp() {
    var target = TargetApp(pid: 20, bundleId: nil)
    XCTAssertEqual(target.find(among: [first]), .running(pid: 20))
    XCTAssertEqual(
      target.find(among: [RunningApp(pid: 20, bundleId: "org.other", name: "Other")]), .notRunning)
  }

  func testABundleIdAloneMustNameOneCopy() {
    var target = TargetApp(pid: nil, bundleId: "org.app")
    XCTAssertEqual(target.find(among: [first, second]), .ambiguous)
    XCTAssertEqual(target.find(among: [first]), .running(pid: 20))
  }

  // Without macOS's private answer for who is responsible, lineage is parents alone.
  func testWithoutTheResponsibilityLookup() {
    let apps = [chrome, safari, first, second]
    XCTAssertEqual(
      AudioProcess(pid: 50, bundleId: "com.google.Chrome.helper", lineage: [10])
        .owner(among: apps), chrome)
    // Without verified lineage, a bundle-ID prefix alone never claims ownership.
    XCTAssertNil(
      AudioProcess(pid: 51, bundleId: "com.google.Chrome.helper", lineage: []).owner(among: apps))
    // A shared WebKit process then belongs to nobody, rather than to a guess.
    XCTAssertNil(
      AudioProcess(pid: 52, bundleId: "com.apple.WebKit.GPU", lineage: []).owner(among: apps))
  }
}
