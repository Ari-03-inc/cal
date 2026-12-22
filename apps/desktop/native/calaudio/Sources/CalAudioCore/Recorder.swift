import Foundation

public enum RecorderEvent: Equatable {
  // What a track recovered from.
  public enum Problem: String { case silent, stalled }

  case levels(mic: Double, app: Double, elapsedMs: Int, paused: Bool, micMuted: Bool)
  // Sent once the manifest on disk lists the segment.
  case segment(SegmentRecord, path: String)
  // No buffers arrive.
  case stalled(Track, reason: String)
  // Buffers arrive, with nothing in them.
  case silent(Track, reason: String)
  case recovered(Track, Problem)
  // Audio lost because it came faster than it could be processed.
  case overflow(Track, droppedFrames: Int)
  // "write_failed" while writes are being retried; "storage_failed" once they are given up
  // on, after which nothing more is recorded.
  case error(code: String, manifestPath: String, message: String)
  case stopped(manifestPath: String, durationMs: Int)

  public var json: [String: Any] {
    switch self {
    case .levels(let mic, let app, let elapsedMs, let paused, let micMuted):
      return [
        "event": "levels", "mic": mic, "app": app, "elapsedMs": elapsedMs, "paused": paused,
        "micMuted": micMuted,
      ]
    case .segment(let segment, let path):
      return [
        "event": "segment", "track": segment.track.rawValue, "index": segment.index,
        "path": path, "startMs": segment.startOffsetMs, "endMs": segment.endOffsetMs,
      ]
    case .stalled(let track, let reason):
      return ["event": "stalled", "track": track.rawValue, "reason": reason]
    case .silent(let track, let reason):
      return ["event": "silent", "track": track.rawValue, "reason": reason]
    case .recovered(let track, let problem):
      return ["event": "recovered", "track": track.rawValue, "kind": problem.rawValue]
    case .overflow(let track, let droppedFrames):
      return ["event": "overflow", "track": track.rawValue, "droppedFrames": droppedFrames]
    case .error(let code, let path, let message):
      return ["event": "error", "code": code, "manifestPath": path, "message": message]
    case .stopped(let path, let durationMs):
      return ["event": "stopped", "manifestPath": path, "durationMs": durationMs]
    }
  }
}

/*
 * One recording: takes audio from each track with the host time it was captured at, and
 * writes both tracks against one timeline. Wherever a track has no audio (a call app that
 * went quiet, a microphone being swapped) it gets silence, so the same offset in either
 * track's files is the same moment.
 *
 * Not thread-safe: the owner calls it from one queue, `tick` about ten times a second.
 */
public final class Recorder {
  public static let stallSeconds = 5.0
  // How far a buffer may land from where the clock puts it before the gap is filled or the
  // overlap cut. Smaller differences are clock jitter, and correcting them would click.
  static let toleranceSamples = outputSampleRate / 10
  // How long a buffer may take to arrive before its place is filled with silence.
  static let lateSeconds = 1.0
  // The loudest a sample gets while there is no signal: about -80 dB, under any room's noise.
  static let noiseFloor: Float = 1e-4

  private final class TrackState {
    let writer: TrackWriter
    var resampler: Resampler?
    // The stretch of recording the resampler's audio belongs to.
    var span = -1
    var lastBuffer = -Double.infinity
    // When the current run of buffers without a signal began.
    var quietSince: Double?
    var level = 0.0
    var recent: [Int16] = []
    var overlapping = false
    // The reason last reported while no buffers arrive.
    var stalled: String?
    var silent = false
    init(writer: TrackWriter) { self.writer = writer }
  }

