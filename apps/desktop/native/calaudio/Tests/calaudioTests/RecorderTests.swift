import XCTest

@testable import CalAudioCore

final class SessionClockTests: XCTestCase {
  func testPausesTakeNoRoom() {
    var clock = SessionClock(start: 100)
    XCTAssertEqual(clock.elapsed(at: 90), 0)
    XCTAssertFalse(clock.isActive(at: 99))
    clock.pause(at: 110)
    clock.pause(at: 115)
    XCTAssertEqual(clock.elapsed(at: 130), 10)
    XCTAssertFalse(clock.isActive(at: 120))
    clock.resume(at: 140)
    clock.resume(at: 145)
    XCTAssertEqual(clock.elapsed(at: 145), 15)
    XCTAssertEqual(clock.elapsed(at: 105), 5)
    XCTAssertTrue(clock.isActive(at: 141))
    XCTAssertEqual(clock.pauses, [Pause(atMs: 10_000, durationMs: 30_000)])
  }
}

final class RecorderTests: DirectoryTestCase {
  // Host times start well above zero, as they do on a real Mac.
  let start = 5000.0
  var events: [RecorderEvent] = []

  func recorder(
    _ tracks: [Track] = [.mic, .app], segmentSeconds: Int = 30, silentSeconds: Double = 8,
    pendingLimit: Int? = nil
  ) throws -> Recorder {
    try Recorder(
      directory: opened(), tracks: tracks, at: start,
      segmentSamples: segmentSeconds * outputSampleRate, silentSeconds: silentSeconds,
      pendingLimit: pendingLimit
    ) { [unowned self] in events.append($0) }
  }

  // Feeds 100 ms buffers of a constant level for `range`, in seconds since the start.
  func feed(
    _ recorder: Recorder, _ track: Track, _ range: Range<Double>, level: Float = 0.5,
    rate: Double = 48_000
  ) {
    let buffer = [Float](repeating: level, count: Int(rate / 10))
    for step in 0..<Int((range.upperBound - range.lowerBound) * 10 + 0.5) {
      recorder.ingest(
        track, buffer, sampleRate: rate, at: start + range.lowerBound + Double(step) / 10)
    }
  }

  func track(_ track: Track, _ manifest: Manifest) throws -> [Int16] {
    try manifest.segments.filter { $0.track == track }.flatMap { try samples(in: file($0.file)) }
  }

  // Whether the audio at `seconds` into the files is silent.
  func silent(_ samples: [Int16], at seconds: Double) -> Bool {
    let from = Int(seconds * Double(outputSampleRate))
    return PCM.rms(samples[from..<from + 800]) < 0.01
  }

  func testRollsSegmentsWithContiguousOffsets() throws {
    let recorder = try recorder(segmentSeconds: 2)
    feed(recorder, .mic, 0..<5)
    feed(recorder, .app, 0..<5, rate: 44_100)
    let manifest = try recorder.stop(at: start + 5)
    XCTAssertEqual(manifest, try Manifest.read(from: opened()))
    XCTAssertEqual(manifest.state, .stopped)
    XCTAssertEqual(manifest.durationMs, 5000)
    for name in Track.allCases {
      let segments = manifest.segments.filter { $0.track == name }
      XCTAssertEqual(segments.map(\.file), (1...3).map { "\(name.rawValue)-000\($0).wav" })
      XCTAssertEqual(segments.map(\.startOffsetMs), [0, 2000, 4000])
      XCTAssertEqual(segments.map(\.endOffsetMs), [2000, 4000, 5000])
      XCTAssertEqual(segments.map(\.durationMs), [2000, 2000, 1000])
      XCTAssertEqual(segments.map(\.sampleCount), [32_000, 32_000, 16_000])
      for segment in segments {
        XCTAssertEqual(try samples(in: file(segment.file)).count, segment.sampleCount)
      }
    }
    XCTAssertEqual(events.last, .stopped(manifestPath: file("manifest.json").path, durationMs: 5000))
  }

