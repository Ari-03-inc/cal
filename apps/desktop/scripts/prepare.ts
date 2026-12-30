/*
 * Gets the dev Electron app ready to read calendars, and to record and transcribe meetings:
 * builds the `calkit` and `calaudio` helpers and the transcription engine, and sets usage
 * descriptions in node_modules' Electron.app, since macOS asks for access on behalf of the app
 * that starts the helper.
 * Safe to run repeatedly.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const root = join(import.meta.dir, "..");
const run = (command: string[]) => {
  const result = Bun.spawnSync(command, { cwd: root, stdout: "inherit", stderr: "inherit" });
  if (result.exitCode !== 0) throw new Error(`${command.join(" ")} failed`);
};

for (const helper of ["calkit", "calaudio"])
  run(["swift", "build", "-c", "release", "--package-path", `native/${helper}`]);
run(["bun", "scripts/build-transcribe-cpp.ts"]);

const electron = dirname(createRequire(join(root, "package.json")).resolve("electron"));
const plist = join(electron, "dist/Electron.app/Contents/Info.plist");
if (!existsSync(plist)) throw new Error(`No Electron.app at ${plist}`);

const calendars = "Cal shows and edits the events in your calendars.";
const usage = {
  NSCalendarsFullAccessUsageDescription: calendars,
  NSCalendarsUsageDescription: calendars,
  NSMicrophoneUsageDescription:
    "Cal records your voice during meetings when you choose Join & Transcribe or Start Recording.",
  NSAudioCaptureUsageDescription:
    "Cal captures meeting audio from your call app to create local transcripts and notes.",
};
const plistBuddy = "/usr/libexec/PlistBuddy";
for (const [key, text] of Object.entries(usage)) {
  // Electron.app comes with its own text for some of these.
  const current = Bun.spawnSync([plistBuddy, "-c", `Print :${key}`, plist]);
  if (current.exitCode !== 0) run([plistBuddy, "-c", `Add :${key} string ${text}`, plist]);
  else if (current.stdout.toString().trim() !== text)
    run([plistBuddy, "-c", `Set :${key} ${text}`, plist]);
}
