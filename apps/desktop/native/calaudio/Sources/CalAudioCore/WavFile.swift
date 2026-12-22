import AVFoundation

public struct FileFailure: LocalizedError, Equatable {
  public let message: String
  public init(_ message: String) { self.message = message }
  public var errorDescription: String? { message }
  static func posix(_ action: String, _ name: String) -> FileFailure {
    FileFailure("\(action) \(name): \(String(cString: strerror(errno)))")
  }
}

// Writes all of `data` at `offset`.
func writeAll(_ data: Data, to descriptor: Int32, at offset: Int) -> Bool {
  data.withUnsafeBytes { bytes in
    var done = 0
    while done < bytes.count {
      let count = pwrite(
        descriptor, bytes.baseAddress! + done, bytes.count - done, off_t(offset + done))
      if count < 0 && errno == EINTR { continue }
      if count <= 0 { return false }
      done += count
    }
    return true
  }
}

/*
 * A 16 kHz mono 16-bit WAV file. The header is brought up to date after every write, so
 * the file is playable up to the last write even if the process dies.
 */
public final class WavFile {
  public static let headerSize = 44
  private let name: String
  private var descriptor: Int32

  // Refuses to replace a file that's already there.
  init(creating name: String, in directory: Directory) throws {
    self.name = name
    descriptor = try directory.create(name)
    guard writeAll(Self.header(sampleCount: 0), to: descriptor, at: 0) else {
      let failure = FileFailure.posix("write", name)
      Darwin.close(descriptor)
      descriptor = -1
      unlinkat(directory.descriptor, name, 0)
      throw failure
    }
  }

  deinit { if descriptor >= 0 { Darwin.close(descriptor) } }

  // Writes `samples` starting at sample `position`; safe to repeat after a failure.
  public func write(_ samples: some Collection<Int16>, at position: Int) throws {
    let data = samples.map(\.littleEndian).withUnsafeBytes { Data($0) }
    guard writeAll(data, to: descriptor, at: Self.headerSize + position * 2),
      writeAll(Self.header(sampleCount: position + samples.count), to: descriptor, at: 0)
    else { throw FileFailure.posix("write", name) }
  }

  public func close() throws {
    guard descriptor >= 0 else { return }
    guard fsync(descriptor) == 0 else { throw FileFailure.posix("flush", name) }
    Darwin.close(descriptor)
    descriptor = -1
  }

  // The most audio a header's 32-bit sizes can describe.
  static let maxDataBytes = Int(UInt32.max - 36)

  // Counts beyond what a header can say are brought to the nearest it can.
  public static func header(sampleCount: Int) -> Data {
    let bytes = UInt32(max(0, min(sampleCount, maxDataBytes / 2)) * 2)
    var data = Data()
    func append<T: FixedWidthInteger>(_ value: T) {
      withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
    }
    data.append(contentsOf: Array("RIFF".utf8))
    append(36 + bytes)
    data.append(contentsOf: Array("WAVEfmt ".utf8))
    append(UInt32(16))
    append(UInt16(1))  // PCM
    append(UInt16(1))  // one channel
    append(UInt32(outputSampleRate))
    append(UInt32(outputSampleRate * 2))  // bytes per second
    append(UInt16(2))  // bytes per frame
    append(UInt16(16))  // bits per sample
    data.append(contentsOf: Array("data".utf8))
    append(bytes)
    return data
  }

  // Opens an audio file for macOS's own readers, which only take paths: this one names the
  // file already opened, so what is read is what was checked.
  public static func reader(_ name: String, in directory: Directory) throws -> AVAudioFile {
    let descriptor = try directory.open(name)
    defer { Darwin.close(descriptor) }
    do {
      return try AVAudioFile(forReading: URL(fileURLWithPath: "/dev/fd/\(descriptor)"))
    } catch {
      throw RPCError(
        "invalid_audio",
        "couldn't read \(directory.path(of: name)): \(error.localizedDescription)")
    }
  }

  // The samples actually in one of our files, by its size, after making its header agree.
  // Nil when it isn't one of ours, or is too big for a WAV file.
  static func repair(_ name: String, in directory: Directory) throws -> Int? {
    let descriptor = try directory.open(name, O_RDWR)
    defer { Darwin.close(descriptor) }
    var found = [UInt8](repeating: 0, count: headerSize)
    guard pread(descriptor, &found, headerSize, 0) == headerSize else { return nil }
    let expected = [UInt8](header(sampleCount: 0))
    // Everything but the two size fields must match.
    guard found[0..<4] == expected[0..<4], found[8..<40] == expected[8..<40] else { return nil }
    let fileSize = lseek(descriptor, 0, SEEK_END)
    guard fileSize >= off_t(headerSize), fileSize - off_t(headerSize) <= off_t(maxDataBytes) else {
      return nil
    }
    let samples = (Int(fileSize) - headerSize) / 2
    let header = header(sampleCount: samples)
    if [UInt8](header) != found, !writeAll(header, to: descriptor, at: 0) {
      throw FileFailure.posix("write", name)
    }
    return samples
  }
}
