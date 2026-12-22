import { describe, expect, test } from "bun:test";
import {
  BUILTIN_TRANSCRIPTION_MODELS,
  customModelInputSchema,
  DEFAULT_TRANSCRIPTION_MODEL,
  mergeTranscriptTracks,
  type TranscriptChunk,
  type TranscriptionEngine,
  TranscriptionEngineRegistry,
  type TranscriptionModelDescriptor,
} from "../src";

const engine = (id: string): TranscriptionEngine => ({
  id,
  displayName: id,
  local: true,
  availability: async () => ({ available: true }),
  transcribe: async () => [],
});
const model = (id: string, engineId = "moonshine"): TranscriptionModelDescriptor => ({
  id,
  engineId,
  family: "custom",
  displayName: id,
  languages: ["en"],
  speedTier: "fast",
  supportsStreaming: false,
  local: true,
  custom: true,
});

describe("the registry", () => {
  test("takes engines and models Cal has never heard of, and lists them last", () => {
    const registry = new TranscriptionEngineRegistry();
    registry.registerEngine(engine("moonshine"));
    registry.registerEngine(engine("another"));
    registry.registerModel(model("moonshine:b"));
    registry.registerModel(model("moonshine:a"));
    expect(registry.listEngines().map(({ id }) => id)).toEqual(["moonshine", "another"]);
    expect(registry.getEngine("moonshine")?.displayName).toBe("moonshine");
    expect(registry.listModels().map(({ id }) => id)).toEqual([
      ...BUILTIN_TRANSCRIPTION_MODELS.map(({ id }) => id),
      "moonshine:b",
      "moonshine:a",
    ]);
    expect(registry.unregisterModel("moonshine:b")).toBe(true);
    expect(registry.unregisterModel("moonshine:b")).toBe(false);
    expect(registry.getModel("moonshine:b")).toBeUndefined();
    expect(registry.listModels().at(-1)?.id).toBe("moonshine:a");
  });

  test("never lets one stand in for another", () => {
    const registry = new TranscriptionEngineRegistry([]);
    registry.registerEngine(engine("a"));
    registry.registerModel(model("m"));
    expect(() => registry.registerEngine(engine("a"))).toThrow();
    expect(() => registry.registerModel(model("m"))).toThrow();
  });
});

