import AVFoundation

// Every track is written as 16 kHz mono 16-bit PCM, what speech models expect.
public let outputSampleRate = 16_000

public enum PCM {
  public static func int16(_ sample: Float) -> Int16 {
    guard sample.isFinite else { return 0 }
    return Int16((max(-1, min(1, sample)) * 32_767).rounded())
  }

  // Loudness of a run of samples, 0 (silence) to 1 (full scale).
  public static func rms(_ samples: some Collection<Int16>) -> Double {
    guard !samples.isEmpty else { return 0 }
    let sum = samples.reduce(0.0) { total, sample in
      let value = Double(sample) / 32_768
      return total + value * value
    }
    return (sum / Double(samples.count)).squareRoot()
  }
}

// Converts a continuous mono float32 stream to 16 kHz int16, keeping filter state between
// buffers so their joins don't click.
public final class Resampler {
  public let inputRate: Double
  private let converter: AVAudioConverter
  private let input: AVAudioFormat
  private let output: AVAudioFormat

  public init?(inputRate: Double) {
    guard inputRate.isFinite, inputRate > 0,
      let input = AVAudioFormat(standardFormatWithSampleRate: inputRate, channels: 1),
      let output = AVAudioFormat(
        standardFormatWithSampleRate: Double(outputSampleRate), channels: 1),
      let converter = AVAudioConverter(from: input, to: output)
    else { return nil }
    self.inputRate = inputRate
    self.input = input
    self.output = output
    self.converter = converter
  }

  public func process(_ samples: some Collection<Float>) -> [Int16] {
    guard !samples.isEmpty,
      let source = AVAudioPCMBuffer(
        pcmFormat: input, frameCapacity: AVAudioFrameCount(samples.count))
    else { return [] }
    source.frameLength = AVAudioFrameCount(samples.count)
    _ = UnsafeMutableBufferPointer(start: source.floatChannelData![0], count: samples.count)
      .update(from: samples)
    return convert(source, atEnd: .noDataNow)
  }

  // What the filter still held back, now that no more audio follows. The resampler is of no
  // use afterwards.
  public func finish() -> [Int16] { convert(nil, atEnd: .endOfStream) }

  private func convert(
    _ source: AVAudioPCMBuffer?, atEnd ending: AVAudioConverterInputStatus
  ) -> [Int16] {
    let frames = Double(source?.frameLength ?? 0)
    let capacity = frames * Double(outputSampleRate) / inputRate + 64
    var converted: [Int16] = []
    var next = source
    while true {
      guard
        let target = AVAudioPCMBuffer(
          pcmFormat: output, frameCapacity: AVAudioFrameCount(capacity))
      else { return converted }
      let status = converter.convert(to: target, error: nil) { _, state in
        state.pointee = next == nil ? ending : .haveData
        defer { next = nil }
        return next
      }
      let channel = UnsafeBufferPointer(
        start: target.floatChannelData![0], count: Int(target.frameLength))
      converted.append(contentsOf: channel.map(PCM.int16))
      // A full buffer may have left some behind; anything else means the input is used up.
      if status != .haveData || target.frameLength == 0 { return converted }
    }
  }
}