  public let directory: Directory
  public private(set) var micMuted = false
  // Whether storage was given up on. `stop` then saves what it can and fails.
  public private(set) var failed = false
  // Why a track has no audio, for the "stalled" event.
  public var stallReason: (Track) -> String = { _ in "no_buffers" }
  private var clock: SessionClock
  private var manifest: Manifest
  private var tracks: [Track: TrackState] = [:]
  private var unmutedAt = -Double.infinity
  private let silentSeconds: Double
  // Segments on disk that the manifest there doesn't list yet.
  private var uncommitted: [SegmentRecord] = []
  // The latest host time heard of.
  private var now: Double
  private var manifestFailedAt: Double?
  private var manifestTriedAt = -Double.infinity
  private let storageGrace: Double
  // Whether the current run of failed writes has been reported.
  private var reportedFailure = false
  private let emit: (RecorderEvent) -> Void

  /*
   * `directory` must not hold a recording yet. A track is reported silent after
   * `silentSeconds` without a signal; storage is given up on once `pendingLimit` samples
   * of a track wait for it, or the manifest can't be written for as long as that lasts.
   */
  public init(
    directory: Directory, tracks: [Track], at start: Double, startedAt: Date = Date(),
    segmentSamples: Int = 30 * outputSampleRate, silentSeconds: Double = 8,
    pendingLimit: Int? = nil, emit: @escaping (RecorderEvent) -> Void
  ) throws {
    let pendingLimit = pendingLimit ?? TrackWriter.pendingLimit
    self.directory = directory
    self.silentSeconds = silentSeconds
    storageGrace = Double(pendingLimit) / Double(outputSampleRate)
    self.emit = emit
    now = start
    clock = SessionClock(start: start)
    manifest = Manifest(startedAt: startedAt.ISO8601Format(), tracks: tracks)
    guard directory.type(of: Manifest.fileName) == nil else {
      throw RPCError("invalid_path", "\(directory.path) already holds a recording")
    }
    try manifest.write(to: directory)
    for track in tracks {
      let writer = TrackWriter(
        track: track, directory: directory, segmentSamples: segmentSamples,
        pendingLimit: pendingLimit
      ) { [weak self] segment in self?.closed(segment) }
      self.tracks[track] = TrackState(writer: writer)
    }
  }

  public var manifestPath: String { directory.path(of: Manifest.fileName) }
  public var isPaused: Bool { !clock.isRunning }
  public func elapsedMs(at time: Double) -> Int { milliseconds(clock.elapsed(at: time)) }

  // Mono float32 audio captured from `time` on. Only the frames that lie wholly within a
  // recorded stretch are looked at; the rest go no further than here.
  public func ingest(_ track: Track, _ mono: [Float], sampleRate: Double, at time: Double) {
    guard !failed, let state = tracks[track], !mono.isEmpty, sampleRate.isFinite, sampleRate > 0
    else { return }
    let end = time + Double(mono.count) / sampleRate
    now = max(now, end)
    state.lastBuffer = max(state.lastBuffer, time)
    if state.stalled != nil {
      state.stalled = nil
      state.quietSince = nil
      emit(.recovered(track, .stalled))
    }
    // Host times are large, so a frame's own edge can come out a hair to either side.
    let hair = 1e-3
    for span in clock.active(from: time, to: end) {
      let first = max(0, Int(((span.start - time) * sampleRate - hair).rounded(.up)))
      let last = min(mono.count, Int(((span.end - time) * sampleRate + hair).rounded(.down)))
      guard first < last else { continue }
      take(
        track, state, mono[first..<last], sampleRate: sampleRate,
        at: time + Double(first) / sampleRate, span: span.index)
    }
  }