  func testManifestListsEachSegmentAsItCloses() throws {
    let recorder = try recorder([.mic], segmentSeconds: 1)
    XCTAssertEqual(try Manifest.read(from: opened()).segments, [])
    feed(recorder, .mic, 0..<2.5)
    let manifest = try Manifest.read(from: opened())
    XCTAssertEqual(manifest.state, .recording)
    XCTAssertEqual(manifest.segments.map(\.index), [1, 2])
    XCTAssertEqual(events.count, 2)
    XCTAssertEqual(
      events.first,
      .segment(manifest.segments[0], path: file("mic-0001.wav").path))
    XCTAssertFalse(FileManager.default.fileExists(atPath: file(".manifest.json.tmp").path))
  }

  func testMutedMicKeepsItsPlace() throws {
    let recorder = try recorder()
    feed(recorder, .app, 0..<3)
    feed(recorder, .mic, 0..<1)
    recorder.setMicMuted(true, at: start + 1)
    feed(recorder, .mic, 1..<1.9)
    recorder.tick(at: start + 1.9)
    XCTAssertEqual(
      events.last?.rounded,
      .levels(mic: 0, app: 0.5, elapsedMs: 1900, paused: false, micMuted: true))
    recorder.setMicMuted(false, at: start + 2)
    // Captured while muted, delivered after unmuting.
    feed(recorder, .mic, 1.9..<3)
    let mic = try track(.mic, try recorder.stop(at: start + 3))
    XCTAssertEqual(mic.count, 48_000)
    XCTAssertFalse(silent(mic, at: 0.5))
    XCTAssertTrue(silent(mic, at: 1.1))
    XCTAssertTrue(silent(mic, at: 1.93))
    XCTAssertFalse(silent(mic, at: 2.5))
  }

  func testPauseLeavesBothTracksAligned() throws {
    let recorder = try recorder()
    feed(recorder, .mic, 0..<1)
    feed(recorder, .app, 0..<0.5)
    recorder.pause(at: start + 1)
    // Heard while paused, so never written.
    feed(recorder, .mic, 1..<4)
    feed(recorder, .app, 1..<4)
    recorder.tick(at: start + 4)
    XCTAssertEqual(
      events.last, .levels(mic: 0, app: 0, elapsedMs: 1000, paused: true, micMuted: false))
    recorder.resume(at: start + 4)
    feed(recorder, .mic, 4..<5, level: 0.25)
    feed(recorder, .app, 4..<5, level: 0.25)
    let manifest = try recorder.stop(at: start + 5)
    XCTAssertEqual(manifest.durationMs, 2000)
    XCTAssertEqual(manifest.pauses, [Pause(atMs: 1000, durationMs: 3000)])
    let mic = try track(.mic, manifest)
    let app = try track(.app, manifest)
    XCTAssertEqual(mic.count, 32_000)
    XCTAssertEqual(app.count, 32_000)
    XCTAssertTrue(silent(app, at: 0.7))
    for samples in [mic, app] {
      XCTAssertEqual(PCM.rms(samples[20_000..<30_000]), 0.25, accuracy: 0.01)
    }
  }

  func testPauseInsideABufferCutsIt() throws {
    let recorder = try recorder([.mic])
    feed(recorder, .mic, 0..<0.9)
    recorder.pause(at: start + 0.95)
    feed(recorder, .mic, 0.9..<1)
    let manifest = try recorder.stop(at: start + 2)
    XCTAssertEqual(manifest.durationMs, 950)
    XCTAssertEqual(try track(.mic, manifest).count, 15_200)
  }

  func testGapsBecomeSilenceAndOverlapsAreCut() throws {
    let recorder = try recorder([.app])
    feed(recorder, .app, 0..<1)
    feed(recorder, .app, 2..<3)
    feed(recorder, .app, 2..<4)  // the first second again
    let app = try track(.app, try recorder.stop(at: start + 4))
    XCTAssertEqual(app.count, 64_000)
    XCTAssertFalse(silent(app, at: 0.5))
    XCTAssertTrue(silent(app, at: 1.5))
    XCTAssertFalse(silent(app, at: 3.5))
  }

  func testSilentTrackStillRollsSegments() throws {
    let recorder = try recorder([.app], segmentSeconds: 1)
    for step in 1...35 { recorder.tick(at: start + Double(step) / 10) }
    XCTAssertEqual(try Manifest.read(from: opened()).segments.map(\.endOffsetMs), [1000, 2000])
    // Audio that then arrives lands at its own time.
    feed(recorder, .app, 3.5..<4)
    let app = try track(.app, try recorder.stop(at: start + 4))
    XCTAssertEqual(app.count, 64_000)
    XCTAssertTrue(silent(app, at: 3.4))
    XCTAssertFalse(silent(app, at: 3.7))
  }

