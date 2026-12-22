import AVFoundation
import CalAudioCore
import Foundation

/*
 * calaudio: meeting recording for Cal's Electron main process, over stdio like calkit
 * (see Router for the protocol). Audio goes straight to WAV files; only levels, file
 * paths and text cross the pipe.
 *
 * macOS asks for microphone and system-audio access on behalf of the app that started
 * calaudio, so the Electron app's Info.plist carries the usage descriptions. It never
 * asks for Screen Recording or Accessibility.
 */

// Cal going away must not kill this process before its recording is finished.
signal(SIGPIPE, SIG_IGN)

private let output = LineWriter { line in
  line.withUnsafeBytes { bytes in
    var done = 0
    while done < bytes.count {
      let count = write(STDOUT_FILENO, bytes.baseAddress! + done, bytes.count - done)
      if count < 0 && errno == EINTR { continue }
      if count <= 0 { return }
      done += count
    }
  }
}
@Sendable private func send(_ message: [String: Any]) {
  guard let line = Router.frame(message) else { return }
  output.send(line, replacing: message["event"] as? String == "levels" ? "levels" : nil)
}

@MainActor private func microphoneAccess() -> String {
  switch AVCaptureDevice.authorizationStatus(for: .audio) {
  case .authorized: return "authorized"
  case .notDetermined: return "notDetermined"
  case .restricted: return "restricted"
  default: return "denied"
  }
}

@MainActor private func permissions() -> [String: Any] {
  let version = ProcessInfo.processInfo.operatingSystemVersion
  var systemAudio = false
  if #available(macOS 14.2, *) { systemAudio = true }
  return [
    "microphone": microphoneAccess(),
    "systemAudioSupported": systemAudio,
    "speechAnalyzerSupported": AppleSpeech.isSupported,
    "osVersion": "\(version.majorVersion).\(version.minorVersion).\(version.patchVersion)",
  ]
}

@MainActor private let capture = Capture(send: send)
@MainActor private let router = Router(send: send)

MainActor.assumeIsolated {
  router.on("permissions") { _ in permissions() }
  router.on("requestMicAccess") { _ in
    _ = await AVCaptureDevice.requestAccess(for: .audio)
    return permissions()
  }
  router.on("listApps") { _ in Apps.listJSON() }
  router.on("listInputs") { _ in InputDevice.listJSON() }
  router.on("start") { try capture.start($0) }
  router.on("pause") { _ in try capture.pause() }
  router.on("resume") { _ in try capture.resume() }
  router.on("setMicMuted") { try capture.setMicMuted($0) }
  router.on("stop") { _ in try capture.stop() }
  router.on("status") { _ in capture.status() }
  router.on("recover") { try capture.recover($0) }
  router.on("appleSpeechStatus") { _ in await AppleSpeech.status() }
  router.on("transcribeApple") { try await AppleSpeech.transcribe($0) }
}

// Finishes any recording, then exits.
@MainActor private func quit() {
  if capture.isRecording { _ = try? capture.stop() }
  // Not for long, in case nobody is reading.
  output.flush(timeout: 1)
  exit(0)
}

signal(SIGTERM, SIG_IGN)
private let terminated = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
terminated.setEventHandler { MainActor.assumeIsolated { quit() } }
terminated.resume()

// Requests start in the order they came; only those that wait (access, speech) overlap.
Thread.detachNewThread {
  while let line = readLine() {
    DispatchQueue.main.async { MainActor.assumeIsolated { _ = router.accept(line) } }
  }
  // stdin closed: Cal quit or crashed.
  DispatchQueue.main.async { Task { @MainActor in quit() } }
}

RunLoop.main.run()
