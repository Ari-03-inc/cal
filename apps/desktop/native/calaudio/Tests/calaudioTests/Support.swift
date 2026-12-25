import AVFoundation
import XCTest

@testable import CalAudioCore

// A sine tone as mono float32.
func tone(_ hertz: Double, seconds: Double, rate: Double, amplitude: Float = 0.5) -> [Float] {
  (0..<Int((seconds * rate).rounded())).map {
    amplitude * Float(sin(2 * .pi * hertz * Double($0) / rate))
  }
}

// How strongly `hertz` is present, as the amplitude of a sine.
func strength(of hertz: Double, in samples: some Collection<Int16>) -> Double {
  var real = 0.0
  var imaginary = 0.0
  for (index, sample) in samples.enumerated() {
    let angle = 2 * .pi * hertz * Double(index) / Double(outputSampleRate)
    real += Double(sample) / 32_768 * cos(angle)
    imaginary += Double(sample) / 32_768 * sin(angle)
  }
  return 2 * (real * real + imaginary * imaginary).squareRoot() / Double(max(1, samples.count))
}

// Calls `body` with a buffer list holding each of `channels` in a buffer of its own.
func withBufferList(_ buffers: [[Float]], _ body: (UnsafePointer<AudioBufferList>) -> Void) {
  let list = AudioBufferList.allocate(maximumBuffers: buffers.count)
  defer { free(list.unsafeMutablePointer) }
  let copies = buffers.map { samples in
    let copy = UnsafeMutableBufferPointer<Float>.allocate(capacity: max(1, samples.count))
    _ = copy.update(fromContentsOf: samples)
    return copy
  }
  defer { copies.forEach { $0.deallocate() } }
  for (index, copy) in copies.enumerated() {
    list[index] = AudioBuffer(
      mNumberChannels: 1, mDataByteSize: UInt32(buffers[index].count * 4),
      mData: UnsafeMutableRawPointer(copy.baseAddress!))
  }
  body(list.unsafePointer)
}

func samples(in url: URL) throws -> [Int16] {
  let data = try Data(contentsOf: url).dropFirst(WavFile.headerSize)
  return stride(from: data.startIndex, to: data.endIndex - 1, by: 2).map {
    Int16(bitPattern: UInt16(data[$0]) | UInt16(data[$0 + 1]) << 8)
  }
}

class DirectoryTestCase: XCTestCase {
  var directory: URL!

  override func setUpWithError() throws {
    directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("calaudio-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    try FileManager.default.removeItem(at: directory)
  }

  // The same directory, as calaudio holds it.
  func opened() throws -> Directory { try Directory(root: directory.path) }

  func link(_ name: String, to target: URL) throws {
    try FileManager.default.createSymbolicLink(at: file(name), withDestinationURL: target)
  }

  func assertRefused(
    _ action: @autoclosure () throws -> Any, line: UInt = #line
  ) {
    XCTAssertThrowsError(try action(), line: line) {
      XCTAssertEqual(($0 as? RPCError)?.code, "invalid_path", "\($0)", line: line)
    }
  }

  func file(_ name: String) -> URL { directory.appendingPathComponent(name) }
}