  func testChangingSampleRateKeepsTime() throws {
    let recorder = try recorder([.mic])
    feed(recorder, .mic, 0..<1, rate: 48_000)
    feed(recorder, .mic, 1..<2, rate: 24_000)
    let mic = try track(.mic, try recorder.stop(at: start + 2))
    XCTAssertEqual(mic.count, 32_000)
    XCTAssertEqual(PCM.rms(mic[18_000..<30_000]), 0.5, accuracy: 0.01)
  }

  func testStalledOncePerSilenceAndNotWhilePaused() throws {
    let recorder = try recorder()
    recorder.stallReason = { $0 == .app ? "app_has_no_audio" : "no_buffers" }
    let stalls = { [unowned self] in events.filter { if case .stalled = $0 { true } else { false } } }
    feed(recorder, .mic, 0..<6)
    for step in 0...60 { recorder.tick(at: start + Double(step) / 10) }
    XCTAssertEqual(stalls(), [.stalled(.app, reason: "app_has_no_audio")])
    recorder.pause(at: start + 6)
    for step in 60...300 { recorder.tick(at: start + Double(step) / 10) }
    XCTAssertEqual(stalls().count, 1)
    recorder.resume(at: start + 30)
    feed(recorder, .app, 30..<30.1)
    recorder.tick(at: start + 34)
    XCTAssertEqual(stalls().count, 1)
    recorder.tick(at: start + 35.5)
    XCTAssertEqual(stalls().count, 3)
  }

  func testRefusesADirectoryWithARecording() throws {
    try recorder().stop(at: start + 1)
    XCTAssertThrowsError(try recorder()) {
      XCTAssertEqual(($0 as? RPCError)?.code, "invalid_path")
    }
  }

  func testFailedWritesAreReportedOnceAndRetried() throws {
    let recorder = try recorder([.mic])
    // Takes the first segment's name, so it can't be created.
    let blocker = file("mic-0001.wav")
    try Data("x".utf8).write(to: blocker)
    feed(recorder, .mic, 0..<2)
    XCTAssertEqual(events.count, 1)
    guard case .error("write_failed", file("manifest.json").path, _) = events[0] else {
      return XCTFail("\(events)")
    }
    try FileManager.default.removeItem(at: blocker)
    let mic = try track(.mic, try recorder.stop(at: start + 2))
    XCTAssertEqual(mic.count, 32_000)
    XCTAssertFalse(silent(mic, at: 0.1))
  }

  var failures: [String] {
    events.compactMap { if case .error(let code, _, _) = $0 { code } else { nil } }
  }

  func testStorageThatStaysBrokenIsGivenUpOnAndLeavesTheRestRecoverable() throws {
    let recorder = try recorder(segmentSeconds: 1, pendingLimit: 3 * outputSampleRate)
    try Data("x".utf8).write(to: file("mic-0002.wav"))
    for second in 0..<20 {
      feed(recorder, .mic, Double(second)..<Double(second + 1))
      feed(recorder, .app, Double(second)..<Double(second + 1))
      recorder.tick(at: start + Double(second + 1))
    }
    XCTAssertEqual(failures, ["write_failed", "storage_failed"])
    XCTAssertTrue(recorder.failed)
    guard case .error("storage_failed", file("manifest.json").path, _) = events.last else {
      return XCTFail("\(String(describing: events.last))")
    }
    let count = events.count
    XCTAssertThrowsError(try recorder.stop(at: start + 20)) {
      XCTAssertEqual(($0 as? RPCError)?.code, "storage_failed")
      XCTAssertEqual(($0 as? RPCError)?.manifestPath, file("manifest.json").path)
    }
    XCTAssertFalse(events[count...].contains { if case .stopped = $0 { true } else { false } })
    let manifest = try Manifest.recover(opened())
    XCTAssertEqual(manifest.state, .recovered)
    let mic = manifest.segments.filter { $0.track == .mic }
    XCTAssertEqual(mic.map(\.file), ["mic-0001.wav"])
    // The other track is kept up to where recording ended: 1 s on disk plus 3 s waiting.
    XCTAssertGreaterThanOrEqual(manifest.segments.filter { $0.track == .app }.count, 4)
    XCTAssertFalse(silent(try samples(in: file("mic-0001.wav")), at: 0.5))
  }

