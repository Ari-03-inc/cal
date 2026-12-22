import AVFoundation
import CalAudioAtomics

/*
 * Carries one track's audio from the thread Core Audio delivers it on to the queue that
 * mixes, resamples and writes it. All memory is set aside up front and nothing locks, so
 * `write` is safe on a real-time thread: it copies the frames, or counts them as dropped
 * when there's no room.
 *
 * One thread reads. Writers take turns: if a device being replaced and its replacement ever
 * deliver at the same moment, the later one's buffer is dropped rather than mixed up.
 */
public final class AudioRingBuffer: @unchecked Sendable {
  public struct Packet: Equatable {
    // Every channel averaged into one.
    public let samples: [Float]
    public let sampleRate: Double
    // The host time, in seconds, of the first sample.
    public let time: Double
  }

  private struct Slot {
    var start: UInt64 = 0
    var frames = 0
    var channels = 0
    var sampleRate = 0.0
    var hostTime: UInt64 = 0
    // Whether hostTime is when the buffer ended (its arrival) rather than began.
    var timedAtEnd = false
  }

  private let samples: UnsafeMutableBufferPointer<Float>
  private let slots: UnsafeMutableBufferPointer<Slot>
  // Counters only ever go up; the place in memory is what's left after dividing by the size.
  private enum Counter: Int, CaseIterable {
    case slotsWritten, slotsRead, samplesRead, dropped, writing
  }
  private let counters: UnsafeMutablePointer<UInt64>
  // Touched only by whoever holds `writing`.
  private var samplesWritten: UInt64 = 0

  // By default room for ten seconds of 48 kHz stereo, in up to 1024 buffers.
  public init(sampleCapacity: Int = 1 << 20, bufferCapacity: Int = 1 << 10) {
    samples = .allocate(capacity: sampleCapacity)
    samples.initialize(repeating: 0)
    slots = .allocate(capacity: bufferCapacity)
    slots.initialize(repeating: Slot())
    counters = .allocate(capacity: Counter.allCases.count)
    counters.initialize(repeating: 0, count: Counter.allCases.count)
  }

  deinit {
    samples.deallocate()
    slots.deallocate()
    counters.deallocate()
  }

  private func counter(_ counter: Counter) -> UnsafeMutablePointer<UInt64> {
    counters + counter.rawValue
  }

  // Takes float32 audio, whether channels share a buffer (interleaved) or each have their
  // own. `hostTime` is when it was captured, or nil when that isn't known.
  public func write(
    _ list: UnsafePointer<AudioBufferList>, sampleRate: Double, hostTime: UInt64?
  ) {
    let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: list))
    var frames = 0
    var channels = 0
    for index in 0..<buffers.count {
      let available = Self.frames(in: buffers[index])
      guard available > 0 else { continue }
      if frames == 0 { frames = available }
      channels += Int(buffers[index].mNumberChannels)
    }
    guard frames > 0 else { return }
    guard cal_exchange(counter(.writing), 1) == 0 else {
      cal_add(counter(.dropped), UInt64(frames))
      return
    }
    defer { cal_store_release(counter(.writing), 0) }

    let slot = counter(.slotsWritten).pointee
    let used = samplesWritten - cal_load_acquire(counter(.samplesRead))
    guard slot - cal_load_acquire(counter(.slotsRead)) < UInt64(slots.count),
      frames * channels <= samples.count - Int(used)
    else {
      cal_add(counter(.dropped), UInt64(frames))
      return
    }
    var channel = 0
    for index in 0..<buffers.count {
      let count = Int(buffers[index].mNumberChannels)
      let available = Self.frames(in: buffers[index])
      guard available > 0, let data = buffers[index].mData else { continue }
      let source = data.assumingMemoryBound(to: Float.self)
      for frame in 0..<frames {
        for offset in 0..<count {
          let place = samplesWritten + UInt64(frame * channels + channel + offset)
          samples[Int(place % UInt64(samples.count))] =
            frame < available ? source[frame * count + offset] : 0
        }
      }
      channel += count
    }
    slots[Int(slot % UInt64(slots.count))] = Slot(
      start: samplesWritten, frames: frames, channels: channels, sampleRate: sampleRate,
      hostTime: hostTime ?? mach_absolute_time(), timedAtEnd: hostTime == nil)
    samplesWritten += UInt64(frames * channels)
    cal_store_release(counter(.slotsWritten), slot + 1)
  }

  // The oldest buffer not read yet.
  public func read() -> Packet? {
    let index = counter(.slotsRead).pointee
    guard index < cal_load_acquire(counter(.slotsWritten)) else { return nil }
    let slot = slots[Int(index % UInt64(slots.count))]
    let scale = 1 / Float(slot.channels)
    let mono = (0..<slot.frames).map { frame in
      var sum: Float = 0
      for channel in 0..<slot.channels {
        let place = slot.start + UInt64(frame * slot.channels + channel)
        sum += samples[Int(place % UInt64(samples.count))]
      }
      return sum * scale
    }
    cal_store_release(counter(.samplesRead), slot.start + UInt64(slot.frames * slot.channels))
    cal_store_release(counter(.slotsRead), index + 1)
    let time = AVAudioTime.seconds(forHostTime: slot.hostTime)
    return Packet(
      samples: mono, sampleRate: slot.sampleRate,
      time: slot.timedAtEnd ? time - Double(slot.frames) / slot.sampleRate : time)
  }

  // Frames there was no room for since this was last asked.
  public func takeDropped() -> Int { Int(cal_exchange(counter(.dropped), 0)) }

  private static func frames(in buffer: AudioBuffer) -> Int {
    guard buffer.mNumberChannels > 0, buffer.mData != nil else { return 0 }
    return Int(buffer.mDataByteSize) / (MemoryLayout<Float>.size * Int(buffer.mNumberChannels))
  }
}
