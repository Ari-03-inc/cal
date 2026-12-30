import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import type {
  EngineAvailability,
  TranscriptChunk,
  TranscriptionCall,
  TranscriptionEngine,
  TranscriptionModelDescriptor,
} from "@cal/ai";
import { isObject } from "../../ai/input";
import { type CalAudio, CalAudioError } from "../../calaudio";
import { TranscriptionError } from "../errors";
import { cancelled, chunk, languageOf, list, parseJson, unreadable } from "./chunks";
import { type CloudOptions, createCloudEngines } from "./cloud";
import type { ModelManager } from "./models";
import { isProgram, programEnv } from "./programs";
import { createTranscribeCpp, type RunLines } from "./transcribeCpp";

/*
 * What runs a model on one WAV file: Apple's recognizer through calaudio, the engine that
 * comes with Cal (./transcribeCpp), programs on this Mac, and the services audio is uploaded
 * to (./cloud). Programs are always run directly with a list of arguments, never through a
 * shell.
 */

// Runs a program for what it prints; rejects if it fails.
export type RunFile = (
  file: string,
  args: readonly string[],
  options: { cwd: string; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

// Far longer than 30 seconds of audio takes on any Mac.
const RUN_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT = 32_000_000;

const runFile: RunFile = (file, args, { cwd, signal }) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        shell: false,
        cwd,
        signal,
        encoding: "utf8",
        timeout: RUN_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: MAX_OUTPUT,
        env: programEnv(cwd),
      },
      (error, stdout, stderr) => (error ? reject(error) : resolve({ stdout, stderr })),
    );
  });

const HOMEBREW = ["/opt/homebrew/bin", "/usr/local/bin"];

export interface EngineOptions extends CloudOptions {
  audio: Pick<CalAudio, "appleSpeechStatus" | "transcribeApple">;
  models: Pick<ModelManager, "files">;
  // The engine that comes with Cal.
  transcribeCpp: string;
  run?: RunFile;
  runLines?: RunLines;
  // Where to look for each engine's program before the usual places.
  runners?: { whisper?: string; parakeet?: string };
  // The usual places; tests use their own.
  searchDirs?: readonly string[];
}

// The one language a model knows, if it is only one.
const onlyLanguage = ({ languages }: TranscriptionModelDescriptor) =>
  languages.length === 1 && languages[0] !== "multilingual" ? languages[0] : undefined;

// "00:01:02.500", as whisper.cpp writes a time.
const STAMP = String.raw`(\d+):(\d{2}):(\d{2})[.,](\d{3})`;
const STAMPED_LINE = new RegExp(String.raw`^\[${STAMP} --> ${STAMP}\][ \t]*(.*)$`, "gm");
const stampMs = (parts: readonly (string | undefined)[]) => {
  const [hours = 0, minutes = 0, seconds = 0, ms = 0] = parts.map(Number);
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + ms;
};

/**
 * What whisper.cpp's parakeet-cli heard. It prints the text on stdout and, for
 * --print-segments, each segment on stderr among its logs, with times in hundredths of a
 * second (examples/parakeet-cli/parakeet-cli.cpp):
 *
 *   Segments (1):
 *   Segment 0: [0 -> 1101] "And so, my fellow Americans"
 *
 * Lines stamped as whisper-cli stamps them are read too. Text without any times spans the file.
 */
function parakeetChunks(
  call: TranscriptionCall,
  { stdout, stderr }: { stdout: string; stderr: string },
): TranscriptChunk[] {
  const announced = /^Segments \((\d+)\):\r?$/m.exec(stderr)?.[1];
  // It says it is done even when it couldn't read the file, but then prints no text at all:
  // not even the line break that ends the text of a silent one.
  if (stdout === "" && announced === undefined)
    throw new TranscriptionError(
      "engine_failed",
      "The Parakeet program couldn't transcribe this recording.",
      true,
    );
  const segments = [...stderr.matchAll(/^Segment \d+: \[(\d+) -> (\d+)\] "(.*)"\r?$/gm)];
  // Fewer than announced means one wasn't understood, and the text has them all.
  if (segments.length > 0 && segments.length === Number(announced))
    return segments.map(([, start, end, text]) =>
      chunk(call, { start: Number(start), end: Number(end), text }, 10),
    );
  const stamped = [...stdout.matchAll(STAMPED_LINE)];
  if (stamped.length > 0)
    return stamped.map((line) =>
      chunk(call, {
        start: stampMs(line.slice(1, 5)),
        end: stampMs(line.slice(5, 9)),
        text: line[9],
      }),
    );
  const text = stdout.trim();
  return text === "" ? [] : [chunk(call, { start: 0, end: call.durationMs, text })];
}