  func testWaitingAudioIsBounded() throws {
    let writer = TrackWriter(
      track: .mic, directory: try opened(), segmentSamples: 480_000, pendingLimit: 32_000
    ) { _ in }
    try Data("x".utf8).write(to: file("mic-0001.wav"))
    for _ in 0..<100 { try? writer.append([Int16](repeating: 1, count: 1600)) }
    XCTAssertThrowsError(try writer.append([1])) { XCTAssertTrue($0 is StorageFailure) }
    XCTAssertLessThanOrEqual(writer.pending.count, 33_600)
    // What waited is still written if there is room again by the end.
    try FileManager.default.removeItem(at: file("mic-0001.wav"))
    try writer.finish()
    XCTAssertEqual(try samples(in: file("mic-0001.wav")).count, 33_600)
  }

  // A directory in the temporary file's place, so only the manifest can't be written.
  func testSegmentsAreAnnouncedOnlyOnceTheManifestListsThem() throws {
    let recorder = try recorder([.mic], segmentSeconds: 1)
    let blocker = file(".manifest.json.tmp")
    try FileManager.default.createDirectory(at: blocker, withIntermediateDirectories: false)
    let announced = { [unowned self] in
      events.compactMap { if case .segment(let segment, _) = $0 { segment.index } else { nil } }
    }
    feed(recorder, .mic, 0..<2.5)
    recorder.tick(at: start + 2.5)
    XCTAssertEqual(announced(), [])
    XCTAssertEqual(failures, ["write_failed"])
    XCTAssertEqual(try Manifest.read(from: opened()).segments, [])
    try FileManager.default.removeItem(at: blocker)
    recorder.tick(at: start + 3.6)
    XCTAssertEqual(announced(), [1, 2])
    XCTAssertEqual(try Manifest.read(from: opened()).segments.map(\.index), [1, 2])
  }

  func testAManifestThatStaysUnwritableIsGivenUpOn() throws {
    let recorder = try recorder([.mic], segmentSeconds: 1, pendingLimit: 3 * outputSampleRate)
    let blocker = file(".manifest.json.tmp")
    try FileManager.default.createDirectory(at: blocker, withIntermediateDirectories: false)
    for second in 0..<8 {
      feed(recorder, .mic, Double(second)..<Double(second + 1))
      recorder.tick(at: start + Double(second + 1))
    }
    XCTAssertEqual(failures, ["write_failed", "storage_failed"])
    XCTAssertThrowsError(try recorder.stop(at: start + 8))
    try FileManager.default.removeItem(at: blocker)
    XCTAssertGreaterThanOrEqual(try Manifest.recover(opened()).segments.count, 4)
  }

  // 440 Hz while recording and 3 kHz while paused, in buffers of `length` seconds.
  private func recordTones(
    pauses: [Range<Double>], length: Double, rate: Double = 48_000, seconds: Double = 2
  ) throws -> [Int16] {
    let recorder = try recorder([.mic])
    for pause in pauses {
      recorder.pause(at: start + pause.lowerBound)
      recorder.resume(at: start + pause.upperBound)
    }
    let kept = tone(440, seconds: seconds, rate: rate)
    let paused = tone(3000, seconds: seconds, rate: rate)
    let all = kept.indices.map { frame in
      let time = Double(frame) / rate
      return pauses.contains { $0.contains(time) } ? paused[frame] : kept[frame]
    }
    let size = Int(length * rate)
    for from in stride(from: 0, to: all.count, by: size) {
      recorder.ingest(
        .mic, Array(all[from..<min(from + size, all.count)]), sampleRate: rate,
        at: start + Double(from) / rate)
    }
    return try track(.mic, try recorder.stop(at: start + seconds))
  }

