import AppKit
import CalAudioCore
import CoreAudio

// Thin wrappers over Core Audio's property API.
extension AudioObjectID {
  static let system = AudioObjectID(kAudioObjectSystemObject)

  static func address(
    _ selector: AudioObjectPropertySelector,
    _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal
  ) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(
      mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
  }

  // A fixed-size property, or nil when the object doesn't have it.
  func value<T>(_ selector: AudioObjectPropertySelector, _ initial: T) -> T? {
    var address = Self.address(selector)
    var value = initial
    var size = UInt32(MemoryLayout<T>.size)
    let status = withUnsafeMutablePointer(to: &value) {
      AudioObjectGetPropertyData(self, &address, 0, nil, &size, $0)
    }
    return status == noErr ? value : nil
  }

  func string(_ selector: AudioObjectPropertySelector) -> String? {
    var address = Self.address(selector)
    var value: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    guard AudioObjectGetPropertyData(self, &address, 0, nil, &size, &value) == noErr else {
      return nil
    }
    return value?.takeRetainedValue() as String?
  }

  func objects(_ selector: AudioObjectPropertySelector) -> [AudioObjectID] {
    var address = Self.address(selector)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(self, &address, 0, nil, &size) == noErr, size > 0 else {
      return []
    }
    var ids = [AudioObjectID](
      repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(self, &address, 0, nil, &size, &ids) == noErr else {
      return []
    }
    return Array(ids.prefix(Int(size) / MemoryLayout<AudioObjectID>.size))
  }

  var hasInput: Bool {
    var address = Self.address(kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput)
    var size: UInt32 = 0
    return AudioObjectGetPropertyDataSize(self, &address, 0, nil, &size) == noErr && size > 0
  }
}

// Calls `action` on the main queue whenever a property of `object` (by default the audio
// system itself) changes, until released. `registered` reports whether Core Audio accepted
// the listener so callers can fall back to periodic reconciliation if registration failed.
final class PropertyListener {
  let registered: Bool
  private let object: AudioObjectID
  private var address: AudioObjectPropertyAddress
  private let block: AudioObjectPropertyListenerBlock

  init(
    _ selector: AudioObjectPropertySelector, of object: AudioObjectID = .system,
    action: @escaping @MainActor () -> Void
  ) {
    self.object = object
    address = AudioObjectID.address(selector)
    block = { _, _ in MainActor.assumeIsolated { action() } }
    registered = AudioObjectAddPropertyListenerBlock(object, &address, .main, block) == noErr
  }

  deinit {
    if registered { AudioObjectRemovePropertyListenerBlock(object, &address, .main, block) }
  }
}

struct InputDevice {
  let id: AudioObjectID
  let uid: String
  let name: String

  init?(_ id: AudioObjectID) {
    guard id != kAudioObjectUnknown, let uid = id.string(kAudioDevicePropertyDeviceUID) else {
      return nil
    }
    self.id = id
    self.uid = uid
    name = id.string(kAudioObjectPropertyName) ?? uid
  }

  static var systemDefault: InputDevice? {
    AudioObjectID.system.value(kAudioHardwarePropertyDefaultInputDevice, AudioObjectID(0))
      .flatMap(InputDevice.init)
  }

  static var all: [InputDevice] {
    AudioObjectID.system.objects(kAudioHardwarePropertyDevices).filter(\.hasInput)
      .compactMap(InputDevice.init)
  }

  static func listJSON() -> [[String: Any]] {
    let standard = systemDefault?.uid
    return all.map { device in
      [
        "uid": device.uid, "name": device.name, "isDefault": device.uid == standard,
        "sampleRate": device.id.value(kAudioDevicePropertyNominalSampleRate, Float64(0)) ?? 0,
      ]
    }
  }
}

// A process Core Audio knows about, with the app it belongs to.
struct AudioClient {
  let object: AudioObjectID
  let owner: RunningApp
  // Playing sound, not just listening to a microphone.
  var isActive: Bool { (object.value(kAudioProcessPropertyIsRunningOutput, UInt32(0)) ?? 0) != 0 }

  static func all(among apps: [RunningApp]) -> [AudioClient] {
    AudioObjectID.system.objects(kAudioHardwarePropertyProcessObjectList).compactMap { object in
      guard let pid = object.value(kAudioProcessPropertyPID, pid_t(-1)), pid > 0 else { return nil }
      let process = AudioProcess(
        pid: pid, bundleId: object.string(kAudioProcessPropertyBundleID) ?? "",
        lineage: lineage(of: pid))
      return process.owner(among: apps).map { AudioClient(object: object, owner: $0) }
    }
  }
}

enum Apps {
  // Running apps a person would recognize: not background processes, macOS's own agents,
  // nor the helper apps inside another app's bundle.
  static func running() -> [RunningApp] {
    NSWorkspace.shared.runningApplications.compactMap { app in
      guard app.activationPolicy != .prohibited, let path = app.bundleURL?.path,
        path.hasSuffix(".app"), !path.contains(".app/Contents/"),
        app.activationPolicy == .regular || !path.hasPrefix("/System/Library/")
      else { return nil }
      return RunningApp(
        pid: app.processIdentifier, bundleId: app.bundleIdentifier ?? "",
        name: app.localizedName ?? app.bundleIdentifier ?? "")
    }
  }

  // Apps using audio now, plus call apps and browsers that haven't started to. Cal itself,
  // which started this process, is left out.
  static func listJSON() -> [[String: Any]] {
    let apps = running().filter { $0.pid != getppid() }
    let clients = Dictionary(grouping: AudioClient.all(among: apps), by: \.owner.pid)
    var rows: [(app: RunningApp, active: Bool)] = []
    for app in apps where clients[app.pid] != nil || app.isBrowser || app.isMeetingApp {
      rows.append((app, clients[app.pid]?.contains(where: \.isActive) ?? false))
    }
    rows.sort { a, b in
      if a.active != b.active { return a.active }
      return a.app.name.localizedCaseInsensitiveCompare(b.app.name) == .orderedAscending
    }
    return rows.map { app, active in
      [
        "pid": Int(app.pid), "bundleId": app.bundleId, "name": app.name,
        "isBrowser": app.isBrowser, "audioActive": active,
      ]
    }
  }
}

/*
 * The process macOS holds responsible for `pid`, then its parents. The first is how
 * Safari's audio, played by a shared WebKit process that launchd starts, is traced back to
 * Safari. It has no public API, so it is looked up by name and skipped if ever gone;
 * parents alone still lead most helpers to their app.
 */
private func lineage(of pid: pid_t) -> [pid_t] {
  var found: [pid_t] = []
  if let responsible = responsiblePid?(pid), responsible > 0, responsible != pid {
    found.append(responsible)
  }
  var current = pid
  for _ in 0..<8 {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.size)
    guard proc_pidinfo(current, PROC_PIDTBSDINFO, 0, &info, size) == size, info.pbi_ppid > 1 else {
      break
    }
    current = pid_t(info.pbi_ppid)
    found.append(current)
  }
  return found
}

private let responsiblePid: (@convention(c) (pid_t) -> pid_t)? = {
  let anywhere = UnsafeMutableRawPointer(bitPattern: -2)  // RTLD_DEFAULT
  return dlsym(anywhere, "responsibility_get_pid_responsible_for_pid").map {
    unsafeBitCast($0, to: (@convention(c) (pid_t) -> pid_t).self)
  }
}()
