/*
 * Makes a language's installed speech files usable. An app may hold only a few languages at
 * a time, so the oldest makes room. Never call it while a transcription is running, which
 * may be using that one.
 */
public enum SpeechReservation {
  public static func hold(
    _ name: String, reserved: [String], maximum: Int, release: (String) async -> Void,
    reserve: () async throws -> Bool
  ) async throws {
    if reserved.contains(name) { return }
    if reserved.count >= maximum, let oldest = reserved.first { await release(oldest) }
    let held: Bool
    do { held = try await reserve() } catch {
      throw RPCError(
        "asset_unavailable", "couldn't use the \(name) speech files: \(error.localizedDescription)")
    }
    guard held else {
      throw RPCError("asset_unavailable", "macOS wouldn't reserve the \(name) speech files")
    }
  }
}
