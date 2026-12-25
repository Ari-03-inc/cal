import AVFoundation
import CalAudioCore

func hostNow() -> Double { AVAudioTime.seconds(forHostTime: mach_absolute_time()) }

/*
 * Your microphone. The audio engine stops itself when its device changes or goes away
 * (AirPods connecting, a headset unplugged), so this starts a new one on the chosen
 * device, or the Mac's default while the chosen one is gone.
 */
@MainActor
final class MicSource {
  private let uid: String?
  private let buffer: AudioRingBuffer
  private let onRouteChange: (String) -> Void
  private var engine: AVAudioEngine?
  private var device: InputDevice?
  private var observer: NSObjectProtocol?
  private var listeners: [PropertyListener] = []
  private var restart: Task<Void, Never>?

  // `uid` nil follows the Mac's default input.
  init(uid: String?, into buffer: AudioRingBuffer, onRouteChange: @escaping (String) -> Void) {
    self.uid = uid
    self.buffer = buffer
    self.onRouteChange = onRouteChange
  }

  var deviceName: String { device?.name ?? "" }

  func start() throws {
    if let uid, !InputDevice.all.contains(where: { $0.uid == uid }) {
      throw RPCError("no_input_device", "no input device \(uid)")
    }
    try open()
    listeners = [kAudioHardwarePropertyDefaultInputDevice, kAudioHardwarePropertyDevices].map {
      PropertyListener($0) { [weak self] in self?.routeMayHaveChanged() }
    }
  }

  func stop() {
    listeners = []
    restart?.cancel()
    restart = nil
    close()
  }

  private func wanted() -> InputDevice? {
    uid.flatMap { uid in InputDevice.all.first { $0.uid == uid } } ?? .systemDefault
  }

  private func open() throws {
    guard let device = wanted() else { throw RPCError("no_input_device", "no microphone") }
    let engine = AVAudioEngine()
    let input = engine.inputNode
    try input.auAudioUnit.setDeviceID(device.id)
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
      throw RPCError("no_input_device", "\(device.name) has no usable input")
    }
    let ring = buffer
    input.installTap(
      onBus: 0, bufferSize: AVAudioFrameCount(format.sampleRate / 10), format: format
    ) { @Sendable buffer, when in
      ring.write(
        buffer.audioBufferList, sampleRate: buffer.format.sampleRate,
        hostTime: when.isHostTimeValid ? when.hostTime : nil)
    }
    do {
      engine.prepare()
      try engine.start()
    } catch {
      input.removeTap(onBus: 0)
      throw RPCError("microphone_failed", "couldn't start \(device.name): \(error.localizedDescription)")
    }
    self.engine = engine
    self.device = device
    observer = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main
    ) { [weak self] _ in MainActor.assumeIsolated { self?.routeMayHaveChanged() } }
  }

  private func close() {
    observer.map(NotificationCenter.default.removeObserver)
    observer = nil
    engine?.inputNode.removeTap(onBus: 0)
    engine?.stop()
    engine = nil
  }

  // Waits for a burst of changes to settle, then reopens the microphone if it needs it,
  // trying again each second while there is none.
  private func routeMayHaveChanged() {
    restart?.cancel()
    restart = Task { [weak self] in
      var delay = Duration.milliseconds(300)
      while true {
        try? await Task.sleep(for: delay)
        guard !Task.isCancelled, let self else { return }
        // Opening a device itself posts a change, with the engine left running.
        if self.engine?.isRunning == true, self.wanted()?.uid == self.device?.uid { return }
        self.close()
        do {
          try self.open()
          self.onRouteChange(self.deviceName)
          return
        } catch {
          delay = .seconds(1)
        }
      }
    }
  }
}
