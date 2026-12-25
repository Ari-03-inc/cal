import Foundation

// Paths taken from requests: absolute, and spelled without "." or "..".
// Splits on UTF-8 slash bytes (0x2F) rather than Swift Characters so a combining mark
// after "/" can never hide a slash inside a component.
enum PlainPath {
  static func components(_ path: String) throws -> [String] {
    let bytes = path.utf8
    guard bytes.first == 0x2F, !bytes.contains(0) else {
      throw RPCError("invalid_path", "expected an absolute path without .., got \(path)")
    }
    let slices = bytes.split(separator: 0x2F, omittingEmptySubsequences: true)
    guard !slices.isEmpty else {
      throw RPCError("invalid_path", "expected an absolute path without .., got \(path)")
    }
    var parts: [String] = []
    parts.reserveCapacity(slices.count)
    for slice in slices {
      guard let part = String(bytes: slice, encoding: .utf8),
        !part.isEmpty, !part.utf8.contains(0x2F), part != ".", part != ".."
      else {
        throw RPCError("invalid_path", "expected an absolute path without .., got \(path)")
      }
      parts.append(part)
    }
    return parts
  }

  // `path` without repeated or trailing slashes; a trailing one would follow a link.
  static func validate(_ path: String) throws -> String {
    "/" + (try components(path)).joined(separator: "/")
  }
}

/*
 * A directory held open. Everything calaudio reads or writes is reached from the trusted
 * recordings root one name at a time, never through a symbolic link, so nothing planted or
 * swapped inside the root can lead out of it.
 */
public final class Directory: @unchecked Sendable {
  // For messages and events only; files are always opened through `descriptor`.
  public let path: String
  let descriptor: Int32

  private init(path: String, descriptor: Int32) {
    self.path = path
    self.descriptor = descriptor
  }

  deinit { Darwin.close(descriptor) }

  // The recordings root. The caller vouches for where it is, but it can't itself be a link.
  public convenience init(root path: String) throws {
    let plain = try PlainPath.validate(path)
    let descriptor = Darwin.open(plain, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard descriptor >= 0 else { throw Self.refusal(plain, errno) }
    self.init(path: plain, descriptor: descriptor)
  }

  // The names leading from here to `path`, which must lie inside.
  public func names(to path: String) throws -> [String] {
    let rootParts = try PlainPath.components(self.path)
    let targetParts = try PlainPath.components(path)
    guard targetParts.count > rootParts.count,
      Array(targetParts.prefix(rootParts.count)) == rootParts
    else {
      throw RPCError("invalid_path", "\(path) is not in \(self.path)")
    }
    return Array(targetParts.dropFirst(rootParts.count))
  }

  // The directory `names` lead to, with any missing ones made when `creating`.
  public func descend(_ names: some Sequence<String>, creating: Bool = false) throws -> Directory {
    try names.reduce(self) { try $0.child($1, creating: creating) }
  }

  // Refuses `names` if a link or a file is in the way of what already exists.
  public func check(_ names: some Sequence<String>) throws {
    var directory = self
    for name in names {
      guard directory.type(of: name) != nil else { return }
      directory = try directory.child(name, creating: false)
    }
  }

  // What `name` itself is (S_IFREG, S_IFDIR, S_IFLNK...), or nil when it doesn't exist.
  func type(of name: String) -> mode_t? {
    var info = stat()
    return fstatat(descriptor, name, &info, AT_SYMLINK_NOFOLLOW) == 0
      ? info.st_mode & S_IFMT : nil
  }

  // Opens an existing regular file.
  func open(_ name: String, _ access: Int32 = O_RDONLY) throws -> Int32 {
    // Without O_NONBLOCK, opening a named pipe would wait for its other end.
    let file = openat(descriptor, name, access | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard file >= 0 else { throw Self.refusal(path(of: name), errno) }
    var info = stat()
    guard fstat(file, &info) == 0, info.st_mode & S_IFMT == S_IFREG else {
      Darwin.close(file)
      throw RPCError("invalid_path", "\(path(of: name)) is not a file")
    }
    return file
  }

  // Creates a file only this user can read, refusing to replace anything.
  func create(_ name: String) throws -> Int32 {
    let file = openat(
      descriptor, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard file >= 0 else {
      let failure = FileFailure.posix("create", name)
      if type(of: name) == S_IFLNK {
        throw RPCError("invalid_path", "\(path(of: name)) is a link")
      }
      throw failure
    }
    return file
  }

  public func isSame(as other: Directory) -> Bool {
    var mine = stat()
    var theirs = stat()
    return fstat(descriptor, &mine) == 0 && fstat(other.descriptor, &theirs) == 0
      && mine.st_dev == theirs.st_dev && mine.st_ino == theirs.st_ino
  }

  func path(of name: String) -> String { "\(path)/\(name)" }

  private func child(_ name: String, creating: Bool) throws -> Directory {
    if creating, mkdirat(descriptor, name, 0o700) != 0, errno != EEXIST {
      throw FileFailure.posix("create", name)
    }
    let child = openat(descriptor, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard child >= 0 else { throw Self.refusal(path(of: name), errno) }
    return Directory(path: path(of: name), descriptor: child)
  }

  private static func refusal(_ path: String, _ code: Int32) -> Error {
    switch code {
    case ELOOP, ENOTDIR: return RPCError("invalid_path", "\(path) is a link or not a directory")
    case ENOENT: return RPCError("invalid_path", "\(path) doesn't exist")
    default: return FileFailure("open \(path): \(String(cString: strerror(code)))")
    }
  }
}