const ready: EngineAvailability = { available: true };
const missing = (reason: string): EngineAvailability => ({ available: false, reason });

export function createTranscriptionEngines(
  options: EngineOptions,
  // The language set in Settings, which decides what Apple's recognizer needs installed.
  locale: () => string | null,
): TranscriptionEngine[] {
  const { audio, models, runners = {}, run = runFile } = options;

  const find = (configured: string | undefined, ...names: string[]) => {
    const dirs = options.searchDirs ?? [
      ...HOMEBREW,
      ...(process.env.PATH ?? "").split(":").filter(isAbsolute),
    ];
    const places = names.flatMap((name) => dirs.map((dir) => join(dir, name)));
    return [...(configured && isAbsolute(configured) ? [configured] : []), ...places].find(
      isProgram,
    );
  };

  // The program and weights for `model`. A custom model's own program comes before any other.
  const partsFor = (model: TranscriptionModelDescriptor, program: () => string | undefined) => {
    const files = models.files(model);
    if (!files)
      throw new TranscriptionError(
        "model_missing",
        `${model.displayName}'s files aren't on this Mac.`,
      );
    const { weightsPath } = files;
    if (!weightsPath)
      throw new TranscriptionError("model_missing", `${model.displayName} has no weights.`);
    const runner = files.runnerPath ?? program();
    if (!runner)
      throw new TranscriptionError(
        "engine_missing",
        `The program that runs ${model.displayName} isn't on this Mac.`,
      );
    return { runner, weightsPath };
  };

  const programAvailability =
    (program: () => string | undefined, hint: string) =>
    async (model?: TranscriptionModelDescriptor): Promise<EngineAvailability> => {
      if (!model?.custom) return program() ? ready : missing(hint);
      const files = models.files(model);
      if (!files) return missing("Its files aren't where they were.");
      return files.runnerPath || program() ? ready : missing(hint);
    };

  // Runs a program in a directory made for it, which goes with everything in it.
  async function inOwnDir<T>(
    { signal }: TranscriptionCall,
    work: (
      dir: string,
      start: (file: string, args: readonly string[]) => ReturnType<RunFile>,
    ) => Promise<T>,
  ) {
    if (signal?.aborted) throw cancelled();
    const dir = await mkdtemp(join(tmpdir(), "cal-stt-"));
    try {
      return await work(dir, (file, args) =>
        run(file, args, { cwd: dir, signal }).catch((error: unknown) => {
          if (signal?.aborted) throw cancelled();
          const code = isObject(error) ? error.code : undefined;
          if (code === "ENOENT" || code === "EACCES")
            throw new TranscriptionError(
              "engine_missing",
              `Cal couldn't run ${basename(file)}. Check that it is still installed.`,
            );
          // Its own words could quote paths, or what was said.
          throw new TranscriptionError(
            "engine_failed",
            `${basename(file)} stopped with an error.`,
            true,
          );
        }),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  const apple: TranscriptionEngine = {
    id: "apple_speech",
    displayName: "Apple Speech",
    local: true,
    async availability() {
      const status = await audio.appleSpeechStatus();
      if (!status.supported) return missing("Needs macOS 26 or later.");
      if (!status.available) return missing("Apple's transcription isn't available on this Mac.");
      const wanted = locale();
      const installed = wanted
        ? status.installedLocales.some((each) => languageOf(each) === languageOf(wanted))
        : status.installedLocales.length > 0;
      return installed
        ? ready
        : missing(
            "The speech files for this language aren't on this Mac. Turn on Dictation for it in System Settings > Keyboard.",
          );
    },
    async transcribe(call) {
      const { wavPath, startOffsetMs, speaker, signal } = call;
      try {
        // calaudio adds the offset itself.
        const { segments } = await audio.transcribeApple(
          { wavPath, startOffsetMs, ...(call.locale && { locale: call.locale }) },
          { signal },
        );
        return list(segments).map(({ startMs, endMs, text, confidence }) =>
          chunk(
            { ...call, speaker, startOffsetMs: 0 },
            {
              start: startMs,
              end: endMs,
              text,
              confidence,
            },
          ),
        );
      } catch (error) {
        if (signal?.aborted) throw cancelled();
        if (!(error instanceof CalAudioError)) throw error;
        switch (error.code) {
          case "asset_unavailable":
            throw new TranscriptionError(
              error.code,
              "Apple's speech files for this language aren't on this Mac.",
            );
          case "unsupported_os":
            throw new TranscriptionError(error.code, "Apple Speech needs macOS 26 or later.");
          case "invalid_path":
            throw new TranscriptionError(error.code, "This recording's audio can't be read.");
          default:
            throw new TranscriptionError(
              error.code,
              "Apple Speech stopped before it was done.",
              true,
            );
        }
      }
    },
  };

  const whisperProgram = () => find(runners.whisper, "whisper-cli");
  const whisper: TranscriptionEngine = {
    id: "whisper_cpp",
    displayName: "Whisper (whisper.cpp)",
    local: true,
    customSpec: {
      weightsRequired: true,
      runnerRequired: false,
      hint: "For weights in whisper.cpp's format. Cal runs them with whisper-cli.",
    },
    availability: programAvailability(
      whisperProgram,
      "Needs whisper-cli. Install it with Homebrew: brew install whisper-cpp",
    ),
    transcribe: (call) =>
      inOwnDir(call, async (dir, start) => {
        const { runner, weightsPath } = partsFor(call.model, whisperProgram);
        const prefix = join(dir, "transcript");
        const language = onlyLanguage(call.model) ?? call.locale;
        await start(runner, [
          "-m",
          weightsPath,
          "-f",
          call.wavPath,
          "-oj",
          "-of",
          prefix,
          "-l",
          language ? languageOf(language) : "auto",
        ]);
        const output = parseJson(
          await readFile(`${prefix}.json`, "utf8").catch(() => {
            throw unreadable();
          }),
        );
        if (!isObject(output)) throw unreadable();
        return (
          list(output.transcription)
            .map(({ offsets, text }) => {
              if (!isObject(offsets)) throw unreadable();
              return chunk(call, { start: offsets.from, end: offsets.to, text });
            })
            // What Whisper writes for silence.
            .filter(({ text }) => text.trim() !== "[BLANK_AUDIO]")
        );
      }),
  };

  // whisper.cpp's own. FluidAudio's program takes other weights and other options.
  const parakeetProgram = () => find(runners.parakeet, "parakeet-cli");
  const parakeet: TranscriptionEngine = {
    id: "parakeet",
    displayName: "NVIDIA Parakeet",
    local: true,
    customSpec: {
      weightsRequired: true,
      runnerRequired: false,
      hint: "For Parakeet weights in whisper.cpp's format. Cal runs them with parakeet-cli.",
    },
    availability: programAvailability(
      parakeetProgram,
      "Needs parakeet-cli, which is part of whisper.cpp.",
    ),
    transcribe: (call) =>
      inOwnDir(call, async (_dir, start) => {
        const { runner, weightsPath } = partsFor(call.model, parakeetProgram);
        return parakeetChunks(
          call,
          await start(runner, ["-m", weightsPath, "-f", call.wavPath, "--print-segments"]),
        );
      }),
  };

  const none = () => undefined;
  // Runs a program that prints [{ startMs, endMs, text, confidence? }].
  const custom: TranscriptionEngine = {
    id: "custom_local",
    displayName: "Your own program",
    local: true,
    customSpec: {
      weightsRequired: true,
      runnerRequired: true,
      hint: "Cal runs the program with --model, --audio and --json. It must print a list of { startMs, endMs, text }.",
    },
    availability: async (model) =>
      model ? programAvailability(none, "It has no program to run it.")(model) : ready,
    transcribe: (call) =>
      inOwnDir(call, async (_dir, start) => {
        const { runner, weightsPath } = partsFor(call.model, none);
        const args = ["--model", weightsPath, "--audio", call.wavPath, "--json"];
        const { stdout } = await start(runner, args);
        return list(parseJson(stdout)).map(({ startMs, endMs, text, confidence }) =>
          chunk(call, { start: startMs, end: endMs, text, confidence }),
        );
      }),
  };

  // The order Settings offers them in.
  return [
    apple,
    createTranscribeCpp({
      program: options.transcribeCpp,
      models,
      locale,
      runLines: options.runLines,
    }),
    custom,
    whisper,
    parakeet,
    ...createCloudEngines(options),
  ];
}
