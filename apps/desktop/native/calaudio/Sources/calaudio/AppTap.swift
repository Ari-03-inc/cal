import AppKit
import CalAudioCore
import CoreAudio
import Foundation

/*
 * What an app plays, or the whole Mac, through a Core Audio process tap. The tap is
 * private to this process and leaves the sound audible. It sits in an aggregate device
 * holding nothing else, so no microphone or speaker is opened with it.
 *
 * An app's audio processes come and go (a browser starts its audio service with the first
 * sound), so the tap is rebuilt when they change. It is also rebuilt when the Mac's output
 * changes, since the tap's format follows the output device, and when that format changes
 * on the same device: Bluetooth headphones drop to a lower rate once their microphone is
 * in use, and audio labeled with the old rate would play at the wrong speed. TapSupervisor
 * decides when, and tries again when it can't be done.
 */
@available(macOS 14.2, *)
@MainActor
final class AppTap {
  // What to tap: these processes, or everything when there is no `app`.
  private struct Plan: Equatable {
    var app: TargetApp.Match?
    var processes: [AudioObjectID] = []
  }

  private var app: TargetApp?
  private let buffer: AudioRingBuffer
  private let queue = DispatchQueue(label: "dev.aritra.cal.calaudio.tap", qos: .userInteractive)
  private var tap = AudioObjectID(kAudioObjectUnknown)
  private var aggregate = AudioObjectID(kAudioObjectUnknown)
  private var ioProc: AudioDeviceIOProcID?
  private var supervisor: TapSupervisor<Plan>!
  private var listeners: [PropertyListener] = []
  private var observers: [NSObjectProtocol] = []
  // The rates of the open tap and its device, and what watches them.
  private var rates: [Float64?] = []
  private var rateListeners: [PropertyListener] = []
  // Periodic fallback if any Core Audio property listener failed to register.
  private var reconcileTimer: DispatchSourceTimer?
  private var emptyReason = "no_buffers"

  init(target: RecordingTarget, into buffer: AudioRingBuffer) {
    if case .app(let pid, let bundleId) = target {
      app = TargetApp(pid: pid, bundleId: bundleId)
    }
    self.buffer = buffer
    supervisor = TapSupervisor(
      plan: { [unowned self] in plan() }, open: { [unowned self] in try open($0) },
      close: { [unowned self] in close() })
  }

  // Why there's no audio when none arrives.
  var silenceReason: String {
    supervisor.failure.map { "tap_failed: \($0.localizedDescription)" } ?? emptyReason
  }

  func start() throws {
    switch plan().app {
    case .notRunning: throw RPCError("app_not_found", "that app isn't running")
    case .ambiguous:
      throw RPCError("app_ambiguous", "more than one copy of that app is running; choose one")
    default: break
    }
    // Before the tap is planned and opened, so no change after that is missed.
    listeners = [
      PropertyListener(kAudioHardwarePropertyProcessObjectList) { [weak self] in
        self?.supervisor.planMayHaveChanged()
      },
      PropertyListener(kAudioHardwarePropertyDefaultOutputDevice) { [weak self] in
        self?.supervisor.reopen()
      },
    ]
    // Core Audio can hear of an app's process before the list of running apps does.
    observers = [
      NSWorkspace.didLaunchApplicationNotification,
      NSWorkspace.didTerminateApplicationNotification,
    ].map {
      NSWorkspace.shared.notificationCenter.addObserver(forName: $0, object: nil, queue: .main) {
        [weak self] _ in MainActor.assumeIsolated { self?.supervisor.planMayHaveChanged() }
      }
    }
    do { try supervisor.start() } catch {
      stop()
      throw error
    }
    ensureReconcileTimer()
  }

  func stop() {
    reconcileTimer?.cancel()
    reconcileTimer = nil
    listeners = []
    observers.forEach(NSWorkspace.shared.notificationCenter.removeObserver)
    observers = []
    supervisor.stop()
  }

  private func ensureReconcileTimer() {
    let allRegistered =
      listeners.allSatisfy(\.registered) && rateListeners.allSatisfy(\.registered)
    if allRegistered {
      reconcileTimer?.cancel()
      reconcileTimer = nil
      return
    }
    guard reconcileTimer == nil else { return }
    let timer = DispatchSource.makeTimerSource(queue: .main)
    timer.schedule(deadline: .now() + .seconds(2), repeating: .seconds(2))
    timer.setEventHandler { [weak self] in
      MainActor.assumeIsolated {
        self?.supervisor.planMayHaveChanged()
        self?.rateMayHaveChanged()
      }
    }
    timer.resume()
    reconcileTimer = timer
  }

