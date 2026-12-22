// Makes what the speech framework reports safe to send: times can be invalid or endless,
// and JSON has no way to write a number that isn't finite.
public enum SpeechValues {
  // A result's range. A time that isn't usable falls back to `previous`, where the result
  // before it ended, or to the range's own start.
  public static func milliseconds(
    from start: Double, to end: Double, after previous: Int
  ) -> Range<Int> {
    let lower = whole(start) ?? previous
    return lower..<max(lower, whole(end) ?? lower)
  }

  // The average, or nil when there's nothing to average.
  public static func confidence(_ values: [Double]) -> Double? {
    let finite = values.filter(\.isFinite)
    return finite.isEmpty ? nil : finite.reduce(0, +) / Double(finite.count)
  }

  private static func whole(_ seconds: Double) -> Int? {
    // Int32 milliseconds is over three weeks, and far from overflowing once offset.
    guard seconds.isFinite, abs(seconds) < Double(Int32.max) / 1000 else { return nil }
    return CalAudioCore.milliseconds(seconds)
  }
}