  // Audio captured without a break within stretch `span`.
  private func take(
    _ track: Track, _ state: TrackState, _ mono: ArraySlice<Float>, sampleRate: Double,
    at time: Double, span: Int
  ) {
    // What the resampler still holds must come out on the near side of any break, and
    // the audio beyond it starts exactly where the clock puts it.
    let resumed = span != state.span
    if resumed {
      drainResampler(state)
      state.span = span
      state.quietSince = nil
      state.overlapping = false
    }
    let expected = samples(at: time)
    var gap = expected - state.writer.position
    let jumped = resumed ? gap != 0 : abs(gap) > Self.toleranceSamples && !state.overlapping
    if state.resampler?.inputRate != sampleRate || jumped {
      drainResampler(state, until: expected)
      gap = expected - state.writer.position
      state.resampler = Resampler(inputRate: sampleRate)
    }
    guard let resampler = state.resampler else { return }
    // Once cutting an overlap, cut all of it, down to the last sample.
    state.overlapping = gap < (state.overlapping || resumed ? 0 : -Self.toleranceSamples)

    // Buffers captured while muted stay silent even when they arrive after unmuting.
    let muted = track == .mic && (micMuted || time < unmutedAt)
    if muted {
      state.quietSince = nil
    } else {
      listen(track, state, mono, from: time, to: time + Double(mono.count) / sampleRate)
    }
    var samples =
      muted
      ? resampler.process(repeatElement(0, count: mono.count)) : resampler.process(mono)
    if gap > (resumed ? 0 : Self.toleranceSamples) {
      write { try state.writer.appendSilence(until: expected) }
    } else if state.overlapping {
      samples.removeFirst(min(samples.count, -gap))
    }
    append(samples, to: state)
  }

  // Notices when a track that delivers buffers has nothing in them.
  private func listen(
    _ track: Track, _ state: TrackState, _ mono: ArraySlice<Float>, from start: Double,
    to end: Double
  ) {
    if mono.contains(where: { abs($0) > Self.noiseFloor }) {
      state.quietSince = nil
      if state.silent {
        state.silent = false
        emit(.recovered(track, .silent))
      }
      return
    }
    let since = state.quietSince ?? start
    state.quietSince = since
    if !state.silent, end - since > silentSeconds {
      state.silent = true
      emit(.silent(track, reason: "no_signal"))
    }
  }

  // Takes the last few samples out of the resampler and discards it.
  private func drainResampler(_ state: TrackState, until limit: Int = .max) {
    guard let resampler = state.resampler else { return }
    state.resampler = nil
    append(resampler.finish(), to: state, until: limit)
  }

  // Never past the end of the stretch the samples belong to.
  private func append(_ samples: [Int16], to state: TrackState, until limit: Int = .max) {
    let end = clock.end(ofSpan: state.span).map {
      Int(clock.elapsed(at: $0) * Double(outputSampleRate) + 1e-3)
    }
    let room = min(limit, end ?? .max) - state.writer.position
    let kept = samples.prefix(max(0, room))
    write { try state.writer.append(kept) }
    state.recent.append(contentsOf: kept)
  }

  private func samples(at time: Double) -> Int {
    Int((clock.elapsed(at: time) * Double(outputSampleRate)).rounded())
  }

  public func setMicMuted(_ muted: Bool, at time: Double) {
    if micMuted && !muted { unmutedAt = time }
    micMuted = muted
  }

  // Frames of `track` lost on their way here.
  public func overflowed(_ track: Track, droppedFrames: Int) {
    if droppedFrames > 0, !failed { emit(.overflow(track, droppedFrames: droppedFrames)) }
  }

  public func pause(at time: Double) {
    clock.pause(at: time)
    now = max(now, time)
    commit()
  }

  public func resume(at time: Double) {
    clock.resume(at: time)
    now = max(now, time)
    commit()
  }

  // Marks where the recording ends. Audio from before then is still taken until `stop`.
  public func end(at time: Double) { clock.pause(at: time) }

