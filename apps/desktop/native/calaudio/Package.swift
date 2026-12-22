// swift-tools-version:5.10
import PackageDescription

// calaudio: meeting audio capture over JSON lines on stdio, started by the Electron main
// process. CalAudioCore holds everything that needs no audio hardware, so it can be tested.
let package = Package(
  name: "calaudio",
  platforms: [.macOS(.v14)],
  targets: [
    .target(name: "CalAudioAtomics", path: "Sources/CalAudioAtomics"),
    .target(
      name: "CalAudioCore", dependencies: ["CalAudioAtomics"], path: "Sources/CalAudioCore"),
    .executableTarget(name: "calaudio", dependencies: ["CalAudioCore"], path: "Sources/calaudio"),
    .testTarget(name: "calaudioTests", dependencies: ["CalAudioCore"], path: "Tests/calaudioTests"),
  ]
)