  private func assertNoPausedTone(_ samples: [Int16], around seconds: Double, line: UInt = #line) {
    // Short windows, so even a millisecond of the wrong tone would stand out.
    let middle = Int(seconds * Double(outputSampleRate))
    for from in stride(from: middle - 480, to: middle + 480, by: 80) {
      XCTAssertLessThan(
        strength(of: 3000, in: samples[from..<from + 80]), 0.06, "at \(from)", line: line)
    }
  }

  func testAPauseWithinOneBufferLeavesNoTrace() throws {
    for rate in [48_000.0, 44_100, 16_000] {
      let samples = try recordTones(pauses: [1.02..<1.07], length: 0.1, rate: rate)
      XCTAssertEqual(samples.count, 31_200)
      assertNoPausedTone(samples, around: 1.02)
      XCTAssertEqual(strength(of: 440, in: samples[..<16_000]), 0.5, accuracy: 0.01)
      try tearDownWithError()
      try setUpWithError()
    }
  }

  func testBuffersCrossingPausesAreCutToTheSample() throws {
    let samples = try recordTones(pauses: [0.53..<0.96, 1.31..<1.35], length: 0.1)
    XCTAssertEqual(samples.count, 32_000 - 6880 - 640)
    assertNoPausedTone(samples, around: 0.53)
    assertNoPausedTone(samples, around: 0.88)
  }

  func testOnlyRecordedFramesReachTheFile() throws {
    // At 16 kHz nothing is resampled, so every sample can be checked.
    let recorder = try recorder([.mic])
    recorder.pause(at: start + 0.02)
    recorder.resume(at: start + 0.07)
    let buffer = (0..<1600).map { (320..<1120).contains($0) ? Float(0.9) : 0.25 }
    recorder.ingest(.mic, buffer, sampleRate: 16_000, at: start)
    let samples = try track(.mic, try recorder.stop(at: start + 0.1))
    XCTAssertEqual(samples.count, 800)
    XCTAssertLessThan(try XCTUnwrap(samples.max()), PCM.int16(0.5))
  }

  func quietEvents() -> [RecorderEvent] {
    events.filter {
      switch $0 {
      case .silent, .recovered, .stalled: true
      default: false
      }
    }
  }

  func testReportsATrackOfZerosAndItsReturn() throws {
    let recorder = try recorder(silentSeconds: 2)
    feed(recorder, .mic, 0..<3)
    feed(recorder, .app, 0..<2, level: 0)
    XCTAssertEqual(quietEvents(), [])
    feed(recorder, .app, 2..<6, level: 0.00005)
    for step in 0...30 { recorder.tick(at: start + Double(step) / 10) }
    XCTAssertEqual(quietEvents(), [.silent(.app, reason: "no_signal")])
    feed(recorder, .app, 6..<6.1)
    XCTAssertEqual(
      quietEvents(), [.silent(.app, reason: "no_signal"), .recovered(.app, .silent)])
    feed(recorder, .app, 6.1..<9, level: 0)
    XCTAssertEqual(quietEvents().count, 3)
  }

  func testAMutedOrPausedTrackIsNotSilent() throws {
    let recorder = try recorder([.mic], silentSeconds: 2)
    recorder.setMicMuted(true, at: start)
    feed(recorder, .mic, 0..<5, level: 0)
    recorder.setMicMuted(false, at: start + 5)
    // The count starts over once unmuted.
    feed(recorder, .mic, 5..<6.5, level: 0)
    recorder.pause(at: start + 6.5)
    feed(recorder, .mic, 6.5..<12, level: 0)
    recorder.resume(at: start + 12)
    feed(recorder, .mic, 12..<13.5, level: 0)
    XCTAssertEqual(quietEvents(), [])
    feed(recorder, .mic, 13.5..<14.5, level: 0)
    XCTAssertEqual(quietEvents(), [.silent(.mic, reason: "no_signal")])
  }

  func testAStalledTrackRecoversAndSaysWhenTheReasonChanges() throws {
    let recorder = try recorder([.app])
    var reason = "app_not_running"
    recorder.stallReason = { _ in reason }
    for step in 0...60 { recorder.tick(at: start + Double(step) / 10) }
    reason = "app_ambiguous"
    for step in 60...70 { recorder.tick(at: start + Double(step) / 10) }
    feed(recorder, .app, 7..<7.2)
    XCTAssertEqual(
      quietEvents(),
      [
        .stalled(.app, reason: "app_not_running"), .stalled(.app, reason: "app_ambiguous"),
        .recovered(.app, .stalled),
      ])
  }

