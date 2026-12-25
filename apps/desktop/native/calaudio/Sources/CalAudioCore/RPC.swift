import Foundation

// A failure the caller can act on by its code, e.g. "microphone_denied".
public struct RPCError: LocalizedError, Equatable {
  public let code: String
  public let message: String
  // What is left on disk of a recording that failed, for `recover`.
  public let manifestPath: String?
  public init(_ code: String, _ message: String, manifestPath: String? = nil) {
    self.code = code
    self.message = message
    self.manifestPath = manifestPath
  }
  public var errorDescription: String? { message }
}

/*
 * calkit's protocol: each request line is `{"id": 1, "method": "status", "params": {...}}`
 * and each reply `{"id": 1, "result": ...}` or `{"id": 1, "error": "...", "code": "..."}`.
 * `{"method": "cancel", "params": {"id": 1}}` gives up on a request and has no reply of its own.
 */
@MainActor
public final class Router {
  public typealias Params = [String: Any]
  private var methods: [String: @MainActor (Params) async throws -> Any] = [:]
  private var running: [String: Task<Void, Never>] = [:]
  private let send: @Sendable ([String: Any]) -> Void

  public nonisolated init(send: @escaping @Sendable ([String: Any]) -> Void) { self.send = send }

  public func on(_ method: String, _ handler: @escaping @MainActor (Params) async throws -> Any) {
    methods[method] = handler
  }

  // Starts on one line of input. Lines that aren't requests are ignored.
  @discardableResult
  public func accept(_ line: String) -> Task<Void, Never>? {
    guard let request = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
      let method = request["method"] as? String
    else { return nil }
    if method == "cancel", let id = (request["params"] as? Params)?["id"] {
      running["\(id)"]?.cancel()
      return nil
    }
    guard let id = request["id"] else { return nil }
    let task = Task {
      await run(id, method, request)
      running["\(id)"] = nil
    }
    running["\(id)"] = task
    return task
  }

  private func run(_ id: Any, _ method: String, _ request: [String: Any]) async {
    do {
      guard let handler = methods[method] else {
        throw RPCError("unknown_method", "unknown method \(method)")
      }
      send(["id": id, "result": try await handler(request["params"] as? Params ?? [:])])
    } catch {
      let known = error as? RPCError
      var reply: [String: Any] = [
        "id": id, "error": error.localizedDescription,
        "code": error is CancellationError ? "cancelled" : known?.code ?? "failed",
      ]
      reply["manifestPath"] = known?.manifestPath
      send(reply)
    }
  }

  // One message as a line of JSON.
  public nonisolated static func frame(_ message: [String: Any]) -> Data? {
    guard JSONSerialization.isValidJSONObject(message),
      var data = try? JSONSerialization.data(withJSONObject: message)
    else { return nil }
    data.append(0x0A)
    return data
  }
}

public enum RecordingTarget: Equatable {
  case app(pid: Int32?, bundleId: String?)
  case allMacAudio

  // Nil when `value` is absent: record the microphone alone.
  public static func parse(_ value: Any?) throws -> RecordingTarget? {
    guard let value, !(value is NSNull) else { return nil }
    let target = value as? [String: Any] ?? [:]
    switch target["kind"] as? String {
    case "all_mac_audio": return .allMacAudio
    case "app":
      let pid = (target["pid"] as? NSNumber)?.int32Value
      let bundleId = target["bundleId"] as? String
      if pid != nil || bundleId != nil { return .app(pid: pid, bundleId: bundleId) }
    default: break
    }
    throw RPCError("invalid_params", "expected a target of kind app (with pid or bundleId) or all_mac_audio")
  }
}
