import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import type {
  EngineAvailability,
  FetchLike,
  TranscriptChunk,
  TranscriptionCall,
  TranscriptionEngine,
  TranscriptionModelDescriptor,
} from "@cal/ai";
import { isObject } from "../../ai/input";
import { type CalAudio, CalAudioError } from "../../calaudio";
import { TranscriptionError } from "../errors";
import type { ModelManager } from "./models";

/*
 * What runs a model on one WAV file: Apple's recognizer through calaudio, programs on this
 * Mac, and two services the audio is uploaded to with the user's own key. Programs are
 * always run directly with a list of arguments, never through a shell.
 */

// Runs a program for what it prints; rejects if it fails.
export type RunFile = (
  file: string,
  args: readonly string[],
  options: { cwd: string; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

// Far longer than 30 seconds of audio takes on any Mac.
const RUN_TIMEOUT_MS = 10 * 60_000;
const UPLOAD_TIMEOUT_MS = 2 * 60_000;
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
        // Only what a program needs to run: Cal's own environment stays Cal's.
        env: {
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin",
          HOME: homedir(),
          TMPDIR: cwd,
          LANG: "en_US.UTF-8",
        },
      },
      (error, stdout, stderr) => (error ? reject(error) : resolve({ stdout, stderr })),
    );
  });

const isProgram = (path: string) => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

const HOMEBREW = ["/opt/homebrew/bin", "/usr/local/bin"];

export interface EngineOptions {
  audio: Pick<CalAudio, "appleSpeechStatus" | "transcribeApple">;
  models: Pick<ModelManager, "files">;
  // Throws when there is none, saying what to do about it. Read for each file, so a key that
  // is removed stops the uploads.
  openAiKey(): string;
  openAiAvailability(): EngineAvailability;
  deepgramKey(): string | undefined;
  fetch?: FetchLike;
  run?: RunFile;
  // Where to look for each engine's program before the usual places.
  runners?: { whisper?: string; parakeet?: string };
  // The usual places; tests use their own.
  searchDirs?: readonly string[];
}

const cancelled = () => new TranscriptionError("cancelled", "The transcription was stopped.");
const unreadable = () =>
  new TranscriptionError("invalid_output", "The transcription engine's answer couldn't be read.");

const time = (value: unknown, scale: number) => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw unreadable();
  return Math.round(value * scale);
};

/**
 * One line of a transcript, moved to its place in the recording. `scale` turns the engine's
 * times into milliseconds. Throws when its times or text aren't what they should be.
 */
function chunk(
  { speaker, startOffsetMs }: TranscriptionCall,
  said: { start: unknown; end: unknown; text: unknown; confidence?: unknown },
  scale = 1,
): TranscriptChunk {
  const { start, end, text, confidence } = said;
  if (typeof text !== "string") throw unreadable();
  return {
    speaker,
    startMs: startOffsetMs + time(start, scale),
    endMs: startOffsetMs + time(end, scale),
    text,
    ...(typeof confidence === "number" && confidence >= 0 && confidence <= 1 && { confidence }),
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw unreadable();
  }
}
const list = (value: unknown): Record<string, unknown>[] => {
  if (!Array.isArray(value) || !value.every(isObject)) throw unreadable();
  return value;
};

