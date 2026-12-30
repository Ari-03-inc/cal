import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type {
  EngineAvailability,
  TranscriptChunk,
  TranscriptionCall,
  TranscriptionEngine,
  TranscriptionModelDescriptor,
} from "@cal/ai";
import { isObject } from "../../ai/input";
import { mayHaveSpeech } from "../audio";
import { TranscriptionError } from "../errors";
import {
  cancelled,
  chunk,
  languageOf,
  linesOf,
  linesOrWhole,
  list,
  parseJson,
  unreadable,
} from "./chunks";
import type { ModelManager } from "./models";
import { isProgram, programEnv } from "./programs";

/*
 * The engine that comes with Cal: transcribe.cpp's own command line program, which runs every
 * family of models in Settings but Apple's (scripts/build-transcribe-cpp.ts builds it). It is
 * started once for a whole recording, since loading a large model takes seconds, and answers
 * with a line of JSON for each file.
 */

// Runs a program for the lines it prints, as it prints them. Throws if it fails or stops
// saying anything. Leaving the loop early stops the program.
export type RunLines = (
  file: string,
  args: readonly string[],
  options: { cwd: string; signal?: AbortSignal },
) => AsyncIterable<string>;

// Far longer than any Mac takes to load the largest model, or to transcribe 30 seconds with it.
const SILENT_MS = 5 * 60_000;
// Between asking the program to stop and making it.
const STOP_MS = 2_000;

const runLines: RunLines = async function* (file, args, { cwd, signal }) {
  const child = spawn(file, [...args], {
    cwd,
    env: programEnv(cwd),
    stdio: ["ignore", "pipe", "ignore"],
  });
  const closed = once(child, "close");
  // Awaited below.
  closed.catch(() => undefined);
  let killer: NodeJS.Timeout | undefined;
  const stop = () => {
    child.kill();
    killer ??= setTimeout(() => child.kill("SIGKILL"), STOP_MS);
  };
  const timer = setTimeout(stop, SILENT_MS);
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      timer.refresh();
      yield line;
    }
    const [code] = await closed;
    if (code !== 0) throw new Error(`It ended with ${code}.`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    if (child.exitCode === null && child.signalCode === null) stop();
    // Gone before the caller goes on to delete its files, start another or quit.
    await closed.catch(() => undefined);
    clearTimeout(killer);
  }
};

// The model's own tag for a language, or undefined when it doesn't know it.
function languageFor({ languages }: TranscriptionModelDescriptor, locale: string) {
  const wanted = languageOf(locale);
  if (languages.includes("multilingual")) return wanted;
  return (
    languages.find((each) => each.toLowerCase() === locale.toLowerCase()) ??
    languages.find((each) => languageOf(each) === wanted)
  );
}

// What it says of a file whose text it cut short. Anything else it calls an error left the file
// without any.
const CUT_SHORT = /^output (truncated|repetition)\b/;

// What it heard in one file, from the line it printed about it.
function heardIn(call: TranscriptionCall, answer: unknown): TranscriptChunk[] {
  if (!isObject(answer) || answer.file !== call.wavPath || typeof answer.text !== "string")
    throw unreadable();
  const { text, error, segments, words } = answer;
  // Models that time each word give one segment for the whole file, and Whisper the reverse.
  const said =
    segments === undefined || words !== undefined
      ? linesOf(call, { text, words }, 1)
      : linesOrWhole(
          call,
          list(segments).map(({ t0_ms, t1_ms, text }) =>
            chunk(call, { start: t0_ms, end: t1_ms, text }),
          ),
          text,
        );
  // Some write a note or a row of dots for a noise.
  const lines = said.filter(({ text }) => /[\p{L}\p{N}]/u.test(text));
  if (error === undefined) return lines;
  const last = lines.at(-1);
  if (!last || typeof error !== "string" || !CUT_SHORT.test(error))
    throw new TranscriptionError(
      "engine_failed",
      `${call.model.displayName} couldn't transcribe part of this recording.`,
      true,
    );
  // So the reader can tell there was more.
  last.text = `${last.text.trimEnd()} […]`;
  return lines;
}

export function createTranscribeCpp({
  program,
  models,
  locale,
  runLines: run = runLines,
}: {
  program: string;
  models: Pick<ModelManager, "files">;
  // The language set in Settings, which not every model knows.
  locale(): string | null;
  runLines?: RunLines;
}): TranscriptionEngine {
  async function* transcribeAll(calls: readonly TranscriptionCall[]) {
    const [first] = calls;
    if (!first) return;
    const { model, signal } = first;
    if (signal?.aborted) throw cancelled();
    const weightsPath = models.files(model)?.weightsPath;
    if (!weightsPath)
      throw new TranscriptionError(
        "model_missing",
        `${model.displayName}'s files aren't on this Mac.`,
      );
    const spoken = new Set<TranscriptionCall>();
    for (const call of calls) {
      if (signal?.aborted) throw cancelled();
      if (await mayHaveSpeech(call.wavPath)) spoken.add(call);
    }

    const language = first.locale && languageFor(model, first.locale);
    const dir = await mkdtemp(join(tmpdir(), "cal-stt-"));
    let answers: AsyncIterator<string> | undefined;
    try {
      const files = join(dir, "files.txt");
      await writeFile(files, [...spoken].map(({ wavPath }) => `${wavPath}\n`).join(""));
      for (const call of calls) {
        if (!spoken.has(call)) {
          yield [];
          continue;
        }
        if (!answers) {
          answers = run(
            program,
            [
              ...["--quiet", "--model", weightsPath, "--batch", files, "--batch-jsonl"],
              ...["--batch-size", "1", ...(language ? ["--language", language] : [])],
            ],
            { cwd: dir, signal },
          )[Symbol.asyncIterator]();
          // About the model.
          await answers.next();
        }
        // A file it has nothing to say about is one it never got to.
        const { done, value } = await answers.next();
        if (done) throw unreadable();
        yield heardIn(call, parseJson(value));
      }
      // Left to end by itself. Every file has its answer, so how it does no longer matters.
      await answers?.next().catch(() => undefined);
    } catch (error) {
      if (signal?.aborted) throw cancelled();
      if (error instanceof TranscriptionError) throw error;
      // Its own words could quote paths.
      throw new TranscriptionError(
        "engine_failed",
        `${model.displayName} stopped before it was done.`,
        true,
      );
    } finally {
      await answers?.return?.();
      await rm(dir, { recursive: true, force: true });
    }
  }

  const missing = (reason: string): EngineAvailability => ({ available: false, reason });
  return {
    id: "transcribe_cpp",
    displayName: "On this Mac",
    local: true,
    async availability(model) {
      if (!isProgram(program)) return missing("Part of Cal is missing. Install Cal again.");
      const chosen = locale();
      if (model?.needsLanguage && chosen === null)
        return missing(
          "Can't tell languages apart. Choose one in Settings > Meetings > Spoken language.",
        );
      if (model && chosen !== null && !languageFor(model, chosen))
        return missing("Doesn't support the language in Settings > Meetings > Spoken language.");
      return { available: true };
    },
    async transcribe(call) {
      const said: TranscriptChunk[] = [];
      for await (const each of transcribeAll([call])) said.push(...each);
      return said;
    },
    transcribeAll,
  };
}
