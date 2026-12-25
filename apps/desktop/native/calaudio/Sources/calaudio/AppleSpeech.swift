import AVFoundation
import CalAudioCore
import Foundation

#if canImport(Speech)
  import Speech
#endif

/*
 * Transcription by macOS itself (SpeechAnalyzer, macOS 26 and later). It runs on this Mac
 * with language files macOS manages, and works on our own files, so it asks for no
 * permission. Languages that aren't installed are reported, never downloaded from here.
 */
enum AppleSpeech {
  // One transcription at a time: each may have to give up the language of the one before.
  private static let jobs = SerialJobs()

  static var isSupported: Bool {
    #if canImport(Speech) && compiler(>=6.2)
      if #available(macOS 26.0, *) { return true }
    #endif
    return false
  }

  static func status() async -> [String: Any] {
    #if canImport(Speech) && compiler(>=6.2)
      if #available(macOS 26.0, *) {
        let names = { (locales: [Locale]) in locales.map { $0.identifier(.bcp47) }.sorted() }
        return [
          "supported": true,
          "available": SpeechTranscriber.isAvailable,
          "supportedLocales": names(await SpeechTranscriber.supportedLocales),
          "installedLocales": names(await SpeechTranscriber.installedLocales),
        ]
      }
    #endif
    return ["supported": false, "available": false, "supportedLocales": [], "installedLocales": []]
  }

  @MainActor
  static func transcribe(_ params: [String: Any]) async throws -> [String: Any] {
    #if canImport(Speech) && compiler(>=6.2)
      if #available(macOS 26.0, *) {
        guard let path = params["wavPath"] as? String else {
          throw RPCError("invalid_params", "expected a wavPath")
        }
        let rootPath = params["rootDir"] as? String ?? ""
        // Open descriptors inside the serialized job so cancelled waiters never hold FDs open.
        return try await jobs.run {
          try Task.checkCancellation()
          let root = try Directory(root: rootPath)
          var names = try root.names(to: path)
          let name = names.removeLast()
          let file = try WavFile.reader(name, in: root.descend(names))
          return try await analyze(file, params)
        }
      }
    #endif
    throw RPCError("unsupported_os", "Apple transcription needs macOS 26 or later")
  }

  #if canImport(Speech) && compiler(>=6.2)
    @available(macOS 26.0, *)
    private static func analyze(
      _ file: AVAudioFile, _ params: [String: Any]
    ) async throws -> [String: Any] {
      let offset = (params["startOffsetMs"] as? NSNumber)?.intValue ?? 0
      let wanted = (params["locale"] as? String).map(Locale.init(identifier:)) ?? .current
      guard SpeechTranscriber.isAvailable else {
        throw RPCError("asset_unavailable", "Apple transcription isn't available on this Mac")
      }
      guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: wanted) else {
        throw RPCError(
          "asset_unavailable", "Apple transcription doesn't support \(wanted.identifier(.bcp47))")
      }
      // Files another app installed count too, but have to be reserved before use.
      let name = locale.identifier(.bcp47)
      let installed = await SpeechTranscriber.installedLocales
      guard installed.contains(where: { $0.identifier(.bcp47) == name }) else {
        throw RPCError("asset_unavailable", "the \(name) speech files aren't installed")
      }
      let reserved = await AssetInventory.reservedLocales
      try await SpeechReservation.hold(
        name, reserved: reserved.map { $0.identifier(.bcp47) },
        maximum: AssetInventory.maximumReservedLocales
      ) { oldest in
        for locale in reserved where locale.identifier(.bcp47) == oldest {
          await AssetInventory.release(reservedLocale: locale)
        }
      } reserve: {
        try await AssetInventory.reserve(locale: locale)
      }
      let transcriber = SpeechTranscriber(
        locale: locale, transcriptionOptions: [], reportingOptions: [],
        attributeOptions: [.audioTimeRange, .transcriptionConfidence])
      guard await AssetInventory.status(forModules: [transcriber]) == .installed else {
        throw RPCError("asset_unavailable", "the \(name) speech files aren't ready")
      }
      // Its results stream ends once the whole file has been heard.
      let analyzer = try await SpeechAnalyzer(
        inputAudioFile: file, modules: [transcriber], finishAfterFile: true)
      var segments: [[String: Any]] = []
      var heard = 0
      for try await result in transcriber.results {
        let text = String(result.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { continue }
        let range = SpeechValues.milliseconds(
          from: result.range.start.seconds, to: result.range.end.seconds, after: heard)
        heard = range.upperBound
        var segment: [String: Any] = [
          "text": text,
          "startMs": offset + range.lowerBound,
          "endMs": offset + range.upperBound,
        ]
        let confidences = result.text.runs.compactMap(\.transcriptionConfidence)
        if let confidence = SpeechValues.confidence(confidences) {
          segment["confidence"] = confidence
        }
        segments.append(segment)
      }
      // The results also end early when the request is cancelled. Waiting for the analyzer
      // keeps it, and so the language, in use until the next job may start.
      if Task.isCancelled {
        await analyzer.cancelAndFinishNow()
        throw CancellationError()
      }
      withExtendedLifetime(analyzer) {}
      return ["locale": name, "segments": segments]
    }
  #endif
}