  public func tick(at time: Double) {
    guard !failed else { return }
    now = max(now, time)
    let settled = Int(clock.elapsed(at: time - Self.lateSeconds) * Double(outputSampleRate))
    for (track, state) in tracks {
      if settled - state.writer.position > Self.toleranceSamples {
        write { try state.writer.appendSilence(until: settled) }
      }
      if !state.recent.isEmpty {
        state.level = PCM.rms(state.recent)
        state.recent.removeAll(keepingCapacity: true)
      } else if time - state.lastBuffer > 0.5 {
        state.level = 0
      }
      let quietSince = max(state.lastBuffer, clock.runningSince)
      if clock.isRunning, time - quietSince > Self.stallSeconds {
        let reason = stallReason(track)
        if state.stalled != reason {
          state.stalled = reason
          emit(.stalled(track, reason: reason))
        }
      }
    }
    if manifestFailedAt != nil, time - manifestTriedAt >= 1 { commit() }
    guard !failed else { return }
    emit(
      .levels(
        mic: isPaused || micMuted ? 0 : tracks[.mic]?.level ?? 0,
        app: isPaused ? 0 : tracks[.app]?.level ?? 0,
        elapsedMs: elapsedMs(at: time), paused: isPaused, micMuted: micMuted))
  }

  /*
   * Brings every track up to `time`, closes the files and marks the recording finished.
   * When that can't be done, what did reach the disk is left for `Manifest.recover`, and
   * the error says where.
   */
  @discardableResult
  public func stop(at time: Double) throws -> Manifest {
    clock.pause(at: time)
    now = max(now, time)
    let end = samples(at: time)
    var failure: Error?
    for state in tracks.values {
      // One track failing to finish must not cost the other its last segment.
      do {
        if !failed {
          drainResampler(state)
          try state.writer.appendSilence(until: end)
        }
        try state.writer.finish()
      } catch { failure = error }
    }
    if failure == nil, !failed {
      manifest.state = .stopped
      do { try saveManifest() } catch { failure = error }
    }
    if failure != nil || failed {
      manifest.state = .recording
      try? saveManifest()
      let message = failure?.localizedDescription ?? "the recording couldn't be saved"
      giveUp(message)
      throw RPCError("storage_failed", message, manifestPath: manifestPath)
    }
    emit(.stopped(manifestPath: manifestPath, durationMs: manifest.durationMs))
    return manifest
  }

  private func closed(_ segment: SegmentRecord) {
    manifest.segments.append(segment)
    manifest.durationMs = max(manifest.durationMs, segment.endOffsetMs)
    uncommitted.append(segment)
    commit()
  }

  // Writes the manifest, then announces the segments it now lists.
  private func saveManifest() throws {
    manifest.durationMs = max(manifest.durationMs, elapsedMs(at: now))
    manifest.pauses = clock.pauses
    try manifest.write(to: directory)
    manifestFailedAt = nil
    let committed = uncommitted
    uncommitted = []
    for segment in committed { emit(.segment(segment, path: directory.path(of: segment.file))) }
  }

  // Saves the manifest, leaving a failure for `tick` to try again.
  private func commit() {
    guard !failed else { return }
    manifestTriedAt = now
    do { try saveManifest() } catch {
      let since = manifestFailedAt ?? now
      manifestFailedAt = since
      if now - since > storageGrace {
        giveUp(error.localizedDescription)
      } else {
        report(error)
      }
    }
  }

  // Runs a TrackWriter action; it keeps the samples of a failed write and retries.
  private func write(_ action: () throws -> Void) {
    guard !failed else { return }
    do {
      try action()
      if manifestFailedAt == nil, tracks.values.allSatisfy({ !$0.writer.isBehind }) {
        reportedFailure = false
      }
    } catch let failure as StorageFailure {
      giveUp(failure.message)
    } catch { report(error) }
  }

  // Reports the first of a run of failed writes.
  private func report(_ error: Error) {
    guard !reportedFailure else { return }
    reportedFailure = true
    emit(
      .error(
        code: "write_failed", manifestPath: manifestPath, message: error.localizedDescription))
  }

  private func giveUp(_ message: String) {
    guard !failed else { return }
    failed = true
    emit(.error(code: "storage_failed", manifestPath: manifestPath, message: message))
  }
}
