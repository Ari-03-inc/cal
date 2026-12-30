/*
 * Builds transcribe-cli, the program that runs Cal's local transcription models, from a pinned
 * release of transcribe.cpp (github.com/handy-computer/transcribe.cpp, MIT) into
 * native/transcribe-cpp/.build. One static arm64 binary with its Metal code inside, which needs
 * nothing but macOS. Needs CMake. Does nothing when it is already built from these sources.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";

// v0.6.0
const COMMIT = "fcdf11ce393741db1bf7a84c9d3b6d74c6684866";
const SHA256 = "2549f11a50447b95db742844b0c1f7c9eb4a9fa9408aa23ff800e34aa7a1a8a2";

const root = join(import.meta.dir, "../native/transcribe-cpp");
const out = join(root, ".build");
const source = join(out, "source");
const build = join(out, "cmake");
const program = join(out, "transcribe-cli");
const licenses = join(out, "transcribe-cpp-licenses.md");
const stamp = join(out, "stamp");
// Adds the times of words, which the library knows, to the JSON the program prints.
const patch = join(root, "words.patch");

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const run = (...command: string[]) => {
  const { exitCode } = Bun.spawnSync(command, { stdout: "inherit", stderr: "inherit" });
  if (exitCode !== 0) throw new Error(`${command[0]} failed`);
};

const wanted = sha256(Buffer.concat([readFileSync(import.meta.path), readFileSync(patch)]));
const built = [program, licenses, stamp].every((path) => existsSync(path));
if (built && readFileSync(stamp, "utf8") === wanted) process.exit(0);
if (!Bun.which("cmake")) throw new Error("Install CMake first: brew install cmake");

rmSync(out, { recursive: true, force: true });
mkdirSync(source, { recursive: true });
const response = await fetch(
  `https://github.com/handy-computer/transcribe.cpp/archive/${COMMIT}.tar.gz`,
);
if (!response.ok) throw new Error(`transcribe.cpp: ${response.status}`);
const archive = new Uint8Array(await response.arrayBuffer());
if (sha256(archive) !== SHA256) throw new Error("transcribe.cpp isn't the release Cal expects.");
const file = join(out, "source.tar.gz");
writeFileSync(file, archive);
run("tar", "-xzf", file, "-C", source, "--strip-components", "1");
run("patch", "-p1", "-d", source, "-i", patch);

run(
  ...["cmake", "-S", source, "-B", build],
  "-DCMAKE_BUILD_TYPE=Release",
  "-DCMAKE_OSX_ARCHITECTURES=arm64",
  "-DCMAKE_OSX_DEPLOYMENT_TARGET=14.0",
  // For any Apple silicon, not just the Mac that builds it.
  "-DGGML_NATIVE=OFF",
  "-DTRANSCRIBE_METAL=ON",
  "-DGGML_METAL_EMBED_LIBRARY=ON",
  "-DTRANSCRIBE_BUILD_TESTS=OFF",
  "-DTRANSCRIBE_BUILD_TOOLS=OFF",
  "-DTRANSCRIBE_BUILD_EXAMPLES=ON",
);
run(
  ...["cmake", "--build", build, "--target", "transcribe-cli"],
  ...["--parallel", String(availableParallelism())],
);
renameSync(join(build, "bin/transcribe-cli"), program);
run("strip", program);
// strip takes away the signature every arm64 program needs to run.
run("codesign", "--force", "--sign", "-", program);
writeFileSync(
  licenses,
  `# transcribe.cpp\n\n${["LICENSE", "THIRD-PARTY-LICENSES.md"]
    .map((name) => readFileSync(join(source, name), "utf8"))
    .join("\n")}`,
);
for (const path of [file, source, build]) rmSync(path, { recursive: true, force: true });
writeFileSync(stamp, wanted);
