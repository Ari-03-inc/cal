/*
 * Which app a sound comes from. Browsers and most call apps play audio from helper
 * processes, so each audio process is traced back to the app the user knows.
 */
public struct RunningApp: Equatable {
  public let pid: Int32
  public let bundleId: String
  public let name: String
  public init(pid: Int32, bundleId: String, name: String) {
    self.pid = pid
    self.bundleId = bundleId
    self.name = name
  }
  // Every tab of a browser plays through one process, so a browser can't be split by tab.
  public var isBrowser: Bool { browsers.contains { matches(bundleId, $0) } }
  public var isMeetingApp: Bool { meetingApps.contains { matches(bundleId, $0) } }
}

private let browsers = [
  "com.google.Chrome", "org.chromium.Chromium", "com.microsoft.edgemac", "com.brave.Browser",
  "com.vivaldi.Vivaldi", "com.operasoftware.Opera", "company.thebrowser.Browser",
  "company.thebrowser.dia", "com.openai.atlas", "ai.perplexity.comet", "com.apple.Safari",
  "com.apple.SafariTechnologyPreview", "org.mozilla.firefox", "app.zen-browser.zen",
]

private let meetingApps = [
  "us.zoom.xos", "com.microsoft.teams", "com.microsoft.teams2", "com.apple.FaceTime",
  "com.cisco.webexmeetingsapp", "Cisco-Systems.Spark", "com.tinyspeck.slackmacgap",
  "com.hnc.Discord", "net.whatsapp.WhatsApp", "com.skype.skype",
]

// Release channels and helpers add a suffix: com.google.Chrome.beta, com.google.Chrome.helper.
private func matches(_ bundleId: String, _ base: String) -> Bool {
  bundleId == base || bundleId.hasPrefix(base + ".")
}

public struct AudioProcess: Equatable {
  public let pid: Int32
  public let bundleId: String
  // The process macOS holds responsible for this one, then its parents, nearest first.
  public let lineage: [Int32]
  public init(pid: Int32, bundleId: String, lineage: [Int32]) {
    self.pid = pid
    self.bundleId = bundleId
    self.lineage = lineage
  }

  public func owner(among apps: [RunningApp]) -> RunningApp? {
    // Require positive ownership evidence (self, responsible PID, or verified parent lineage)
    // so an unrelated process with a similar bundle ID prefix is never pulled into capture.
    for pid in [pid] + lineage {
      if let app = apps.first(where: { $0.pid == pid }) { return app }
    }
    return nil
  }
}

/*
 * Which running app a recording follows. That is the one instance chosen, for as long as it
 * runs; other copies of the same app are never recorded with it. After it quits, the app is
 * picked up again by its bundle id, provided only one copy is running.
 */
public struct TargetApp: Equatable {
  public enum Match: Equatable {
    case running(pid: Int32)
    case notRunning
    // Several copies are running and none is the one chosen.
    case ambiguous
  }

  private var pid: Int32?
  private var bundleId: String?

  public init(pid: Int32?, bundleId: String?) {
    self.pid = pid
    self.bundleId = bundleId.flatMap { $0.isEmpty ? nil : $0 }
  }

  public mutating func find(among apps: [RunningApp]) -> Match {
    // The bundle id is compared too, since macOS gives old pids to new processes.
    if let app = apps.first(where: { $0.pid == pid }), bundleId == nil || app.bundleId == bundleId {
      if !app.bundleId.isEmpty { bundleId = app.bundleId }
      return .running(pid: app.pid)
    }
    guard let bundleId else { return .notRunning }
    let copies = apps.filter { $0.bundleId == bundleId }
    guard copies.count < 2 else { return .ambiguous }
    guard let app = copies.first else { return .notRunning }
    pid = app.pid
    return .running(pid: app.pid)
  }
}
