import AVFoundation
import XCTest

@testable import CalAudioCore

final class PCMTests: XCTestCase {
  func testInt16ClampsAndRounds() {
    XCTAssertEqual([0, 1, -1, 3, -3, .nan].map(PCM.int16), [0, 32_767, -32_767, 32_767, -32_767, 0])
  }

  func testRMS() {
    XCTAssertEqual(PCM.rms([Int16]()), 0)
    XCTAssertEqual(PCM.rms([Int16](repeating: 0, count: 100)), 0)
    XCTAssertEqual(PCM.rms([Int16](repeating: 16_384, count: 100)), 0.5, accuracy: 1e-9)
    let sine = tone(440, seconds: 1, rate: 16_000, amplitude: 1).map(PCM.int16)
    XCTAssertEqual(PCM.rms(sine), 0.5.squareRoot(), accuracy: 0.001)
  }

  func testResamplerKeepsLengthAndLevelAcrossBuffers() throws {
    for rate in [16_000.0, 24_000, 44_100, 48_000] {
      let resampler = try XCTUnwrap(Resampler(inputRate: rate))
      let input = tone(440, seconds: 2, rate: rate)
      let output = stride(from: 0, to: input.count, by: 1024).flatMap {
        resampler.process(Array(input[$0..<min($0 + 1024, input.count)]))
      }
      XCTAssertEqual(Double(output.count), 32_000, accuracy: 100, "\(rate) Hz")
      XCTAssertEqual(PCM.rms(output[1000..<31_000]), 0.3535, accuracy: 0.005, "\(rate) Hz")
      // A click where buffers join would jump further than a 440 Hz tone ever does.
      let steps = zip(output[1000...], output[1001...]).map { abs(Int($0) - Int($1)) }
      XCTAssertLessThan(try XCTUnwrap(steps.max()), 3000, "\(rate) Hz")
    }
  }

  func testResamplerRemovesWhatWouldAlias() throws {
    // 12 kHz can't exist at 16 kHz; sampled naively it would come out as a loud 4 kHz.
    let resampler = try XCTUnwrap(Resampler(inputRate: 48_000))
    let output = resampler.process(tone(12_000, seconds: 1, rate: 48_000))
    XCTAssertLessThan(PCM.rms(output[1000...]), 0.01)
  }

  func testResamplerRejectsUnusableRates() {
    for rate in [0, -48_000, Double.nan, .infinity, -Double.infinity] {
      XCTAssertNil(Resampler(inputRate: rate), "\(rate)")
    }
  }

  func testFinishingGivesBackEverySample() throws {
    let resampler = try XCTUnwrap(Resampler(inputRate: 48_000))
    let output = resampler.process(tone(440, seconds: 1, rate: 48_000))
    let tail = resampler.finish()
    XCTAssertGreaterThan(tail.count, 0)
    XCTAssertEqual(output.count + tail.count, 16_000, accuracy: 2)
  }
}

