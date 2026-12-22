import Foundation

public enum Track: String, Codable, CaseIterable, Sendable {
  // You, and everyone else.
  case mic, app
}

public struct SegmentRecord: Codable, Equatable {
  public var track: Track
  public var index: Int
  // The file's name within the recording's directory.
  public var file: String
  public var startOffsetMs: Int
  public var endOffsetMs: Int
  public var durationMs: Int
  public var sampleCount: Int

  init(track: Track, index: Int, startSample: Int, sampleCount: Int) {
    self.track = track
    self.index = index
    file = Self.fileName(track, index)
    startOffsetMs = milliseconds(samples: startSample)
    endOffsetMs = milliseconds(samples: startSample + sampleCount)
    durationMs = endOffsetMs - startOffsetMs
    self.sampleCount = sampleCount
  }

  static func fileName(_ track: Track, _ index: Int) -> String {
    String(format: "%@-%04d.wav", track.rawValue, index)
  }
}

public struct Pause: Codable, Equatable {
  // Where in the recording it happened, and how long it lasted.
  public var atMs: Int
  public var durationMs: Int
}

public struct Manifest: Codable, Equatable {
  public enum State: String, Codable { case recording, stopped, recovered }

  public var version = 1
  public var state = State.recording
  public var sampleRate = outputSampleRate
  public var startedAt: String
  public var durationMs = 0
  public var tracks: [Track]
  public var pauses: [Pause] = []
  public var segments: [SegmentRecord] = []

  public static let fileName = "manifest.json"

  private static let temporaryName = ".\(fileName).tmp"

  public static func read(from directory: Directory) throws -> Manifest {
    let handle = FileHandle(
      fileDescriptor: try directory.open(fileName), closeOnDealloc: true)
    return try JSONDecoder().decode(Manifest.self, from: handle.readToEnd() ?? Data())
  }

  // Writes a temporary file and renames it over the old manifest, so a reader (or a
  // crash) sees either the old one or the new one, never half of one.
  public func write(to directory: Directory) throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    let data = try encoder.encode(self)
    let temporary = Self.temporaryName
    // One left by a crash.
    unlinkat(directory.descriptor, temporary, 0)
    let descriptor = try directory.create(temporary)
    let written = writeAll(data, to: descriptor, at: 0) && fsync(descriptor) == 0
    let failure = FileFailure.posix("write", temporary)
    Darwin.close(descriptor)
    guard written else {
      unlinkat(directory.descriptor, temporary, 0)
      throw failure
    }
    guard
      renameat(directory.descriptor, temporary, directory.descriptor, Self.fileName) == 0,
      fsync(directory.descriptor) == 0
    else { throw FileFailure.posix("replace", Self.fileName) }
  }

  /*
   * Finishes a recording whose process died: adds the segment files that hadn't reached
   * the manifest yet, with headers matching what's really in them. A finished recording
   * comes back as it is, and a link where a segment belongs is refused.
   */
  public static func recover(_ directory: Directory) throws -> Manifest {
    var manifest = try read(from: directory)
    guard manifest.state == .recording else { return manifest }
    for segment in manifest.segments {
      try refuseLink(SegmentRecord.fileName(segment.track, segment.index), in: directory)
    }
    for track in manifest.tracks {
      let listed = manifest.segments.filter { $0.track == track }
      var index = (listed.map(\.index).max() ?? 0) + 1
      var start = listed.reduce(0) { $0 + $1.sampleCount }
      while true {
        let name = SegmentRecord.fileName(track, index)
        try refuseLink(name, in: directory)
        guard directory.type(of: name) == S_IFREG,
          let samples = try WavFile.repair(name, in: directory), samples > 0
        else { break }
        manifest.segments.append(
          SegmentRecord(track: track, index: index, startSample: start, sampleCount: samples))
        start += samples
        index += 1
      }
    }
    manifest.durationMs = manifest.segments.map(\.endOffsetMs).max() ?? 0
    manifest.state = .recovered
    try manifest.write(to: directory)
    return manifest
  }

  private static func refuseLink(_ name: String, in directory: Directory) throws {
    if directory.type(of: name) == S_IFLNK {
      throw RPCError("invalid_path", "\(directory.path(of: name)) is a link")
    }
  }
}