// "en" for "en-US".
const languageOf = (tag: string) => tag.split("-")[0]?.toLowerCase() ?? tag;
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
  const {
    audio,
    models,
    runners = {},
    run = runFile,
    fetch = (url, init) => globalThis.fetch(url, init),
  } = options;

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

  // Uploads to a service and returns its JSON. `fetch` never follows a redirect, which could
  // take the key and the audio somewhere else.
  async function upload(
    service: string,
    { signal }: TranscriptionCall,
    url: string,
    init: RequestInit,
  ) {
    const limit = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        ...init,
        method: "POST",
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, limit]) : limit,
      });
      const { status } = response;
      if (!response.ok) {
        await response.body?.cancel();
        if (status === 401 || status === 403)
          throw new TranscriptionError("auth_invalid", `${service} didn't accept your API key.`);
        if (status === 429)
          throw new TranscriptionError(
            "rate_limited",
            `${service} is getting too many requests, or your account is out of credit.`,
            true,
          );
        throw new TranscriptionError(
          "provider_error",
          `${service} couldn't transcribe this recording.`,
          status === 408 || status >= 500,
        );
      }
      return parseJson(await response.text());
    } catch (error) {
      if (signal?.aborted) throw cancelled();
      if (error instanceof TranscriptionError) throw error;
      throw new TranscriptionError("network", `Cal couldn't reach ${service}.`, true);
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

  const openAi: TranscriptionEngine = {
    id: "openai_audio",
    displayName: "OpenAI",
    local: false,
    availability: async () => options.openAiAvailability(),
    async transcribe(call) {
      const { model, wavPath, durationMs, signal } = call;
      if (signal?.aborted) throw cancelled();
      const name = model.id.slice(model.id.indexOf(":") + 1);
      // Only whisper-1 gives times; the API refuses to for the GPT models.
      const timed = name === "whisper-1";
      const body = new FormData();
      body.append("file", new Blob([await readFile(wavPath)], { type: "audio/wav" }), "audio.wav");
      body.append("model", name);
      body.append("response_format", timed ? "verbose_json" : "json");
      if (timed) body.append("timestamp_granularities[]", "segment");
      // gpt-transcribe takes a list of languages, and refuses the field the others take.
      if (call.locale)
        body.append(
          name === "gpt-transcribe" ? "languages[]" : "language",
          languageOf(call.locale),
        );
      const answer = await upload(
        "OpenAI",
        call,
        "https://api.openai.com/v1/audio/transcriptions",
        {
          headers: { Authorization: `Bearer ${options.openAiKey()}` },
          body,
        },
      );
      if (!isObject(answer)) throw unreadable();
      if (!timed) return [chunk(call, { start: 0, end: durationMs, text: answer.text })];
      return list(answer.segments).map(({ start, end, text }) =>
        chunk(call, { start, end, text }, 1000),
      );
    },
  };

  const deepgram: TranscriptionEngine = {
    id: "deepgram",
    displayName: "Deepgram",
    local: false,
    availability: async () =>
      options.deepgramKey() ? ready : missing("Needs a Deepgram API key."),
    async transcribe(call) {
      const { model, wavPath, durationMs, signal } = call;
      if (signal?.aborted) throw cancelled();
      const url = new URL("https://api.deepgram.com/v1/listen");
      url.searchParams.set("model", model.id.slice(model.id.indexOf(":") + 1));
      url.searchParams.set("smart_format", "true");
      url.searchParams.set("utterances", "true");
      if (call.locale) url.searchParams.set("language", languageOf(call.locale));
      const audioBytes = await readFile(wavPath);
      const apiKey = options.deepgramKey();
      if (!apiKey)
        throw new TranscriptionError(
          "auth_missing",
          "Add a Deepgram API key in Settings > Meetings.",
        );
      const answer = await upload("Deepgram", call, url.href, {
        headers: { Authorization: `Token ${apiKey}`, "Content-Type": "audio/wav" },
        body: new Uint8Array(audioBytes),
      });
      const results = isObject(answer) ? answer.results : undefined;
      if (!isObject(results)) throw unreadable();
      if (results.utterances !== undefined)
        return list(results.utterances).map(({ start, end, transcript, confidence }) =>
          chunk(call, { start, end, text: transcript, confidence }, 1000),
        );
      // Without utterances there is only each channel's whole text.
      return list(results.channels).flatMap(({ alternatives }) =>
        list(alternatives)
          .slice(0, 1)
          .map(({ transcript, confidence }) =>
            chunk(call, { start: 0, end: durationMs, text: transcript, confidence }),
          ),
      );
    },
  };

  // The order Settings offers them in.
  return [apple, custom, whisper, parakeet, openAi, deepgram];
}