  func testReportsLostFrames() throws {
    let recorder = try recorder([.app])
    recorder.overflowed(.app, droppedFrames: 0)
    recorder.overflowed(.app, droppedFrames: 512)
    XCTAssertEqual(events, [.overflow(.app, droppedFrames: 512)])
  }
}

final class ManifestTests: DirectoryTestCase {
  func testRecoversSegmentsMissingFromTheManifest() throws {
    // A recording whose process dies: no stop, and the last file's header is stale.
    var recorder: Recorder? = try Recorder(
      directory: opened(), tracks: [.mic, .app], at: 100, segmentSamples: 16_000
    ) { _ in }
    for step in 0..<27 {
      recorder?.ingest(
        .mic, [Float](repeating: 0.5, count: 1600), sampleRate: 16_000, at: 100 + Double(step) / 10)
    }
    recorder = nil
    let last = file("mic-0003.wav")
    let handle = try FileHandle(forWritingTo: last)
    try handle.write(contentsOf: WavFile.header(sampleCount: 0))
    try handle.close()
    XCTAssertEqual(try Manifest.read(from: opened()).segments.count, 2)

    let manifest = try Manifest.recover(opened())
    XCTAssertEqual(manifest.state, .recovered)
    XCTAssertEqual(manifest.segments.map(\.file), ["mic-0001.wav", "mic-0002.wav", "mic-0003.wav"])
    // Half a second at a time reaches the disk.
    XCTAssertEqual(manifest.segments[2].startOffsetMs, 2000)
    XCTAssertEqual(manifest.segments[2].sampleCount, 8000)
    XCTAssertEqual(manifest.durationMs, 2500)
    XCTAssertEqual(try Data(contentsOf: last).prefix(44), WavFile.header(sampleCount: 8000))
    XCTAssertEqual(try Manifest.read(from: opened()), manifest)
    XCTAssertEqual(try Manifest.recover(opened()), manifest)
  }

  func testAHalfWrittenTemporaryFileIsHarmless() throws {
    let manifest = Manifest(startedAt: "2026-12-21T17:00:00Z", tracks: [.mic])
    try manifest.write(to: opened())
    try Data("{\"version\":".utf8).write(to: file(".manifest.json.tmp"))
    XCTAssertEqual(try Manifest.read(from: opened()), manifest)
    try manifest.write(to: opened())
    XCTAssertEqual(
      try FileManager.default.contentsOfDirectory(atPath: directory.path), ["manifest.json"])
  }

  func testRecoveryLeavesForeignFilesOut() throws {
    try Manifest(startedAt: "2026-12-21T17:00:00Z", tracks: [.mic]).write(to: opened())
    try Data(repeating: 7, count: 500).write(to: file("mic-0001.wav"))
    XCTAssertEqual(try Manifest.recover(opened()).segments, [])
    XCTAssertEqual(try Data(contentsOf: file("mic-0001.wav")), Data(repeating: 7, count: 500))
  }

  func testLinksInPlaceOfRecordingFilesAreRefused() throws {
    try Manifest(startedAt: "2026-12-21T17:00:00Z", tracks: [.mic]).write(to: opened())
    let outside = file("outside.wav")
    try WavFile(creating: "outside.wav", in: opened()).close()
    let before = try Data(contentsOf: outside)
    try link("mic-0001.wav", to: outside)
    try assertRefused(Manifest.recover(opened()))
    XCTAssertEqual(try Data(contentsOf: outside), before)

    let real = file("real.json")
    try FileManager.default.moveItem(at: file("manifest.json"), to: real)
    try link("manifest.json", to: real)
    try assertRefused(Manifest.recover(opened()))
    try assertRefused(Recorder(directory: opened(), tracks: [.mic], at: 0) { _ in })
  }