  private func plan() -> Plan {
    guard app != nil else { return Plan() }
    let apps = Apps.running()
    let match = app?.find(among: apps)
    guard case .running(let pid) = match else { return Plan(app: match) }
    let processes = AudioClient.all(among: apps).filter { $0.owner.pid == pid }
    return Plan(app: match, processes: processes.map(\.object).sorted())
  }

  private func currentRates() -> [Float64?] {
    [
      tap.value(kAudioTapPropertyFormat, AudioStreamBasicDescription())?.mSampleRate,
      aggregate.value(kAudioDevicePropertyNominalSampleRate, Float64(0)),
    ]
  }

  // Opening the tap can itself post a change, so only a different rate reopens it.
  private func rateMayHaveChanged() {
    if ioProc != nil, currentRates() != rates { supervisor.reopen() }
  }

  private func open(_ plan: Plan) throws {
    let description: CATapDescription
    switch plan.app {
    case nil: description = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
    case .running where !plan.processes.isEmpty:
      description = CATapDescription(stereoMixdownOfProcesses: plan.processes)
    // Nothing to tap for now; the listeners will be back.
    case .running: return emptyReason = "app_has_no_audio"
    case .notRunning: return emptyReason = "app_not_running"
    case .ambiguous: return emptyReason = "app_ambiguous"
    }
    description.name = "Cal meeting audio"
    description.isPrivate = true
    description.muteBehavior = .unmuted
    do {
      try check(AudioHardwareCreateProcessTap(description, &tap), "create the tap")
      // Before the format is read, so no change after that is missed.
      rateListeners = [
        PropertyListener(kAudioTapPropertyFormat, of: tap) { [weak self] in
          self?.rateMayHaveChanged()
        }
      ]
      guard
        let format = tap.value(kAudioTapPropertyFormat, AudioStreamBasicDescription()),
        format.mSampleRate > 0, format.mFormatID == kAudioFormatLinearPCM,
        format.mFormatFlags & kAudioFormatFlagIsFloat != 0, format.mBitsPerChannel == 32
      else { throw RPCError("system_audio_failed", "the tap has an unexpected audio format") }
      let composition: [String: Any] = [
        kAudioAggregateDeviceNameKey: "Cal meeting audio",
        kAudioAggregateDeviceUIDKey: "dev.aritra.cal.calaudio.\(UUID().uuidString)",
        kAudioAggregateDeviceIsPrivateKey: true,
        kAudioAggregateDeviceIsStackedKey: false,
        // Starting must not wait for the app's first sound.
        kAudioAggregateDeviceTapAutoStartKey: false,
        kAudioAggregateDeviceTapListKey: [
          [
            kAudioSubTapUIDKey: description.uuid.uuidString,
            kAudioSubTapDriftCompensationKey: true,
          ]
        ],
      ]
      try check(
        AudioHardwareCreateAggregateDevice(composition as CFDictionary, &aggregate),
        "create the capture device")
      rateListeners.append(
        PropertyListener(kAudioDevicePropertyNominalSampleRate, of: aggregate) { [weak self] in
          self?.rateMayHaveChanged()
        })
      rates = [format.mSampleRate, currentRates()[1]]
      let ring = buffer
      let rate = format.mSampleRate
      try check(
        AudioDeviceCreateIOProcIDWithBlock(&ioProc, aggregate, queue) { @Sendable _, input, time, _, _ in
          let captured = time.pointee
          ring.write(
            input, sampleRate: rate,
            hostTime: captured.mFlags.contains(.hostTimeValid) ? captured.mHostTime : nil)
        }, "read the capture device")
      try check(AudioDeviceStart(aggregate, ioProc), "start the capture device")
      emptyReason = "no_buffers"
      ensureReconcileTimer()
    } catch {
      close()
      throw error
    }
  }

  private func close() {
    rateListeners = []
    if let ioProc {
      AudioDeviceStop(aggregate, ioProc)
      AudioDeviceDestroyIOProcID(aggregate, ioProc)
    }
    ioProc = nil
    if aggregate != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(aggregate) }
    aggregate = AudioObjectID(kAudioObjectUnknown)
    if tap != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tap) }
    tap = AudioObjectID(kAudioObjectUnknown)
  }

  private func check(_ status: OSStatus, _ action: String) throws {
    guard status == noErr else {
      throw RPCError("system_audio_failed", "couldn't \(action) (\(status))")
    }
  }
}
