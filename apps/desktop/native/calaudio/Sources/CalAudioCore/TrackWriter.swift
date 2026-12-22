import Foundation

// More audio is waiting for the disk than may be kept in memory.
struct StorageFailure: LocalizedError {
  let message: String
  var errorDescription: String? { message }
}

/*
 * One track's samples, split into WAV files of `segmentSamples` each. Samples wait in
 * memory for about half a second between writes. If a write fails they stay there and go
 * out with the next one, so a disk that fills up and is soon cleared loses nothing. Past
 * `pendingLimit` samples the writer gives up and takes no more.
 */
final class TrackWriter {
  // Two minutes, or about 4 MB.
  static let pendingLimit = 120 * outputSampleRate

  let track: Track
  private let directory: Directory
  private let segmentSamples: Int
  private let pendingLimit: Int
  private let onSegment: (SegmentRecord) -> Void
  private let flushSamples = outputSampleRate / 2
  private var index = 1
  private var segmentStart = 0
  private var written = 0
  private(set) var pending: [Int16] = []
  private var file: WavFile?
  private var failure: StorageFailure?

  init(
    track: Track, directory: Directory, segmentSamples: Int, pendingLimit: Int,
    onSegment: @escaping (SegmentRecord) -> Void
  ) {
    self.track = track
    self.directory = directory
    self.segmentSamples = segmentSamples
    self.pendingLimit = pendingLimit
    self.onSegment = onSegment
  }

  // Samples taken so far: where on the timeline the next one goes.
  var position: Int { segmentStart + written + pending.count }

  // Whether samples wait that should have been written by now.
  var isBehind: Bool { pending.count >= flushSamples }

  func append(_ samples: some Collection<Int16>) throws {
    if let failure { throw failure }
    pending.append(contentsOf: samples)
    do {
      try writeWholeSegments()
      if isBehind { try flush(pending.count) }
    } catch {
      guard pending.count > pendingLimit else { throw error }
      let failure = StorageFailure(message: error.localizedDescription)
      self.failure = failure
      throw failure
    }
  }

  func appendSilence(until end: Int) throws {
    while position < end {
      try append(repeatElement(0, count: min(end - position, outputSampleRate)))
    }
  }

  // Writes what is waiting, even after giving up: the disk may have room again.
  func finish() throws {
    try writeWholeSegments()
    if !pending.isEmpty { try flush(pending.count) }
    if written > 0 { try closeSegment() }
  }

  private func writeWholeSegments() throws {
    while written + pending.count >= segmentSamples {
      try flush(segmentSamples - written)
      try closeSegment()
    }
  }

  private func flush(_ count: Int) throws {
    guard count > 0 else { return }
    let file = try self.file
      ?? WavFile(creating: SegmentRecord.fileName(track, index), in: directory)
    self.file = file
    try file.write(pending.prefix(count), at: written)
    pending.removeFirst(count)
    written += count
  }

  private func closeSegment() throws {
    try file?.close()
    let segment = SegmentRecord(
      track: track, index: index, startSample: segmentStart, sampleCount: written)
    file = nil
    segmentStart += written
    written = 0
    index += 1
    onSegment(segment)
  }
}