  func testALinkForATemporaryFileIsReplacedNotFollowed() throws {
    let outside = file("outside")
    try Data("keep".utf8).write(to: outside)
    try link(".manifest.json.tmp", to: outside)
    try Manifest(startedAt: "2026-12-21T17:00:00Z", tracks: [.mic]).write(to: opened())
    XCTAssertEqual(try Data(contentsOf: outside), Data("keep".utf8))
    XCTAssertEqual(try Manifest.read(from: opened()).tracks, [.mic])
  }
}

final class DirectoryTests: DirectoryTestCase {
  func testPathsMustBeAbsoluteAndPlain() throws {
    for path in ["", "/", "recordings", "../x", "/tmp/../etc", "/tmp/./x", "/tmp/a\0b"] {
      assertRefused(try Directory(root: path))
      try assertRefused(opened().names(to: path))
    }
    let path = directory.path
    XCTAssertEqual(try opened().names(to: path + "/a//b/"), ["a", "b"])
    for outside in [path, path + "/", path + "-other/a", "/etc/passwd"] {
      try assertRefused(opened().names(to: outside))
    }
  }

  func testTheRootMustBeARealDirectory() throws {
    try link("link", to: directory)
    assertRefused(try Directory(root: file("link").path))
    assertRefused(try Directory(root: file("link").path + "/"))
    assertRefused(try Directory(root: file("missing").path))
    try Data().write(to: file("file"))
    assertRefused(try Directory(root: file("file").path))
  }

  func testMakesPrivateDirectories() throws {
    let names = ["a", "b"]
    let root = try opened()
    try root.check(names)
    XCTAssertNil(root.type(of: "a"))
    assertRefused(try root.descend(names))
    let made = try root.descend(names, creating: true)
    XCTAssertEqual(made.path, file("a/b").path)
    XCTAssertTrue(made.isSame(as: try root.descend(names)))
    XCTAssertFalse(made.isSame(as: root))
    let mode = try FileManager.default.attributesOfItem(atPath: made.path)[.posixPermissions]
    XCTAssertEqual(mode as? Int, 0o700)
  }

  func testALinkOnTheWayIsRefused() throws {
    let outside = FileManager.default.temporaryDirectory
      .appendingPathComponent("calaudio-outside-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(
      at: outside.appendingPathComponent("meeting"), withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: outside) }
    try link("parent", to: outside)
    let root = try opened()
    for names in [["parent"], ["parent", "meeting"], ["parent", "new"]] {
      assertRefused(try root.check(names))
      assertRefused(try root.descend(names))
      assertRefused(try root.descend(names, creating: true))
    }
    XCTAssertEqual(
      try FileManager.default.contentsOfDirectory(atPath: outside.path), ["meeting"])
  }

  func testAnOpenDirectoryCannotBeSwappedForALink() throws {
    let made = try opened().descend(["a"], creating: true)
    try FileManager.default.moveItem(at: file("a"), to: file("moved"))
    try link("a", to: FileManager.default.temporaryDirectory)
    try WavFile(creating: "x.wav", in: made).close()
    XCTAssertTrue(FileManager.default.fileExists(atPath: file("moved/x.wav").path))
  }

  func testOnlyRegularFilesAreRead() throws {
    try FileManager.default.createDirectory(at: file("dir"), withIntermediateDirectories: false)
    XCTAssertEqual(mkfifo(file("pipe").path, 0o600), 0)
    for name in ["dir", "pipe", "missing"] { try assertRefused(opened().open(name)) }
  }

  func testCombiningMarkAfterSlashCannotHideASeparator() throws {
    let root = try opened()
    let combined = "\(root.path)/\u{0301}foo/bar.wav"
    let parts = try root.names(to: combined)
    XCTAssertEqual(parts, ["\u{0301}foo", "bar.wav"])
    for part in parts { XCTAssertFalse(part.utf8.contains(0x2F)) }
    assertRefused(try root.names(to: "\(root.path)/a/\u{0301}/../escape"))
  }
}

extension RecorderEvent {
  // Levels to one decimal, which a constant signal reaches despite the resampler's edges.
  var rounded: RecorderEvent {
    guard case .levels(let mic, let app, let elapsedMs, let paused, let micMuted) = self else {
      return self
    }
    let round = { (value: Double) in (value * 10).rounded() / 10 }
    return .levels(
      mic: round(mic), app: round(app), elapsedMs: elapsedMs, paused: paused, micMuted: micMuted)
  }
}
