import AVFoundation
import CalAudioCore

/*
 * The one recording at a time: its microphone and app sources, and the Recorder they
 * feed. Sources deliver on their own threads into a ring buffer each. `queue` empties
 * those ten times a second, and is the only place the Recorder is touched.
 */
@MainActor
final class Capture {
  // What `queue` works on. Only `queue` may touch it.
  private final class Shared: @unchecked Sendable {
    var recorder: Recorder?
    var buffers: [Track: AudioRingBuffer] = [:]
    var silenceReason = "no_buffers"

    // Hands the recorder what the sources have delivered.
    func drain() {
      guard let recorder else { return }
      for (track, buffer) in buffers {
        while let packet = buffer.read() {
          recorder.ingest(track, packet.samples, sampleRate: packet.sampleRate, at: packet.time)
        }
        recorder.overflowed(track, droppedFrames: buffer.takeDropped())
      }
    }
  }

  private let queue = DispatchQueue(label: "dev.aritra.cal.calaudio.recorder", qos: .userInitiated)
  private let shared = Shared()
  private let send: @Sendable ([String: Any]) -> Void
  private var mic: MicSource?
  private var stopTap: (() -> Void)?
  private var tapReason: (() -> String)?
  private var timer: DispatchSourceTimer?

  nonisolated init(send: @escaping @Sendable ([String: Any]) -> Void) { self.send = send }

  var isRecording: Bool { timer != nil }

  func start(_ params: [String: Any]) throws -> [String: Any] {
    guard !isRecording else { throw RPCError("already_recording", "already recording") }
    let (root, names) = try Self.location(params)
    try root.check(names)
    let target = try RecordingTarget.parse(params["target"])
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized: break
    case .notDetermined:
      throw RPCError("microphone_not_determined", "microphone access hasn't been asked for")
    default: throw RPCError("microphone_denied", "microphone access is off")
    }

    let micBuffer = AudioRingBuffer()
    var buffers: [Track: AudioRingBuffer] = [.mic: micBuffer]
    let mic = MicSource(uid: params["micUid"] as? String, into: micBuffer) { [send] name in
      send(["event": "routeChanged", "deviceName": name])
    }
    do {
      // Sources start first, so nothing is left on disk when one can't. The
      // Recorder leaves out what they deliver before it starts. The microphone goes first
      // because using it can switch Bluetooth headphones to a lower rate, which the tap
      // then starts out with.
      try mic.start()
      if let target {
        let buffer = AudioRingBuffer()
        buffers[.app] = buffer
        try startTap(target, into: buffer)
      }
      self.mic = mic
      let start = hostNow()
      let recorder = try Recorder(
        directory: root.descend(names, creating: true),
        tracks: target == nil ? [.mic] : [.mic, .app], at: start
      ) { [send, weak self, weak mic] event in
        send(event.json)
        // Nothing more will be written, so nothing should be listening either.
        if case .error("storage_failed", _, _) = event {
          Task { @MainActor in
            if let self, let mic, self.mic === mic { self.stopSources() }
          }
        }
      }
      if params["micMuted"] as? Bool == true { recorder.setMicMuted(true, at: start) }
      let shared = shared
      recorder.stallReason = { track in track == .app ? shared.silenceReason : "no_buffers" }
      queue.sync {
        shared.buffers = buffers
        shared.recorder = recorder
        // Lost before the recording began.
        for buffer in buffers.values { _ = buffer.takeDropped() }
      }
    } catch {
      mic.stop()
      stopSources()
      throw error
    }

    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + 0.1, repeating: 0.1, leeway: .milliseconds(10))
    timer.setEventHandler { @Sendable [shared, weak self] in
      shared.drain()
      shared.recorder?.tick(at: hostNow())
      Task { @MainActor in self?.refreshSilenceReason() }
    }
    timer.resume()
    self.timer = timer
    var result = status()
    result["micDevice"] = mic.deviceName
    return result
  }

  func pause() throws -> [String: Any] {
    try withRecorder { $0.pause(at: hostNow()) }
    return status()
  }

  func resume() throws -> [String: Any] {
    try withRecorder { $0.resume(at: hostNow()) }
    return status()
  }

  func setMicMuted(_ params: [String: Any]) throws -> [String: Any] {
    guard let muted = params["muted"] as? Bool else {
      throw RPCError("invalid_params", "expected muted to be true or false")
    }
    try withRecorder { $0.setMicMuted(muted, at: hostNow()) }
    return status()
  }

  func stop() throws -> [String: Any] {
    guard isRecording else { throw RPCError("not_recording", "not recording") }
    let end = hostNow()
    stopSources()
    timer?.cancel()
    timer = nil
    return try queue.sync {
      defer {
        shared.recorder = nil
        shared.buffers = [:]
      }
      guard let recorder = shared.recorder else {
        throw RPCError("not_recording", "not recording")
      }
      recorder.end(at: end)
      shared.drain()
      let manifest = try recorder.stop(at: end)
      return ["manifestPath": recorder.manifestPath, "durationMs": manifest.durationMs]
    }
  }

  func status() -> [String: Any] {
    queue.sync {
      guard let recorder = shared.recorder else {
        return ["state": "idle", "elapsedMs": 0, "micMuted": false]
      }
      return [
        "state": recorder.failed ? "failed" : recorder.isPaused ? "paused" : "recording",
        "elapsedMs": recorder.elapsedMs(at: hostNow()), "micMuted": recorder.micMuted,
        "manifestPath": recorder.manifestPath,
      ]
    }
  }

  // Finishes a recording left behind by a process that died.
  func recover(_ params: [String: Any]) throws -> Any {
    let (root, names) = try Self.location(params)
    let directory = try root.descend(names)
    guard queue.sync(execute: { shared.recorder?.directory.isSame(as: directory) }) != true else {
      throw RPCError("already_recording", "that recording is still running")
    }
    let manifest = try Manifest.recover(directory)
    return try JSONSerialization.jsonObject(with: JSONEncoder().encode(manifest))
  }

  // The recordings root, and the names leading from it to the recording's own directory.
  private static func location(_ params: [String: Any]) throws -> (Directory, [String]) {
    let root = try Directory(root: params["rootDir"] as? String ?? "")
    return (root, try root.names(to: params["outputDir"] as? String ?? ""))
  }

  private func startTap(_ target: RecordingTarget, into buffer: AudioRingBuffer) throws {
    guard #available(macOS 14.2, *) else {
      throw RPCError("unsupported_os", "recording other apps needs macOS 14.2 or later")
    }
    let tap = AppTap(target: target, into: buffer)
    try tap.start()
    stopTap = { tap.stop() }
    tapReason = { tap.silenceReason }
    refreshSilenceReason()
  }

  private func refreshSilenceReason() {
    guard let reason = tapReason?() else { return }
    queue.async { [shared] in shared.silenceReason = reason }
  }

  private func stopSources() {
    mic?.stop()
    mic = nil
    stopTap?()
    stopTap = nil
    tapReason = nil
  }

  // `action` applies from now on: audio from before it goes in first.
  private func withRecorder(_ action: (Recorder) -> Void) throws {
    try queue.sync {
      guard let recorder = shared.recorder else {
        throw RPCError("not_recording", "not recording")
      }
      shared.drain()
      action(recorder)
    }
  }
}