final class AudioRingBufferTests: XCTestCase {
  func testMonoAveragesInterleavedAndSeparateChannels() throws {
    for interleaved in [true, false] {
      let format = try XCTUnwrap(
        AVAudioFormat(
          commonFormat: .pcmFormatFloat32, sampleRate: 48_000, channels: 2,
          interleaved: interleaved))
      let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 3))
      buffer.frameLength = 3
      for frame in 0..<3 {
        buffer.floatChannelData![0][frame * buffer.stride] = Float(frame)
        buffer.floatChannelData![1][frame * buffer.stride] = 1
      }
      let ring = AudioRingBuffer(sampleCapacity: 16, bufferCapacity: 4)
      ring.write(buffer.audioBufferList, sampleRate: 48_000, hostTime: 1)
      XCTAssertEqual(ring.read()?.samples, [0.5, 1, 1.5], "interleaved: \(interleaved)")
    }
  }

  func testEmptyChannelsAreIgnored() {
    let ring = AudioRingBuffer(sampleCapacity: 16, bufferCapacity: 4)
    // An empty buffer must not count as a silent channel and halve the rest.
    for buffers in [[[], [0.5, 1]], [[0.5, 1], []]] as [[[Float]]] {
      withBufferList(buffers) { ring.write($0, sampleRate: 48_000, hostTime: 1) }
      XCTAssertEqual(ring.read()?.samples, [0.5, 1])
    }
    withBufferList([[], []]) { ring.write($0, sampleRate: 48_000, hostTime: 1) }
    XCTAssertNil(ring.read())
    XCTAssertEqual(ring.takeDropped(), 0)
  }

  func testKeepsOrderRateAndTimeAroundTheEnd() {
    // Seven samples at a time never line up with a buffer of sixteen.
    let ring = AudioRingBuffer(sampleCapacity: 16, bufferCapacity: 4)
    for round in 1...50 {
      let samples = (0..<7).map { Float(round * 10 + $0) }
      let time = UInt64(round) * 1_000_000
      withBufferList([samples]) {
        ring.write($0, sampleRate: Double(round), hostTime: time)
        ring.write($0, sampleRate: 1, hostTime: time)
      }
      let first = ring.read()
      XCTAssertEqual(first?.samples, samples)
      XCTAssertEqual(first?.sampleRate, Double(round))
      XCTAssertEqual(first?.time, AVAudioTime.seconds(forHostTime: time))
      XCTAssertEqual(ring.read()?.samples, samples)
      XCTAssertNil(ring.read())
    }
  }

  func testWithoutATimeTheBufferJustEnded() throws {
    let ring = AudioRingBuffer(sampleCapacity: 100, bufferCapacity: 4)
    let before = AVAudioTime.seconds(forHostTime: mach_absolute_time())
    withBufferList([[Float](repeating: 0, count: 100)]) {
      ring.write($0, sampleRate: 100, hostTime: nil)
    }
    XCTAssertEqual(try XCTUnwrap(ring.read()).time, before - 1, accuracy: 0.5)
  }

  func testCountsWhatItHasNoRoomFor() {
    let ring = AudioRingBuffer(sampleCapacity: 10, bufferCapacity: 3)
    let write = { (count: Int) in
      withBufferList([[Float](repeating: Float(count), count: count)]) {
        ring.write($0, sampleRate: 48_000, hostTime: 1)
      }
    }
    write(6)
    write(5)  // too many samples
    write(4)
    XCTAssertEqual(ring.takeDropped(), 5)
    XCTAssertEqual(ring.takeDropped(), 0)
    // What was there already is untouched.
    XCTAssertEqual(ring.read()?.samples, [Float](repeating: 6, count: 6))
    write(1)
    write(1)
    write(1)  // too many buffers
    XCTAssertEqual(ring.takeDropped(), 1)
    XCTAssertEqual(ring.read()?.samples.count, 4)
    write(11)  // never fits
    XCTAssertEqual(ring.takeDropped(), 11)
  }

  func testReadingWhileAnotherThreadWrites() {
    let ring = AudioRingBuffer(sampleCapacity: 1000, bufferCapacity: 16)
    let rounds = 20_000
    let done = DispatchSemaphore(value: 0)
    Thread.detachNewThread {
      for round in 0..<rounds {
        withBufferList([[Float](repeating: Float(round), count: 64)]) {
          ring.write($0, sampleRate: 48_000, hostTime: UInt64(round))
        }
      }
      done.signal()
    }
    var frames = 0
    var previous: Float = -1
    let take = {
      while let packet = ring.read() {
        let first = packet.samples[0]
        XCTAssertGreaterThan(first, previous)
        XCTAssertTrue(packet.samples.allSatisfy { $0 == first })
        previous = first
        frames += packet.samples.count
      }
    }
    while done.wait(timeout: .now()) != .success { take() }
    take()
    XCTAssertGreaterThan(frames, 0)
    XCTAssertEqual(frames + ring.takeDropped(), rounds * 64)
  }
}

final class LineWriterTests: XCTestCase {
  func testASlowReaderHoldsUpNobodyAndGetsOnlyTheLatestLevels() {
    let reading = DispatchSemaphore(value: 0)
    let started = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var written: [String] = []
    let writer = LineWriter {
      started.signal()
      reading.wait()
      written.append(String(decoding: $0, as: UTF8.self))
    }
    writer.send(Data("a".utf8))
    started.wait()
    for level in 1...1000 { writer.send(Data("level \(level)".utf8), replacing: "levels") }
    writer.send(Data("b".utf8))
    writer.send(Data("level 1001".utf8), replacing: "levels")
    writer.flush(timeout: 0.01)
    XCTAssertEqual(written, [])
    for _ in 0..<3 { reading.signal() }
    writer.flush(timeout: 5)
    XCTAssertEqual(written, ["a", "b", "level 1001"])
  }
}

final class SpeechValuesTests: XCTestCase {
  func testRangesSurviveUnusableTimes() {
    let range = SpeechValues.milliseconds
    XCTAssertEqual(range(1.2344, 2, 500), 1234..<2000)
    XCTAssertEqual(range(.nan, 2, 500), 500..<2000)
    XCTAssertEqual(range(1, .infinity, 500), 1000..<1000)
    XCTAssertEqual(range(1, 1e300, 500), 1000..<1000)
    XCTAssertEqual(range(.nan, .nan, 500), 500..<500)
    XCTAssertEqual(range(2, 1, 500), 2000..<2000)
  }

  func testConfidenceIgnoresWhatIsNotFinite() {
    XCTAssertEqual(SpeechValues.confidence([0.5, .nan, 1, .infinity]), 0.75)
    XCTAssertNil(SpeechValues.confidence([.nan]))
    XCTAssertNil(SpeechValues.confidence([]))
  }
}