describe("the built-in models", () => {
  test("cover every engine, starting with Apple's", () => {
    expect(BUILTIN_TRANSCRIPTION_MODELS.map(({ id }) => id)).toEqual([
      "apple:system",
      "whisper:tiny.en",
      "whisper:base.en",
      "whisper:small.en",
      "whisper:small",
      "whisper:medium",
      "whisper:large-v3-turbo-q5_0",
      "whisper:large-v3-turbo",
      "parakeet:tdt-0.6b-v3",
      "openai:gpt-transcribe",
      "openai:gpt-4o-transcribe",
      "openai:gpt-4o-mini-transcribe",
      "openai:whisper-1",
      "deepgram:nova-3",
    ]);
    expect(BUILTIN_TRANSCRIPTION_MODELS[0]).toMatchObject({
      id: DEFAULT_TRANSCRIPTION_MODEL,
      local: true,
      sizeBytes: 0,
    });
  });

  test("download over HTTPS, from a fixed commit, against a checksum and a size", () => {
    const downloads = BUILTIN_TRANSCRIPTION_MODELS.filter((each) => each.download);
    expect(downloads).toHaveLength(8);
    for (const { download, sizeBytes, ramMb } of downloads) {
      expect(download?.url).toMatch(
        /^https:\/\/huggingface\.co\/[\w.-]+\/[\w.-]+\/resolve\/[0-9a-f]{40}\//,
      );
      expect(download?.url.endsWith(`/${download.filename}`)).toBe(true);
      expect(download?.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(download?.filename).toMatch(/^[\w.-]+$/);
      expect(sizeBytes).toBeGreaterThan(50_000_000);
      expect(ramMb).toBeGreaterThan(0);
    }
    expect(new Set(downloads.map((each) => each.download?.sha256)).size).toBe(8);
  });

  test("say so whenever audio leaves the device", () => {
    for (const each of BUILTIN_TRANSCRIPTION_MODELS) {
      expect(each.local).toBe(each.family !== "cloud");
      expect(each.requiresCloudAuth !== undefined).toBe(!each.local);
    }
  });
});

describe("models their provider turns off", () => {
  const registry = new TranscriptionEngineRegistry();
  const retiring = registry.listModels().filter(({ retires }) => retires);

  test("say when, and give way to one of the same provider's from that day", () => {
    expect(retiring.map(({ id }) => id)).toEqual([
      "openai:gpt-4o-transcribe",
      "openai:gpt-4o-mini-transcribe",
      "openai:whisper-1",
    ]);
    const day = Date.parse("2027-02-26");
    for (const { id, engineId, description } of retiring) {
      expect(description).toContain("OpenAI turns it off on February 26, 2027.");
      expect(registry.currentModelId(id, day - 1)).toBe(id);
      expect(registry.currentModelId(id, day)).toBe("openai:gpt-transcribe");
      expect(registry.getModel("openai:gpt-transcribe")?.engineId).toBe(engineId);
    }
    expect(registry.currentModelId("deepgram:nova-3", day)).toBe("deepgram:nova-3");
    expect(registry.currentModelId("nobody", day)).toBe("nobody");
  });
});

test("windows learn what an engine needs, and nothing that runs it", () => {
  const registry = new TranscriptionEngineRegistry([]);
  const customSpec = { weightsRequired: true, runnerRequired: false, hint: "Bring weights." };
  registry.registerEngine({ ...engine("moonshine"), customSpec });
  registry.registerEngine({ ...engine("cloud"), local: false, customSpec });
  registry.registerEngine(engine("plain"));
  expect(registry.describeEngines()).toEqual([
    { id: "moonshine", displayName: "moonshine", local: true, customSpec },
    { id: "cloud", displayName: "cloud", local: false, customSpec },
    { id: "plain", displayName: "plain", local: true },
  ]);
  expect(registry.customSpec("moonshine")).toEqual(customSpec);
  // A model of the user's own is always one that runs here.
  expect(registry.customSpec("cloud")).toBeUndefined();
  expect(registry.customSpec("plain")).toBeUndefined();
});

describe("mergeTranscriptTracks", () => {
  const said = (
    speaker: TranscriptChunk["speaker"],
    startMs: number,
    endMs: number,
    text: string,
  ): TranscriptChunk => ({ speaker, startMs, endMs, text });

  test("puts both tracks in the order things were said", () => {
    const merged = mergeTranscriptTracks(
      [said("you", 500, 900, "c "), said("you", 0, 100, " a"), said("you", 500, 700, "same")],
      [
        said("remote", 500, 700, "same too"),
        said("remote", 200, 400, "b"),
        said("remote", 1, 2, "\n "),
      ],
    );
    expect(merged.map(({ speaker, text }) => [speaker, text])).toEqual([
      ["you", "a"],
      ["remote", "b"],
      ["you", "same"],
      ["remote", "same too"],
      ["you", "c"],
    ]);
  });

  test("never lets a line end before it starts, and leaves its input alone", () => {
    const line = { ...said("you", 100, 40, " hi "), confidence: 0.5 };
    expect(mergeTranscriptTracks([line], [])).toEqual([
      { speaker: "you", startMs: 100, endMs: 100, text: "hi", confidence: 0.5 },
    ]);
    expect(line.text).toBe(" hi ");
    expect(mergeTranscriptTracks([], [])).toEqual([]);
  });
});

describe("a custom model", () => {
  const input = {
    displayName: " My model ",
    engineId: "custom_local",
    weightsPath: "/Users/me/model.bin",
    runnerPath: "/opt/stt/run",
    languages: ["en", "pt-BR"],
    speedTier: "balanced",
  };

  test("is accepted with full paths and language codes", () => {
    expect(customModelInputSchema.parse(input)).toMatchObject({ displayName: "My model" });
    const { runnerPath: _own, ...whisper } = { ...input, engineId: "whisper_cpp" };
    expect(customModelInputSchema.safeParse(whisper).success).toBe(true);
  });

  test.each([
    ["no name", { displayName: "  " }],
    ["a relative path", { weightsPath: "model.bin" }],
    ["a path that climbs", { weightsPath: "/Users/me/../you/model.bin" }],
    ["a NUL in a path", { weightsPath: "/a\0b" }],
    ["a home shorthand", { weightsPath: "~/model.bin" }],
    ["a command for a runner", { runnerPath: "python run.py" }],
    ["no languages", { languages: [] }],
    ["a language in words", { languages: ["Brazilian Portuguese"] }],
    ["a language in one word", { languages: ["english"] }],
    ["a tag that looks right and isn't", { languages: ["en", "en-foo"] }],
    ["an unknown speed", { speedTier: "warp" }],
    ["fields it doesn't know", { args: ["--rm"] }],
  ])("is refused with %s", (_what, patch) => {
    expect(customModelInputSchema.safeParse({ ...input, ...patch }).success).toBe(false);
  });
});