final class WavFileTests: DirectoryTestCase {
  func testHeaderBytes() {
    let header = [UInt8](WavFile.header(sampleCount: 16_000))
    XCTAssertEqual(header.count, 44)
    XCTAssertEqual(String(decoding: header[0..<4], as: UTF8.self), "RIFF")
    XCTAssertEqual(Array(header[4..<8]), [0x24, 0x7D, 0, 0])  // 36 + 32,000
    XCTAssertEqual(String(decoding: header[8..<16], as: UTF8.self), "WAVEfmt ")
    XCTAssertEqual(Array(header[24..<28]), [0x80, 0x3E, 0, 0])  // 16,000 Hz
    XCTAssertEqual(Array(header[40..<44]), [0, 0x7D, 0, 0])
  }

  func testHeaderClampsCountsItCannotHold() {
    let size = { (count: Int) in
      WavFile.header(sampleCount: count)[40..<44].reversed().reduce(0) { $0 << 8 | Int($1) }
    }
    let most = WavFile.maxDataBytes / 2
    XCTAssertEqual(size(most), most * 2)
    XCTAssertEqual(size(most + 1), most * 2)
    XCTAssertEqual(size(.max), most * 2)
    XCTAssertEqual(size(-1), 0)
    XCTAssertEqual(size(.min), 0)
  }

  func testRepairGoesByTheSizeOfTheFile() throws {
    // Sparse, so the large ones take no room on disk.
    func repaired(_ name: String, bytes: Int) throws -> Int? {
      try WavFile(creating: name, in: opened()).close()
      XCTAssertEqual(truncate(file(name).path, off_t(bytes)), 0)
      return try WavFile.repair(name, in: opened())
    }
    let header = WavFile.headerSize
    let most = WavFile.maxDataBytes
    XCTAssertNil(try repaired("short.wav", bytes: header - 1))
    XCTAssertEqual(try repaired("empty.wav", bytes: header), 0)
    XCTAssertEqual(try repaired("odd.wav", bytes: header + 5), 2)
    XCTAssertEqual(try repaired("most.wav", bytes: header + most), most / 2)
    XCTAssertNil(try repaired("over.wav", bytes: header + most + 1))
  }

  func testSystemReadsItBeforeAndAfterClosing() throws {
    let url = file("a.wav")
    let wav = try WavFile(creating: "a.wav", in: opened())
    let half = tone(440, seconds: 0.5, rate: 16_000).map(PCM.int16)
    try wav.write(half, at: 0)
    XCTAssertEqual(try AVAudioFile(forReading: url).length, 8000)
    try wav.write(half, at: 8000)
    try wav.close()
    let read = try AVAudioFile(forReading: url)
    XCTAssertEqual(read.length, 16_000)
    XCTAssertEqual(read.fileFormat.sampleRate, 16_000)
    XCTAssertEqual(read.fileFormat.channelCount, 1)
    XCTAssertEqual(read.fileFormat.settings[AVLinearPCMBitDepthKey] as? Int, 16)
    XCTAssertEqual(try samples(in: url), half + half)
  }

  func testReaderReadsTheWholeFile() throws {
    let wav = try WavFile(creating: "a.wav", in: opened())
    let samples = tone(440, seconds: 0.5, rate: 16_000).map(PCM.int16)
    try wav.write(samples, at: 0)
    try wav.close()
    let read = try WavFile.reader("a.wav", in: opened())
    XCTAssertEqual(read.length, 8000)
    XCTAssertEqual(read.fileFormat.sampleRate, 16_000)
    let buffer = try XCTUnwrap(
      AVAudioPCMBuffer(pcmFormat: read.processingFormat, frameCapacity: 8000))
    try read.read(into: buffer)
    XCTAssertEqual(Int(buffer.frameLength), 8000)
    XCTAssertEqual(buffer.floatChannelData![0][100], Float(samples[100]) / 32_768, accuracy: 1e-4)

    try Data("text".utf8).write(to: file("b.wav"))
    XCTAssertThrowsError(try WavFile.reader("b.wav", in: opened())) {
      XCTAssertEqual(($0 as? RPCError)?.code, "invalid_audio")
    }
  }

  func testLinksAreRefused() throws {
    try WavFile(creating: "a.wav", in: opened()).close()
    let before = try Data(contentsOf: file("a.wav"))
    try link("link.wav", to: file("a.wav"))
    try link("dangling.wav", to: file("new.wav"))
    try assertRefused(WavFile.reader("link.wav", in: opened()))
    try assertRefused(WavFile.repair("link.wav", in: opened()) as Any)
    try assertRefused(WavFile(creating: "link.wav", in: opened()))
    try assertRefused(WavFile(creating: "dangling.wav", in: opened()))
    XCTAssertEqual(try Data(contentsOf: file("a.wav")), before)
    XCTAssertFalse(FileManager.default.fileExists(atPath: file("new.wav").path))
  }

  func testNeverReplacesAFile() throws {
    try Data("keep".utf8).write(to: file("a.wav"))
    XCTAssertThrowsError(try WavFile(creating: "a.wav", in: opened()))
    XCTAssertEqual(try Data(contentsOf: file("a.wav")), Data("keep".utf8))
  }
}
