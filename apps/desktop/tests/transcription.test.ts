import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type CustomModelInput,
  type FetchLike,
  type TranscriptionCall,
  TranscriptionEngineRegistry,
  type TranscriptionModelDescriptor,
} from "@cal/ai";
import type { SqlDatabase } from "@cal/sync";
import { createAiService } from "../src/main/ai";
import { createAiStore } from "../src/main/ai/store";
import { createVault, type VaultCrypto } from "../src/main/ai/vault";
import { type AppleSpeechStatus, type CalAudio, CalAudioError } from "../src/main/calaudio";
import { openDatabase } from "../src/main/db";
import { readAudioSegments } from "../src/main/meetings/audio";
import { MeetingsError } from "../src/main/meetings/errors";
import { createMeetingStore, type MeetingStore } from "../src/main/meetings/store";
import { createTranscription, type TranscriptionService } from "../src/main/meetings/transcription";
import {
  createTranscriptionEngines,
  type EngineOptions,
  type RunFile,
} from "../src/main/meetings/transcription/engines";
import {
  createModelManager,
  type ModelManagerOptions,
} from "../src/main/meetings/transcription/models";
import type { TranscriptionState } from "../src/shared/meetings";

const HOUR = 60 * 60_000;
const OPENAI_KEY = "sk-proj-abcdefghijklmnop72F9";
const DEEPGRAM_KEY = "dg-0123456789abcdef";

let base: string;
let dataDir: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "cal-stt-test-"));
  dataDir = join(base, "data");
  mkdirSync(dataDir);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const code = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: { code?: string }) => error.code ?? String(error),
  );
const until = async (what: () => boolean) => {
  for (let tries = 0; !what(); tries++) {
    if (tries > 300) throw new Error("It never happened.");
    await Bun.sleep(5);
  }
};
const program = (name: string) => {
  const path = join(base, "bin", name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "#!/bin/sh\n");
  chmodSync(path, 0o755);
  return path;
};

const WEIGHTS = "the weights of a very small model";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const SMALL: TranscriptionModelDescriptor = {
  id: "whisper:small-test",
  engineId: "whisper_cpp",
  family: "whisper",
  displayName: "Test Whisper",
  languages: ["en"],
  sizeBytes: WEIGHTS.length,
  speedTier: "fast",
  supportsStreaming: false,
  local: true,
  download: {
    url: "https://models.test/ggml-test.bin",
    sha256: sha256(WEIGHTS),
    filename: "ggml-test.bin",
  },
};

describe("the model manager", () => {
  let registry: TranscriptionEngineRegistry;
  let fetched: string[];
  let resolved: string[];
  const make = (fetch?: FetchLike, model = SMALL, over: Partial<ModelManagerOptions> = {}) => {
    resolved = [];
    registry = new TranscriptionEngineRegistry([model]);
    for (const engine of createTranscriptionEngines(
      {
        audio: {} as CalAudio,
        models: { files: () => undefined },
        openAiKey: () => "",
        openAiAvailability: () => ({ available: false }),
        deepgramKey: () => undefined,
      },
      () => null,
    ))
      registry.registerEngine(engine);
    fetched = [];
    return createModelManager({
      dataDir,
      registry,
      exclude: () => undefined,
      allowHost: () => true,
      lookup: async (host) => {
        resolved.push(host);
        return [{ address: "93.184.216.34" }];
      },
      fetch: (url, init) => {
        fetched.push(url);
        return fetch?.(url, init) ?? Promise.resolve(new Response(WEIGHTS));
      },
      ...over,
    });
  };
  const dir = () => join(dataDir, "models", "stt");
  const files = () => readdirSync(dir());

  test("downloads through HTTPS redirects, checks the hash, and only then keeps the file", async () => {
    const seen: (number | undefined)[] = [];
    const manager = make(async (url) =>
      url.startsWith("https://models.test")
        ? new Response(null, { status: 302, headers: { location: "https://cdn.test/file" } })
        : new Response(WEIGHTS),
    );
    expect(manager.installed(SMALL)).toBe(false);
    expect(manager.files(SMALL)).toBeUndefined();
    const both = [manager.downloadModel(SMALL.id), manager.downloadModel(SMALL.id)];
    seen.push(manager.progress(SMALL.id)?.totalBytes);
    await Promise.all(both);
    expect(seen).toEqual([WEIGHTS.length]);
    // Asked for twice, downloaded once.
    expect(fetched).toEqual(["https://models.test/ggml-test.bin", "https://cdn.test/file"]);
    expect(files()).toEqual(["ggml-test.bin"]);
    expect(manager.installed(SMALL)).toBe(true);
    expect(statSync(dir()).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir(), "ggml-test.bin")).mode & 0o777).toBe(0o600);
    expect(manager.progress(SMALL.id)).toBeUndefined();
  });

  test("throws away a file that isn't the one expected, by hash or by size", async () => {
    const same = WEIGHTS.replace("very", "VERY");
    expect(await code(make(async () => new Response(same)).downloadModel(SMALL.id))).toBe(
      "checksum_mismatch",
    );
    expect(files()).toEqual([]);
    const endless = new ReadableStream({
      pull: (controller) => controller.enqueue(new Uint8Array(20)),
    });
    expect(await code(make(async () => new Response(endless)).downloadModel(SMALL.id))).toBe(
      "checksum_mismatch",
    );
    expect(files()).toEqual([]);
  });

  test("never downloads over plain HTTP, even when sent there", async () => {
    const plain = { ...SMALL, download: { ...download(), url: "http://models.test/a.bin" } };
    expect(await code(make(undefined, plain).downloadModel(SMALL.id))).toBe("insecure_url");
    expect(fetched).toEqual([]);
    const redirected = make(
      async () => new Response(null, { status: 302, headers: { location: "http://cdn.test/a" } }),
    );
    expect(await code(redirected.downloadModel(SMALL.id))).toBe("insecure_url");
    expect(fetched).toHaveLength(1);
    expect(files()).toEqual([]);
  });

  test.each([
    "https://127.0.0.1/a",
    "https://2130706433/a",
    "https://localhost/a",
    "https://LOCALHOST./a",
    "https://models.localhost/a",
    "https://nas.local/a",
    "https://metadata.google.internal/a",
    "https://0.0.0.0/a",
    "https://10.0.0.1/a",
    "https://100.64.0.1/a",
    "https://169.254.169.254/latest/meta-data",
    "https://172.31.0.1/a",
    "https://192.168.1.1/a",
    "https://255.255.255.255/a",
    "https://[::1]/a",
    "https://[::]/a",
    "https://[::ffff:127.0.0.1]/a",
    "https://[::ffff:7f00:1]/a",
    "https://[64:ff9b::7f00:1]/a",
    "https://[2002:7f00:1::]/a",
    "https://[fd00::1]/a",
    "https://[fe80::1]/a",
    "https://user:pass@cdn.test/a",
    "https://user@cdn.test/a",
    "https://cdn.test:8443/a",
    "https://cdn.test:80/a",
  ])("never downloads from %s, even when sent there", async (address) => {
    const redirected = make(
      async () => new Response(null, { status: 302, headers: { location: address } }),
    );
    expect(await code(redirected.downloadModel(SMALL.id))).toBe("insecure_url");
    expect(fetched).toEqual(["https://models.test/ggml-test.bin"]);
    const direct = make(undefined, { ...SMALL, download: { ...download(), url: address } });
    expect(await code(direct.downloadModel(SMALL.id))).toBe("insecure_url");
    expect(fetched).toEqual([]);
    expect(files()).toEqual([]);
  });

  test.each([
    "https://cdn.test:443/a",
    "https://localhost.cdn.test/a",
    "https://172.32.0.1/a",
    "https://8.8.8.8/a",
    "https://[2606:4700::1111]/a",
  ])("follows a redirect to %s", async (address) => {
    const manager = make(async (url) =>
      url.startsWith("https://models.test")
        ? new Response(null, { status: 302, headers: { location: address } })
        : new Response(WEIGHTS),
    );
    await manager.downloadModel(SMALL.id);
    expect(files()).toEqual(["ggml-test.bin"]);
  });

  test("downloads only from the hosts models are kept on, at every hop", async () => {
    const at = (url: string) => ({ ...SMALL, download: { ...download(), url } });
    const builtIn = { allowHost: undefined };
    for (const host of ["evil.test", "huggingface.co.evil.test", "nothuggingface.co", "hf.co"]) {
      const manager = make(undefined, at(`https://${host}/a`), builtIn);
      expect(await code(manager.downloadModel(SMALL.id))).toBe("insecure_url");
      expect([fetched, resolved]).toEqual([[], []]);
    }
    const sentTo = (location: string) =>
      make(
        async (url) =>
          url.startsWith("https://huggingface.co")
            ? new Response(null, { status: 302, headers: { location } })
            : new Response(WEIGHTS),
        at("https://huggingface.co/a"),
        builtIn,
      );
    expect(await code(sentTo("https://evil.test/a").downloadModel(SMALL.id))).toBe("insecure_url");
    expect(fetched).toEqual(["https://huggingface.co/a"]);
    await sentTo("https://cas-bridge.xethub.hf.co/a").downloadModel(SMALL.id);
    expect(resolved).toEqual(["huggingface.co", "cas-bridge.xethub.hf.co"]);
    expect(files()).toEqual(["ggml-test.bin"]);
  });

  test.each([
    ["127.0.0.1"],
    ["10.1.2.3"],
    ["169.254.169.254"],
    ["::1"],
    ["fd00::1"],
    ["::ffff:10.0.0.1"],
    ["not an address"],
  ])("never connects to a name that leads to %s, on any hop", async (address) => {
    const answers = [{ address: "93.184.216.34" }, { address }];
    // One bad address among good ones is enough.
    const direct = make(undefined, SMALL, { lookup: async () => answers });
    expect(await code(direct.downloadModel(SMALL.id))).toBe("insecure_url");
    expect(fetched).toEqual([]);
    const later = make(
      async () => new Response(null, { status: 302, headers: { location: "https://cdn.test/a" } }),
      SMALL,
      { lookup: async (host) => (host === "cdn.test" ? answers : answers.slice(0, 1)) },
    );
    expect(await code(later.downloadModel(SMALL.id))).toBe("insecure_url");
    expect(fetched).toEqual(["https://models.test/ggml-test.bin"]);
    expect(files()).toEqual([]);
  });

  test("a name that leads nowhere is a download that failed", async () => {
    for (const lookup of [async () => [], () => Promise.reject(new Error("ENOTFOUND"))])
      expect(await code(make(undefined, SMALL, { lookup }).downloadModel(SMALL.id))).toBe(
        "download_failed",
      );
    expect(fetched).toEqual([]);
  });

  test.each(["models", "stt"])("a link in place of %s is never followed", async (which) => {
    const outside = join(base, "outside");
    mkdirSync(join(outside, "stt"), { recursive: true });
    const target = which === "models" ? join(outside, "stt") : outside;
    for (const name of ["ggml-test.bin", "cal-stt-old.tmp", "cal-stt-whisper_small-test.part"])
      writeFileSync(join(target, name), WEIGHTS);
    const before = readdirSync(target);
    if (which === "models") symlinkSync(outside, join(dataDir, "models"));
    else {
      mkdirSync(join(dataDir, "models"));
      symlinkSync(outside, dir());
    }
    const quiet = spyOn(console, "error").mockImplementation(() => undefined);
    const manager = make();
    quiet.mockRestore();
    expect(manager.installed(SMALL)).toBe(false);
    expect(manager.files(SMALL)).toBeUndefined();
    expect(manager.progress(SMALL.id)).toBeUndefined();
    expect(await code(manager.downloadModel(SMALL.id))).toBe("invalid_path");
    manager.cancelDownload(SMALL.id);
    expect(() => manager.deleteModel(SMALL.id)).toThrow("safely");
    expect(readdirSync(target)).toEqual(before);
    expect(fetched).toEqual([]);
  });

  test("clears up its own temporary files at launch, and no one else's", () => {
    make();
    const others = ["notes.tmp", "ggml-test.bin.1234.tmp", "cal-stt.tmp", "my-cal-stt-a.part"];
    const mine = [`cal-stt-${randomUUID()}.tmp`, "cal-stt-a_model_that_is_gone.part"];
    for (const name of [...others, ...mine]) writeFileSync(join(dir(), name), "half");
    make();
    expect(files().sort()).toEqual(others.sort());
  });

  describe("a paused download", () => {
    const PART = "cal-stt-whisper_small-test.part";
    const HALF = 10;
    const bytes = (text: string) => new TextEncoder().encode(text);
    // Sends the first HALF bytes, then nothing more.
    const stalling = async () =>
      new Response(
        new ReadableStream({ start: (stream) => stream.enqueue(bytes(WEIGHTS.slice(0, HALF))) }),
      );
    const pause = async () => {
      const manager = make(stalling);
      const result = code(manager.downloadModel(SMALL.id));
      await until(() => manager.progress(SMALL.id)?.bytesReceived === HALF);
      expect(manager.progress(SMALL.id)?.paused).toBe(false);
      manager.pauseDownload(SMALL.id);
      expect(await result).toBe("paused");
      expect(manager.progress(SMALL.id)).toEqual({
        bytesReceived: HALF,
        totalBytes: WEIGHTS.length,
        paused: true,
      });
      expect(readFileSync(join(dir(), PART), "utf8")).toBe(WEIGHTS.slice(0, HALF));
    };
    let asked: (string | null)[];
    beforeEach(() => {
      asked = [];
    });
    const answering = (respond: () => Response) =>
      make(async (_url, init) => {
        asked.push(new Headers(init?.headers).get("range"));
        return respond();
      });
    const rest = (
      range = `bytes ${HALF}-${WEIGHTS.length - 1}/${WEIGHTS.length}`,
      text = WEIGHTS,
    ) => new Response(text.slice(HALF), { status: 206, headers: { "content-range": range } });

    test("carries on from where it was, even after a restart, and is checked whole", async () => {
      await pause();
      // `make` is another launch.
      const manager = answering(() => rest());
      expect(manager.progress(SMALL.id)?.paused).toBe(true);
      expect(manager.installed(SMALL)).toBe(false);
      await manager.downloadModel(SMALL.id);
      expect(asked).toEqual([`bytes=${HALF}-`]);
      expect(files()).toEqual(["ggml-test.bin"]);
      expect(readFileSync(join(dir(), "ggml-test.bin"), "utf8")).toBe(WEIGHTS);
      expect(manager.progress(SMALL.id)).toBeUndefined();
    });

    test("starts over when the server sends it all again", async () => {
      await pause();
      await answering(() => new Response(WEIGHTS)).downloadModel(SMALL.id);
      expect(asked).toEqual([`bytes=${HALF}-`]);
      expect(readFileSync(join(dir(), "ggml-test.bin"), "utf8")).toBe(WEIGHTS);
    });

    test("is thrown away when the two parts don't make the file expected", async () => {
      await pause();
      // The second part alone is right: only a hash of the whole can tell.
      writeFileSync(join(dir(), PART), "x".repeat(HALF));
      expect(await code(answering(() => rest()).downloadModel(SMALL.id))).toBe("checksum_mismatch");
      expect(files()).toEqual([]);
    });

    test.each([
      ["another start", () => rest(`bytes 0-${WEIGHTS.length - 1}/${WEIGHTS.length}`)],
      ["another size", () => rest(`bytes ${HALF}-98/99`)],
      ["an end past the file", () => rest(`bytes ${HALF}-99/${WEIGHTS.length}`)],
      ["no range", () => new Response(WEIGHTS.slice(HALF), { status: 206 })],
      ["a refusal", () => new Response(null, { status: 416 })],
    ])("isn't added to by an answer with %s", async (_what, respond) => {
      await pause();
      expect(await code(answering(respond).downloadModel(SMALL.id))).toBe("invalid_range");
      // Starting over next time, instead of asking the same again.
      expect(files()).toEqual([]);
      await answering(() => new Response(WEIGHTS)).downloadModel(SMALL.id);
      expect(asked.at(-1)).toBeNull();
      expect(files()).toEqual(["ggml-test.bin"]);
    });

    test("isn't lost to a connection that is, nor to a sign-in page", async () => {
      await pause();
      const page = "<html>Sign in";
      for (const respond of [
        () => new Response("", { status: 503 }),
        () => new Response(page, { headers: { "content-length": String(page.length) } }),
      ]) {
        expect(await code(answering(respond).downloadModel(SMALL.id))).toBe("download_failed");
        expect(readFileSync(join(dir(), PART), "utf8")).toBe(WEIGHTS.slice(0, HALF));
      }
      // Cut off again, further on.
      const more = answering(
        () =>
          new Response(WEIGHTS.slice(HALF, HALF + 5), {
            status: 206,
            headers: { "content-range": `bytes ${HALF}-${WEIGHTS.length - 1}/${WEIGHTS.length}` },
          }),
      );
      expect(await code(more.downloadModel(SMALL.id))).toBe("download_failed");
      expect(more.progress(SMALL.id)?.bytesReceived).toBe(HALF + 5);
    });

    test("rejects a 206 whose streamed byte count disagrees with Content-Range", async () => {
      await pause();
      // Header claims a 3-byte range, but the body streams the rest of the file.
      const mismatch = answering(
        () =>
          new Response(WEIGHTS.slice(HALF), {
            status: 206,
            headers: { "content-range": `bytes ${HALF}-${HALF + 2}/${WEIGHTS.length}` },
          }),
      );
      expect(await code(mismatch.downloadModel(SMALL.id))).toBe("download_failed");
    });

    test("is gone once cancelled, paused already or only about to be", async () => {
      await pause();
      const manager = make(stalling);
      manager.cancelDownload(SMALL.id);
      expect(files()).toEqual([]);
      expect(manager.progress(SMALL.id)).toBeUndefined();

      const result = code(manager.downloadModel(SMALL.id));
      await until(() => manager.progress(SMALL.id)?.bytesReceived === HALF);
      manager.pauseDownload(SMALL.id);
      manager.cancelDownload(SMALL.id);
      expect(await result).toBe("paused");
      expect(files()).toEqual([]);
    });

    test("resumed before it has quite stopped, still finishes", async () => {
      let answers = 0;
      const manager = make(async () => (answers++ === 0 ? stalling() : rest()));
      const first = code(manager.downloadModel(SMALL.id));
      await until(() => manager.progress(SMALL.id)?.bytesReceived === HALF);
      manager.pauseDownload(SMALL.id);
      await manager.downloadModel(SMALL.id);
      expect(await first).toBe("paused");
      expect(files()).toEqual(["ggml-test.bin"]);
    });

    test("is never written through a link", async () => {
      make();
      const outside = join(base, "outside.txt");
      writeFileSync(outside, "keep");
      symlinkSync(outside, join(dir(), PART));
      const manager = make();
      writeFileSync(outside, "keep");
      await manager.downloadModel(SMALL.id);
      expect(readFileSync(outside, "utf8")).toBe("keep");
      expect(files()).toEqual(["ggml-test.bin"]);
    });
  });

  test("a cancelled or broken download leaves nothing", async () => {
    let started = false;
    const manager = make(
      async () =>
        new Response(
          new ReadableStream({
            start: (controller) => {
              controller.enqueue(new TextEncoder().encode("the"));
              started = true;
            },
          }),
        ),
    );
    const result = code(manager.downloadModel(SMALL.id));
    await until(() => started && (manager.progress(SMALL.id)?.bytesReceived ?? 0) > 0);
    expect(files()).toHaveLength(1);
    manager.cancelDownload(SMALL.id);
    expect(await result).toBe("cancelled");
    expect(files()).toEqual([]);
    expect(
      await code(make(async () => new Response("", { status: 503 })).downloadModel(SMALL.id)),
    ).toBe("download_failed");
    expect(files()).toEqual([]);
  });

  test("deletes one downloaded file and nothing it is led to", async () => {
    const manager = make();
    await manager.downloadModel(SMALL.id);
    writeFileSync(join(dir(), "other.bin"), "keep");
    manager.deleteModel(SMALL.id);
    expect(files()).toEqual(["other.bin"]);
    expect(manager.installed(SMALL)).toBe(false);

    const outside = join(base, "outside.bin");
    writeFileSync(outside, WEIGHTS);
    symlinkSync(outside, join(dir(), "ggml-test.bin"));
    expect(manager.installed(SMALL)).toBe(false);
    expect(() => manager.deleteModel(SMALL.id)).toThrow("safely");
    for (const filename of ["../../../outside.bin", "/etc/hosts", "..", ""]) {
      const bad = make(undefined, { ...SMALL, download: { ...download(), filename } });
      expect(() => bad.deleteModel(SMALL.id)).toThrow();
      expect(await code(bad.downloadModel(SMALL.id))).toBe("invalid_path");
    }
    expect(readFileSync(outside, "utf8")).toBe(WEIGHTS);
  });
  const download = () => {
    if (!SMALL.download) throw new Error("No download");
    return SMALL.download;
  };

  test("registers models of the user's own at once, and again at the next launch", () => {
    const manager = make();
    const weightsPath = join(base, "mine.bin");
    writeFileSync(weightsPath, "mine");
    const input: CustomModelInput = {
      displayName: "Mine",
      engineId: "custom_local",
      weightsPath,
      runnerPath: program("runner"),
      languages: ["en"],
      speedTier: "fast",
    };
    const id = manager.registerCustomModel(input);
    expect(registry.listModels().at(-1)).toMatchObject({
      id,
      displayName: "Mine",
      custom: true,
      customRunner: true,
    });
    // The descriptor goes to windows; paths don't.
    expect(JSON.stringify(registry.getModel(id))).not.toContain(base);
    expect(statSync(join(dataDir, "stt-custom.json")).mode & 0o777).toBe(0o600);

    const again = make();
    const loaded = registry.getModel(id);
    if (!loaded) throw new Error("Not loaded");
    expect(again.files(loaded)).toEqual({ weightsPath, runnerPath: input.runnerPath });
    again.removeCustomModel(id);
    expect(registry.getModel(id)).toBeUndefined();
    expect(existsSync(weightsPath)).toBe(true);
    make();
    expect(registry.listModels()).toHaveLength(1);

    // What an engine needs is for the engine to say.
    const { runnerPath: _runner, ...weightsOnly } = input;
    expect(() => manager.registerCustomModel(weightsOnly)).toThrow("Choose the program");
    const { weightsPath: _weights, ...runnerOnly } = input;
    expect(() => manager.registerCustomModel(runnerOnly)).toThrow("Choose the model's weights");
    const whisper = manager.registerCustomModel({ ...weightsOnly, engineId: "whisper_cpp" });
    expect(registry.getModel(whisper)?.customRunner).toBeUndefined();
    manager.removeCustomModel(whisper);

    for (const bad of [
      { weightsPath: join(base, "nothing.bin") },
      { weightsPath: base },
      { weightsPath: `${base}/x/../mine.bin` },
      { weightsPath: `${base}//mine.bin` },
      { runnerPath: weightsPath },
      { runnerPath: "/bin/sh -c ls" },
      { engineId: "openai_audio" },
      { engineId: "apple_speech" },
    ])
      expect(() => manager.registerCustomModel({ ...input, ...bad })).toThrow();
  });

  test("ignores saved models that were tampered with", () => {
    const model = {
      id: `custom:${randomUUID()}`,
      displayName: "Mine",
      engineId: "custom_local",
      weightsPath: "/m",
      runnerPath: "/r",
      languages: ["en"],
      speedTier: "fast",
    };
    writeFileSync(
      join(dataDir, "stt-custom.json"),
      JSON.stringify({
        models: [
          model,
          null,
          { ...model, id: SMALL.id },
          { ...model, id: `custom:${randomUUID()}`, runnerPath: "../r" },
          { ...model, id: `custom:${randomUUID()}`, engineId: "deepgram" },
        ],
      }),
    );
    make();
    expect(registry.listModels().map(({ id }) => id)).toEqual([SMALL.id, model.id]);
  });
});

describe("the engines", () => {
  let wavPath: string;
  let runs: { file: string; args: readonly string[]; cwd: string }[];
  let requests: { url: string; init: RequestInit }[];
  let answer: () => Response | Promise<Response>;
  const speech: AppleSpeechStatus = {
    supported: true,
    available: true,
    supportedLocales: ["en-US", "fr-FR"],
    installedLocales: ["en-US"],
  };
  beforeEach(() => {
    wavPath = join(base, "mic-0001.wav");
    writeFileSync(wavPath, "RIFF audio");
    runs = [];
    requests = [];
    answer = () => Response.json({});
  });
  const engines = (
    over: Partial<EngineOptions> & { output?: string; log?: string; json?: unknown } = {},
    locale: string | null = null,
  ) => {
    const { output = "[]", log = "", json, ...options } = over;
    const run: RunFile = async (file, args, { cwd }) => {
      runs.push({ file, args, cwd });
      if (json !== undefined) writeFileSync(join(cwd, "transcript.json"), JSON.stringify(json));
      return { stdout: output, stderr: log };
    };
    const made = createTranscriptionEngines(
      {
        audio: {
          appleSpeechStatus: async () => speech,
          transcribeApple: async () => ({ locale: "en-US", segments: [] }),
        },
        models: { files: () => ({ weightsPath: "/m/weights.bin", runnerPath: undefined }) },
        openAiKey: () => OPENAI_KEY,
        openAiAvailability: () => ({ available: true }),
        deepgramKey: () => DEEPGRAM_KEY,
        searchDirs: [join(base, "bin")],
        run,
        fetch: async (url, init) => {
          requests.push({ url, init });
          return answer();
        },
        ...options,
      },
      () => locale,
    );
    return (id: string) => {
      const found = made.find((each) => each.id === id);
      if (!found) throw new Error(`No engine ${id}`);
      return found;
    };
  };
  const call = (
    model: Partial<TranscriptionModelDescriptor> = {},
    over: Partial<TranscriptionCall> = {},
  ): TranscriptionCall => ({
    model: { ...SMALL, ...model },
    wavPath,
    speaker: "you",
    startOffsetMs: 30_000,
    durationMs: 30_000,
    ...over,
  });

  test("Apple Speech goes through calaudio, which places the times itself", async () => {
    const asked: unknown[] = [];
    let failure: string | undefined;
    const engine = engines({
      audio: {
        appleSpeechStatus: async () => speech,
        transcribeApple: async (input) => {
          asked.push(input);
          if (failure) throw new CalAudioError("/private/path", failure);
          return { locale: "en-US", segments: [{ text: "Hi", startMs: 30_100, endMs: 30_900 }] };
        },
      },
    })("apple_speech");
    expect(await engine.transcribe(call({}, { locale: "en-US" }))).toEqual([
      { speaker: "you", startMs: 30_100, endMs: 30_900, text: "Hi" },
    ]);
    expect(asked).toEqual([{ wavPath, startOffsetMs: 30_000, locale: "en-US" }]);
    failure = "asset_unavailable";
    expect(engine.transcribe(call())).rejects.toMatchObject({ code: failure, transient: false });
    failure = "timeout";
    expect(engine.transcribe(call())).rejects.toMatchObject({ code: failure, transient: true });
  });

  test("Apple Speech needs macOS 26 and the language's files", async () => {
    const status = async (over: Partial<AppleSpeechStatus>, locale: string | null = null) =>
      engines(
        {
          audio: {
            appleSpeechStatus: async () => ({ ...speech, ...over }),
            transcribeApple: () => Promise.reject(new Error()),
          },
        },
        locale,
      )("apple_speech").availability();
    expect(await status({})).toEqual({ available: true });
    expect(await status({}, "en-GB")).toEqual({ available: true });
    expect((await status({}, "fr-FR")).reason).toContain("speech files");
    expect((await status({ supported: false })).reason).toContain("macOS 26");
  });

  test("Whisper runs whisper-cli directly, in a directory that is gone after", async () => {
    const runner = program("whisper-cli");
    const engine = engines({
      json: {
        transcription: [
          { offsets: { from: 0, to: 1500 }, text: " Hello $(rm -rf ~)" },
          { offsets: { from: 1500, to: 30_000 }, text: " [BLANK_AUDIO]" },
        ],
      },
    })("whisper_cpp");
    expect(await engine.availability()).toEqual({ available: true });
    expect(await engine.transcribe(call({}, { locale: "fr-FR" }))).toEqual([
      { speaker: "you", startMs: 30_000, endMs: 31_500, text: " Hello $(rm -rf ~)" },
    ]);
    const [first] = runs;
    if (!first) throw new Error("Not run");
    const args = (language: string, cwd: string) => [
      ...["-m", "/m/weights.bin", "-f", wavPath, "-oj", "-of", join(cwd, "transcript")],
      ...["-l", language],
    ];
    expect(first.file).toBe(runner);
    // An English-only model is never asked for French.
    expect(first.args).toEqual(args("en", first.cwd));
    expect(existsSync(first.cwd)).toBe(false);
    await engine.transcribe(call({ languages: ["multilingual"] }));
    expect(runs[1]?.args).toEqual(args("auto", runs[1]?.cwd ?? ""));
    await engine.transcribe(call({ languages: ["multilingual"] }, { locale: "fr-FR" }));
    expect(runs[2]?.args.at(-1)).toBe("fr");
  });

  test("Whisper without its program, or with an odd answer, says so", async () => {
    const engine = engines({ json: { transcription: [{ text: "no times" }] } })("whisper_cpp");
    expect((await engine.availability()).reason).toContain("brew install whisper-cpp");
    expect(await code(engine.transcribe(call()))).toBe("engine_missing");
    program("whisper-cli");
    expect(await code(engine.transcribe(call()))).toBe("invalid_output");
    const failing = engines({ run: () => Promise.reject(new Error("/secret/path")) });
    const error = await failing("whisper_cpp")
      .transcribe(call())
      .catch((each: unknown) => each);
    expect(error).toMatchObject({ code: "engine_failed", transient: true });
    expect(String(error)).not.toContain("/secret");
    const abort = new AbortController();
    abort.abort();
    expect(await code(engine.transcribe(call({}, { signal: abort.signal })))).toBe("cancelled");
  });

  // As whisper.cpp's parakeet-cli prints it (examples/parakeet-cli), logs and tokens included.
  const PARAKEET_LOG = `Loading Parakeet model from: /m/weights.bin
Successfully loaded Parakeet model
system_info: n_threads = 4 / 10 | MTL : EMBED_LIBRARY = 1

Processing file: mic-0001.wav
Processing audio (176000 samples, 11.00 seconds)

Segments (2):
Segment 0: [24 -> 272] "And so, my "fellow" Americans,"
Tokens [2]:
  [ 0] id= 1976 frame=  3 dur_idx= 4 dur_val= 4 p=0.9996 plog=-15.6206 t0=  24 t1=  56 word_start=true "▁And"
  [ 1] id=  547 frame=  7 dur_idx= 4 dur_val= 4 p=0.9999 plog=-18.7922 t0=  56 t1=  88 word_start=true "▁so"
Segment 1: [328 -> 1101] "ask not what your country can do for you."
Tokens [0]:
`;
  const PARAKEET_TEXT = `And so, my "fellow" Americans, ask not what your country can do for you.\n`;

  test("Parakeet runs whisper.cpp's parakeet-cli and reads the segments it logs", async () => {
    // Another program's options, so never this one.
    program("fluidaudio");
    program("fluidaudiocli");
    const engine = engines({ output: PARAKEET_TEXT, log: PARAKEET_LOG })("parakeet");
    expect((await engine.availability()).reason).toContain("parakeet-cli");
    const parakeet = program("parakeet-cli");
    expect(await engine.availability()).toEqual({ available: true });
    expect(await engine.transcribe(call())).toEqual([
      { speaker: "you", startMs: 30_240, endMs: 32_720, text: 'And so, my "fellow" Americans,' },
      {
        speaker: "you",
        startMs: 33_280,
        endMs: 41_010,
        text: "ask not what your country can do for you.",
      },
    ]);
    expect(runs.map(({ file, args }) => [file, args])).toEqual([
      [parakeet, ["-m", "/m/weights.bin", "-f", wavPath, "--print-segments"]],
    ]);
  });

  test("Parakeet's text is kept whole when its times aren't there or aren't clear", async () => {
    program("parakeet-cli");
    const hear = (output: string, log = "") =>
      engines({ output, log })("parakeet").transcribe(call());
    const whole = [
      { speaker: "you", startMs: 30_000, endMs: 60_000, text: PARAKEET_TEXT.trim() },
    ] as never;
    expect(await hear(PARAKEET_TEXT)).toEqual(whole);
    // One segment short of what it said there were.
    expect(await hear(PARAKEET_TEXT, PARAKEET_LOG.replace("Segment 1:", "Segment ?:"))).toEqual(
      whole,
    );
    const stamped =
      "[00:00:00.000 --> 00:00:02.500]  Hello there.\n[00:01:02.500 --> 01:00:00.000] Bye.\n";
    expect(await hear(stamped)).toEqual([
      { speaker: "you", startMs: 30_000, endMs: 32_500, text: "Hello there." },
      { speaker: "you", startMs: 92_500, endMs: 3_630_000, text: "Bye." },
    ]);
    // Silence ends its empty text all the same; a file it couldn't read ends nothing.
    expect(await hear("\n", "Segments (0):\n")).toEqual([]);
    expect(await code(hear("", "error: failed to read audio file 'mic-0001.wav'\n"))).toBe(
      "engine_failed",
    );
  });

  test("custom programs print their transcript as JSON", async () => {
    const mine = program("mine");
    const output = JSON.stringify([{ startMs: 5, endMs: 900, text: "Hey", confidence: 0.8 }]);
    const args = ["--model", "/m/weights.bin", "--audio", wavPath, "--json"];
    const said = [
      { speaker: "remote", startMs: 30_005, endMs: 30_900, text: "Hey", confidence: 0.8 },
    ];
    const pick = engines({
      output,
      models: {
        files: (model) => ({
          weightsPath: "/m/weights.bin",
          runnerPath: model.custom ? mine : undefined,
        }),
      },
    });
    const remote = { speaker: "remote" } as const;
    expect(await pick("custom_local").transcribe(call({ custom: true }, remote))).toEqual(
      said as never,
    );
    expect(runs.map(({ file, args }) => [file, args])).toEqual([[mine, args]]);
    for (const bad of ["", "{}", "[1]", '[{"startMs":-1,"endMs":2,"text":"a"}]', "log\n[]"])
      expect(
        await code(
          engines({
            output: bad,
            models: { files: () => ({ weightsPath: "/m/weights.bin", runnerPath: mine }) },
          })("custom_local").transcribe(call()),
        ),
      ).toBe("invalid_output");
  });

  test("a real program is run without a shell, and stopped when asked", async () => {
    const echo = join(base, "bin", "echo-args");
    program("echo-args");
    writeFileSync(
      echo,
      `#!/bin/sh\nprintf '[{"startMs":0,"endMs":1,"text":"%s %s"}]' "$2" "\${CAL_SECRET:-clean}"\n`,
    );
    const slow = program("slow");
    writeFileSync(slow, "#!/bin/sh\nexec sleep 30\n");
    process.env.CAL_SECRET = "leaked";
    const using = (runnerPath: string) =>
      engines({
        run: undefined,
        models: { files: () => ({ weightsPath: "/m/$(whoami); ls", runnerPath }) },
      })("custom_local");
    const [said] = await using(echo).transcribe(call({ custom: true }));
    delete process.env.CAL_SECRET;
    expect(said?.text).toBe("/m/$(whoami); ls clean");
    const abort = new AbortController();
    const stopped = code(using(slow).transcribe(call({ custom: true }, { signal: abort.signal })));
    setTimeout(() => abort.abort(), 50);
    expect(await stopped).toBe("cancelled");
  });

  test("OpenAI gets the file and the key, and nothing else does", async () => {
    answer = () =>
      Response.json({ segments: [{ start: 0.5, end: 2.25, text: " Hi", tokens: [1] }] });
    const engine = engines()("openai_audio");
    const model = { id: "openai:whisper-1", local: false };
    expect(await engine.transcribe(call(model, { locale: "pt-BR" }))).toEqual([
      { speaker: "you", startMs: 30_500, endMs: 32_250, text: " Hi" },
    ]);
    const [sent] = requests;
    expect(sent?.url).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(sent?.init).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${OPENAI_KEY}` },
    });
    const body = sent?.init.body as FormData;
    expect(await (body.get("file") as File).text()).toBe("RIFF audio");
    expect(
      ["model", "response_format", "timestamp_granularities[]", "language"].map((name) =>
        body.get(name),
      ),
    ).toEqual(["whisper-1", "verbose_json", "segment", "pt"]);
  });

  test("OpenAI's GPT-4o models give text without times, so it spans the file", async () => {
    answer = () => Response.json({ text: "All of it" });
    const engine = engines()("openai_audio");
    expect(await engine.transcribe(call({ id: "openai:gpt-4o-transcribe", local: false }))).toEqual(
      [{ speaker: "you", startMs: 30_000, endMs: 60_000, text: "All of it" }],
    );
    const body = requests[0]?.init.body as FormData;
    // The API refuses verbose_json for them.
    expect(body.get("response_format")).toBe("json");
    expect(body.has("timestamp_granularities[]")).toBe(false);
  });

  test("gpt-transcribe is told the language in the field it takes, and no other", async () => {
    answer = () => Response.json({ text: "Oui", languages: [{ code: "fr" }] });
    const engine = engines()("openai_audio");
    const model = { id: "openai:gpt-transcribe", local: false };
    expect(await engine.transcribe(call(model, { locale: "fr-FR" }))).toEqual([
      { speaker: "you", startMs: 30_000, endMs: 60_000, text: "Oui" },
    ]);
    await engine.transcribe(call(model));
    const [told, untold] = requests.map(({ init }) => init.body as FormData);
    expect([told?.get("model"), told?.get("response_format")]).toEqual(["gpt-transcribe", "json"]);
    expect([told?.getAll("languages[]"), told?.has("language")]).toEqual([["fr"], false]);
    expect(told?.has("timestamp_granularities[]")).toBe(false);
    expect([untold?.has("languages[]"), untold?.has("language")]).toEqual([false, false]);
  });

  test("Deepgram gets the bytes and answers with utterances, or a channel's text", async () => {
    answer = () =>
      Response.json({
        results: { utterances: [{ start: 1, end: 2, transcript: "Yes.", confidence: 0.9 }] },
      });
    const engine = engines()("deepgram");
    const model = { id: "deepgram:nova-3", local: false };
    expect(await engine.transcribe(call(model))).toEqual([
      { speaker: "you", startMs: 31_000, endMs: 32_000, text: "Yes.", confidence: 0.9 },
    ]);
    expect(requests[0]?.url).toBe(
      "https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true&utterances=true",
    );
    expect(requests[0]?.init.headers).toEqual({
      Authorization: `Token ${DEEPGRAM_KEY}`,
      "Content-Type": "audio/wav",
    });
    answer = () =>
      Response.json({ results: { channels: [{ alternatives: [{ transcript: "Yes" }] }] } });
    expect(await engine.transcribe(call(model))).toMatchObject([{ endMs: 60_000, text: "Yes" }]);
    const without = engines({ deepgramKey: () => undefined })("deepgram");
    expect((await without.availability()).available).toBe(false);
    expect(await code(without.transcribe(call(model)))).toBe("auth_missing");
    expect(requests).toHaveLength(2);
  });

  test("a service's refusals are told apart, without quoting it", async () => {
    const engine = engines()("openai_audio");
    for (const [status, expected, transient] of [
      [401, "auth_invalid", false],
      [429, "rate_limited", true],
      [500, "provider_error", true],
      [400, "provider_error", false],
    ] as const) {
      answer = () => new Response(`bad key ${OPENAI_KEY}`, { status });
      const error = await engine
        .transcribe(call({ id: "openai:whisper-1" }))
        .catch((each: unknown) => each);
      expect(error).toMatchObject({ code: expected, transient });
      expect(String(error)).not.toContain(OPENAI_KEY);
    }
    answer = () => Promise.reject(new Error("offline"));
    expect(engine.transcribe(call())).rejects.toMatchObject({ code: "network", transient: true });
  });
});

/*
 * The whole service, on real files and a real database, with a fake calaudio, fake programs
 * and a fake network.
 */
describe("the transcription service", () => {
  const START = Date.parse("2026-10-28T10:00:00-07:00");
  // Reversible, and nothing like the text it was given.
  const flip = (data: Buffer) => Buffer.from(data.map((byte) => byte ^ 0x5a));
  const crypto: VaultCrypto = {
    available: () => true,
    encrypt: (text) => flip(Buffer.from(text)),
    decrypt: (data) => flip(data).toString(),
  };

  let clock: number;
  let db: SqlDatabase;
  let store: MeetingStore;
  let recordingsDir: string;
  let service: TranscriptionService;
  let states: TranscriptionState[];
  let requests: { url: string; init: RequestInit }[];
  // What Apple Speech does with each file.
  let hear: (wav: string, signal?: AbortSignal) => Promise<string>;
  // What the services audio is uploaded to answer.
  let serve: (init: RequestInit) => Response | Promise<Response>;
  let ai: ReturnType<typeof createAiService>;
  let quiet: { mockRestore(): void };

  const makeAi = () =>
    createAiService({
      vault: createVault(join(dataDir, "ai-vault.json"), crypto),
      store: createAiStore(join(dataDir, "ai-state.json")),
      onChange: () => service?.aiChanged(),
      fetch: async () => Response.json({ data: [{ id: "gpt-5.5" }] }),
      chatGptOAuth: true,
    });
  const makeService = (cryptoOver: Partial<VaultCrypto> = {}) =>
    createTranscription({
      audio: {
        appleSpeechStatus: async () => ({
          supported: true,
          available: true,
          supportedLocales: ["en-US"],
          installedLocales: ["en-US"],
        }),
        transcribeApple: async ({ wavPath, startOffsetMs = 0 }, { signal } = {}) => ({
          locale: "en-US",
          segments: [
            { text: await hear(wavPath, signal), startMs: startOffsetMs, endMs: startOffsetMs + 9 },
          ],
        }),
      },
      store,
      recordingsDir,
      dataDir,
      prefsFile: join(dataDir, "transcription-prefs.json"),
      vault: createVault(join(dataDir, "stt-vault.json"), { ...crypto, ...cryptoOver }),
      ai,
      now: () => clock,
      onChange: (state) => states.push(state),
      onStored: () => undefined,
      fetch: async (url, init) => {
        requests.push({ url, init });
        return serve(init);
      },
      engines: { searchDirs: [join(base, "bin")] },
      downloads: { lookup: async () => [{ address: "93.184.216.34" }] },
    });

  beforeEach(() => {
    quiet = spyOn(console, "error").mockImplementation(() => undefined);
    clock = START;
    db = openDatabase(":memory:");
    store = createMeetingStore(db, () => clock);
    recordingsDir = join(base, "recordings");
    mkdirSync(recordingsDir);
    states = [];
    requests = [];
    serve = () =>
      Response.json({ results: { utterances: [{ start: 0, end: 1, transcript: "Cloud" }] } });
    hear = async (wav) => `heard ${wav.slice(-12, -4)}`;
    ai = makeAi();
    service = makeService();
  });
  afterEach(async () => {
    await service.dispose();
    quiet.mockRestore();
  });

  const WAVS = [
    { track: "app", file: "app-0001.wav", startOffsetMs: 100 },
    { track: "mic", file: "mic-0001.wav", startOffsetMs: 0 },
    { track: "mic", file: "mic-0002.wav", startOffsetMs: 30_000 },
  ];
  /** A finished recording of both tracks, with its transcription queued. */
  const record = (segments: object[] = WAVS, modelId = service.selectedModelId()) => {
    const { id } = store.createMeeting({
      title: "Standup",
      startedAt: clock,
      status: "recording",
      targetKind: "app",
    });
    const dir = join(recordingsDir, id);
    mkdirSync(dir);
    for (const { file } of WAVS) writeFileSync(join(dir, file), "RIFF");
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        version: 1,
        state: "stopped",
        segments: segments.map((each) => ({ durationMs: 30_000, ...each })),
      }),
    );
    store.finalizeRecording(id, { durationMs: 60_000, endedAt: clock }, modelId);
    return id;
  };
  const jobs = (id: string) => store.listJobs(id).map((job) => `${job.kind} ${job.status}`);
  const idle = (id: string) =>
    until(
      () =>
        !service.running() &&
        store
          .listJobs(id)
          .every(({ status, nextRunAt }) => status !== "queued" || nextRunAt > clock),
    );
  const audio = (id: string) => existsSync(join(recordingsDir, id));
  const run = async (id: string) => {
    service.start();
    service.wake();
    await idle(id);
  };

  test("transcribes both tracks, saves them searchable, then deletes the audio", async () => {
    const id = record();
    await run(id);
    expect(
      store.listSegments(id).map(({ speaker, startMs, text }) => [speaker, startMs, text]),
    ).toEqual([
      ["you", 0, "heard mic-0001"],
      ["remote", 100, "heard app-0001"],
      ["you", 30_000, "heard mic-0002"],
    ]);
    expect(store.searchTranscripts("app-0001")).toHaveLength(1);
    expect(jobs(id)).toEqual(["transcribe done", "cleanup_audio done"]);
    expect(audio(id)).toBe(false);
    expect(store.getMeeting(id)).toMatchObject({ status: "recorded", audioDeletedAt: clock });
    expect(await code(service.retryTranscription(id))).toBe("audio_deleted");
    // Windows learn nothing of where any of it was.
    expect(JSON.stringify(states)).not.toContain(base);
  });

  test("a recording that ends while it runs is picked up at once, with its progress shown", async () => {
    service.start();
    let release: () => void = () => undefined;
    hear = () => new Promise((resolve) => (release = () => resolve("Hi")));
    const id = record();
    service.wake();
    await until(() => states.some((state) => state.activeJob?.total === 3));
    expect(states.at(-1)?.activeJob).toEqual({
      meetingId: id,
      completed: 0,
      total: 3,
      modelId: "apple:system",
    });
    expect(await code(service.retryTranscription(id))).toBe("busy");
    hear = async () => "Hi";
    release();
    await idle(id);
    expect((await service.transcriptionState()).activeJob).toBeUndefined();
  });

  test("keeps the audio when told to", async () => {
    await service.setTranscriptionPrefs({ autoDeleteAudio: false });
    const id = record();
    await run(id);
    expect(jobs(id)).toEqual(["transcribe done"]);
    expect(audio(id)).toBe(true);
    // Which lets it be transcribed again, over the first one.
    hear = async () => "Again";
    await service.retryTranscription(id);
    await idle(id);
    expect(store.listSegments(id).map(({ text }) => text)).toEqual(["Again", "Again", "Again"]);
  });

  test("tries a passing failure three times, further and further apart", async () => {
    let tries = 0;
    hear = () => {
      tries++;
      return Promise.reject(new CalAudioError("no answer", "timeout"));
    };
    const id = record();
    await run(id);
    expect(store.listJobs(id)[0]).toMatchObject({ status: "queued", nextRunAt: START + 30_000 });
    clock += 30_000;
    await run(id);
    expect(store.listJobs(id)[0]?.nextRunAt).toBe(clock + 120_000);
    clock += 120_000;
    await run(id);
    expect(tries).toBe(3);
    expect(jobs(id)).toEqual(["transcribe failed", "cleanup_audio queued"]);
  });

  test("holds a failed recording's audio for a day, and another model can take it", async () => {
    hear = () => Promise.reject(new CalAudioError("", "asset_unavailable"));
    const id = record();
    await run(id);
    expect(jobs(id)).toEqual(["transcribe failed", "cleanup_audio queued"]);
    expect((await service.transcriptionState()).failed).toEqual([
      {
        meetingId: id,
        title: "Standup",
        startedAt: START,
        error: "Apple's speech files for this language aren't on this Mac.",
      },
    ]);
    clock += 23 * HOUR;
    await run(id);
    expect(audio(id)).toBe(true);

    const weightsPath = join(base, "mine.bin");
    writeFileSync(weightsPath, "mine");
    const runnerPath = program("mine");
    writeFileSync(runnerPath, `#!/bin/sh\necho '[{"startMs":0,"endMs":5,"text":"Mine"}]'\n`);
    const { models } = await service.registerCustomModel({
      displayName: "Mine",
      engineId: "custom_local",
      weightsPath,
      runnerPath,
      languages: ["en"],
      speedTier: "fast",
    });
    const mine = models.at(-1);
    expect(mine).toMatchObject({ displayName: "Mine", available: true });
    await service.retryTranscription(id, mine?.id);
    await idle(id);
    expect(store.listSegments(id).map(({ text }) => text)).toEqual(["Mine", "Mine", "Mine"]);
    expect(audio(id)).toBe(false);
    expect((await service.transcriptionState()).failed).toEqual([]);
    // It was for that recording only.
    expect(service.selectedModelId()).toBe("apple:system");
  });

  test("deletes a failed recording's audio once the day is over", async () => {
    hear = () => Promise.reject(new CalAudioError("", "unsupported_os"));
    const id = record();
    await run(id);
    clock += 24 * HOUR;
    await run(id);
    expect(audio(id)).toBe(false);
    expect(store.getMeeting(id)?.audioDeletedAt).toBe(clock);
  });

  test("deletes nothing once that is turned off, nor anything a link leads to", async () => {
    hear = () => Promise.reject(new CalAudioError("", "unsupported_os"));
    const id = record();
    await run(id);
    await service.setTranscriptionPrefs({ autoDeleteAudio: false });
    clock += 24 * HOUR;
    await run(id);
    expect(audio(id)).toBe(true);
    expect(jobs(id)).toEqual(["transcribe failed", "cleanup_audio done"]);

    await service.setTranscriptionPrefs({ autoDeleteAudio: true });
    const outside = join(base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep"), "");
    const other = record();
    rmSync(join(recordingsDir, other), { recursive: true });
    symlinkSync(outside, join(recordingsDir, other));
    await run(other);
    clock += 24 * HOUR;
    await run(other);
    expect(readdirSync(outside)).toEqual(["keep"]);
    expect(store.getMeeting(other)?.audioDeletedAt).toBeUndefined();
  });

  test.each([
    ["a name that climbs out", { file: "../mic-0001.wav" }],
    ["an absolute path", { file: "/etc/hosts" }],
    ["an unknown track", { track: "both" }],
    ["a time that isn't one", { startOffsetMs: -1 }],
    ["a file that is gone", { file: "mic-0009.wav" }],
  ])("refuses a manifest with %s", async (_what, patch) => {
    let heard = 0;
    hear = async () => `${heard++}`;
    const id = record([{ ...WAVS[1], ...patch }]);
    await run(id);
    expect(heard).toBe(0);
    expect(jobs(id)[0]).toBe("transcribe failed");
  });

  // 16-bit mono samples, in as much of a WAV file as is looked at.
  const wav = (samples: readonly number[]) => {
    const data = Buffer.from(Int16Array.from(samples).buffer);
    const header = Buffer.alloc(44);
    header.write("RIFF", 0);
    header.writeUInt32LE(36 + data.length, 4);
    header.write("WAVEfmt ", 8);
    header.writeUInt32LE(16, 16);
    header.write("data", 36);
    header.writeUInt32LE(data.length, 40);
    return Buffer.concat([header, data]);
  };
  const setAudio = (id: string, samples: readonly number[]) => {
    for (const { file } of WAVS) writeFileSync(join(recordingsDir, id, file), wav(samples));
  };

  test("a manifest that lists nothing never costs a recording its audio", async () => {
    const id = record([]);
    await run(id);
    expect(jobs(id)).toEqual(["transcribe failed", "cleanup_audio queued"]);
    expect(audio(id)).toBe(true);
    expect((await service.transcriptionState()).failed).toMatchObject([
      { meetingId: id, error: "This recording's audio files can't be read." },
    ]);
  });

  test("hearing nothing in audio that isn't silent is a failure, which keeps everything", async () => {
    const id = record();
    // One quiet sound at the very end of one file.
    setAudio(id, [0, 0, 0, 0]);
    writeFileSync(join(recordingsDir, id, "mic-0002.wav"), wav([0, 0, 0, 1]));
    store.replaceSegments(id, [{ speaker: "you", startMs: 0, endMs: 1, text: "From before" }]);
    hear = async () => "  ";
    await run(id);
    expect(jobs(id)).toEqual(["transcribe failed", "cleanup_audio queued"]);
    expect(store.listJobs(id)[1]?.nextRunAt).toBe(START + 24 * HOUR);
    expect(audio(id)).toBe(true);
    expect(store.listSegments(id).map(({ text }) => text)).toEqual(["From before"]);
    expect((await service.transcriptionState()).failed[0]?.error).toBe(
      "No speech was recognized. Try another model or retry.",
    );
    hear = async () => "Heard after all";
    await service.retryTranscription(id);
    await idle(id);
    expect(store.listSegments(id)).toHaveLength(3);
    expect(audio(id)).toBe(false);
  });

  test("a recording of pure silence is done, and leaves the transcript there was", async () => {
    hear = async () => "";
    for (const before of [[], [{ speaker: "you" as const, startMs: 0, endMs: 1, text: "Kept" }]]) {
      const id = record();
      setAudio(id, [0, 0, 0, 0]);
      if (before.length > 0) store.replaceSegments(id, before);
      const revision = store.getMeeting(id)?.transcriptRevision;
      await run(id);
      expect(jobs(id)).toEqual(["transcribe done", "cleanup_audio done"]);
      expect(store.listSegments(id)).toHaveLength(before.length);
      expect(store.getMeeting(id)?.transcriptRevision).toBe(revision);
    }
  });

  test("a recording made for this Mac is uploaded only once the user says so", async () => {
    hear = () => Promise.reject(new CalAudioError("", "asset_unavailable"));
    const id = record();
    await run(id);
    await service.setDeepgramKey(DEEPGRAM_KEY);
    const state = await service.selectTranscriptionModel("deepgram:nova-3");
    expect(state.failed).toMatchObject([{ meetingId: id }]);
    expect(state.failed[0]?.uploadsTo).toBeUndefined();
    const refused = "cloud_confirmation_required";
    const { retryTranscription: retry } = service;
    expect(await code(retry(id, "deepgram:nova-3"))).toBe(refused);
    expect(await code(retry(id, "deepgram:nova-3", {}))).toBe(refused);
    expect(await code(retry(id, "deepgram:nova-3", { confirmCloudUpload: false }))).toBe(refused);
    expect(jobs(id)).toEqual(["transcribe failed", "cleanup_audio queued"]);

    // Naming no model is a retry on this Mac, whatever is chosen now.
    await retry(id);
    await idle(id);
    expect(store.listJobs(id).at(-1)).toMatchObject({ modelId: "apple:system", status: "failed" });
    expect(requests).toEqual([]);

    await retry(id, "deepgram:nova-3", { confirmCloudUpload: true });
    await idle(id);
    expect(requests).toHaveLength(3);
    expect(store.listSegments(id).map(({ text }) => text)).toEqual(["Cloud", "Cloud", "Cloud"]);
  });

  test("agreeing to one upload isn't agreeing to the next, or to another service", async () => {
    await service.setDeepgramKey(DEEPGRAM_KEY);
    await service.selectTranscriptionModel("deepgram:nova-3");
    serve = () => new Response(null, { status: 400 });
    const { retryTranscription: retry } = service;
    const local = record(WAVS, "apple:system");
    hear = () => Promise.reject(new CalAudioError("", "asset_unavailable"));
    await run(local);
    await retry(local, "deepgram:nova-3", { confirmCloudUpload: true });
    await idle(local);
    expect(await code(retry(local, "deepgram:nova-3"))).toBe("cloud_confirmation_required");

    const cloud = record();
    await run(cloud);
    expect(
      (await service.transcriptionState()).failed.map(({ meetingId, uploadsTo }) => [
        meetingId,
        uploadsTo,
      ]),
    ).toContainEqual([cloud, "deepgram"]);
    // Recorded for Deepgram: it can go there again, and nowhere else unasked.
    expect(await code(retry(cloud, "openai:gpt-transcribe"))).toBe("cloud_confirmation_required");
    const before = requests.length;
    await retry(cloud);
    await idle(cloud);
    expect(requests.length).toBeGreaterThan(before);

    // Back on this Mac, so is a retry.
    await service.selectTranscriptionModel("apple:system");
    const sent = requests.length;
    await retry(cloud);
    await idle(cloud);
    expect(requests).toHaveLength(sent);
    expect(store.listJobs(cloud).at(-1)?.modelId).toBe("apple:system");
  });

  test("a retry falls back to a model on this Mac when the original is gone", async () => {
    hear = () => Promise.reject(new CalAudioError("", "asset_unavailable"));
    await service.setDeepgramKey(DEEPGRAM_KEY);
    for (const gone of ["custom:gone", "whisper:base.en", undefined]) {
      const id = record(WAVS, "apple:system");
      db.run("UPDATE local_meetings SET original_model_id = ? WHERE id = ?", [gone ?? null, id]);
      await run(id);
      await service.selectTranscriptionModel("deepgram:nova-3");
      await service.retryTranscription(id);
      await idle(id);
      expect(store.listJobs(id).at(-1)?.modelId).toBe("apple:system");
      expect(requests).toEqual([]);
    }
  });

  test("choosing a model on this Mac takes back every upload still to be made", async () => {
    const deepgram = record(WAVS, "deepgram:nova-3");
    const openAi = record(WAVS, "openai:gpt-transcribe");
    const whisper = record(WAVS, "whisper:base.en");
    // One that is waiting out a failure.
    const job = store.nextDueJob("transcribe");
    store.failJob(job?.id ?? "", "Offline", clock + HOUR);
    await service.setDeepgramKey(DEEPGRAM_KEY);
    await service.selectTranscriptionModel("deepgram:nova-3");
    const model = (id: string) => store.listJobs(id)[0]?.modelId;
    expect([deepgram, openAi, whisper].map(model)).toEqual([
      "deepgram:nova-3",
      "openai:gpt-transcribe",
      "whisper:base.en",
    ]);
    // Straight from Deepgram to Apple, OpenAI's go along.
    await service.selectTranscriptionModel("apple:system");
    expect([deepgram, openAi, whisper].map(model)).toEqual([
      "apple:system",
      "apple:system",
      "whisper:base.en",
    ]);
    expect(store.listJobs(deepgram)[0]).toMatchObject({ attempts: 0, nextRunAt: clock });
    expect(store.getMeeting(openAi)?.originalModelId).toBe("apple:system");
    await run(deepgram);
    await idle(openAi);
    expect(requests).toEqual([]);
    expect(store.listSegments(deepgram)).toHaveLength(3);
    expect(store.listSegments(openAi)).toHaveLength(3);
  });

  test("an upload under way stops when the user moves to this Mac, which does it instead", async () => {
    await service.setDeepgramKey(DEEPGRAM_KEY);
    await service.selectTranscriptionModel("deepgram:nova-3");
    const signals: (AbortSignal | null | undefined)[] = [];
    serve = ({ signal }) => {
      signals.push(signal);
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    };
    const id = record();
    service.start();
    await until(() => signals.length === 1);
    await service.selectTranscriptionModel("apple:system");
    await idle(id);
    expect(signals.map((signal) => signal?.aborted)).toEqual([true]);
    expect(store.listJobs(id)[0]).toMatchObject({
      status: "done",
      modelId: "apple:system",
      attempts: 1,
    });
    expect(store.listSegments(id).map(({ text }) => text)).toContain("heard mic-0001");
  });

  test("audio that is due to go goes before the next transcription", async () => {
    const first = record();
    clock += 1;
    const second = record();
    const gone: boolean[] = [];
    hear = async (path) => {
      if (path.includes(second)) gone.push(!audio(first));
      return "Hi";
    };
    service.start();
    await idle(second);
    expect(gone).toEqual([true, true, true]);
  });

  test("audio that can't be deleted is said, and can be tried again", async () => {
    const id = record();
    const dir = join(recordingsDir, id);
    const outside = join(base, "aside");
    // Not a directory of Cal's any more, so it is left alone.
    hear = async () => {
      if (existsSync(dir) && !existsSync(outside)) {
        renameSync(dir, outside);
        symlinkSync(outside, dir);
      }
      return "Hi";
    };
    await run(id);
    for (let tries = 0; tries < 2; tries++) {
      expect((await service.transcriptionState()).cleanupFailed).toEqual([]);
      expect(await code(service.retryCleanup(id))).toBe("not_found");
      clock += 30_000;
      await run(id);
    }
    expect(jobs(id)).toEqual(["transcribe done", "cleanup_audio failed"]);
    const failed = [
      {
        meetingId: id,
        title: "Standup",
        startedAt: START,
        error: "The audio couldn't be deleted.",
      },
    ];
    expect((await service.transcriptionState()).cleanupFailed).toEqual(failed);
    // Audio the user wants to keep isn't a problem.
    expect((await service.setTranscriptionPrefs({ autoDeleteAudio: false })).cleanupFailed).toEqual(
      [],
    );
    await service.setTranscriptionPrefs({ autoDeleteAudio: true });

    rmSync(dir);
    renameSync(outside, dir);
    await service.retryCleanup(id);
    await idle(id);
    expect(audio(id)).toBe(false);
    expect((await service.transcriptionState()).cleanupFailed).toEqual([]);
  });

  test("a model its provider has turned off gives way to its stand-in", async () => {
    ai.setEnabled(true);
    await ai.connectApiKey({ provider: "openai", apiKey: OPENAI_KEY });
    await service.selectTranscriptionModel("openai:whisper-1");
    const id = record();
    clock = Date.parse("2027-02-26T12:00:00Z");
    serve = () => Response.json({ text: "Cloud" });
    const state = await service.transcriptionState();
    expect(state.selectedModelId).toBe("openai:gpt-transcribe");
    expect(state.models.find(({ id }) => id === "openai:whisper-1")).toMatchObject({
      available: false,
      availabilityReason: "Its provider has turned this model off.",
    });
    expect(await code(service.selectTranscriptionModel("openai:whisper-1"))).toBe(
      "engine_unavailable",
    );
    await run(id);
    expect(requests.map(({ init }) => (init.body as FormData).get("model"))).toEqual([
      "gpt-transcribe",
      "gpt-transcribe",
      "gpt-transcribe",
    ]);
    expect(store.listJobs(id)[0]).toMatchObject({
      status: "done",
      modelId: "openai:gpt-transcribe",
    });
  });

  test("windows learn which engines take models of the user's own", async () => {
    const { engines } = await service.transcriptionState();
    expect(
      engines.flatMap(({ id, customSpec }) =>
        customSpec ? [[id, customSpec.runnerRequired]] : [],
      ),
    ).toEqual([
      ["custom_local", true],
      ["whisper_cpp", false],
      ["parakeet", false],
    ]);
  });

  test("a quit puts the job back, and the next launch finishes it", async () => {
    let started = false;
    hear = (_wav, signal) =>
      new Promise((_resolve, reject) => {
        started = true;
        signal?.addEventListener("abort", () => reject(new CalAudioError("", "cancelled")));
      });
    const id = record();
    service.start();
    await until(() => started);
    await service.dispose();
    expect(store.listJobs(id)[0]).toMatchObject({ status: "queued", attempts: 0 });
    expect(audio(id)).toBe(true);
    hear = async () => "Done";
    await run(id);
    expect(store.listSegments(id)).toHaveLength(3);
  });

  test("a meeting deleted meanwhile stays deleted", async () => {
    let started = false;
    hear = (_wav, signal) =>
      new Promise((_resolve, reject) => {
        started = true;
        signal?.addEventListener("abort", () => reject(new CalAudioError("", "cancelled")));
      });
    const id = record();
    service.start();
    await until(() => started);
    service.forget(id);
    store.deleteMeeting(id);
    await until(() => !service.running());
    expect(db.all("SELECT * FROM local_meeting_segments")).toEqual([]);
    expect(db.all("SELECT * FROM local_meeting_jobs")).toEqual([]);
  });

  test("only a model that is ready can be chosen, and the choice is remembered", async () => {
    expect(await code(service.selectTranscriptionModel("whisper:tiny.en"))).toBe("model_missing");
    expect(await code(service.selectTranscriptionModel("deepgram:nova-3"))).toBe(
      "engine_unavailable",
    );
    expect(await code(service.selectTranscriptionModel("nobody"))).toBe("not_found");
    await service.setDeepgramKey(DEEPGRAM_KEY);
    const state = await service.selectTranscriptionModel("deepgram:nova-3");
    expect(state).toMatchObject({ selectedModelId: "deepgram:nova-3", deepgramConnected: true });
    expect(JSON.stringify(state)).not.toContain(DEEPGRAM_KEY);
    expect(makeService().selectedModelId()).toBe("deepgram:nova-3");
  });

  test("audio recorded for this Mac is never uploaded by a later choice", async () => {
    const id = record();
    await service.setDeepgramKey(DEEPGRAM_KEY);
    await service.selectTranscriptionModel("deepgram:nova-3");
    const upload = record();
    // And one waiting to be uploaded stays here once the user goes back.
    await service.selectTranscriptionModel("apple:system");
    await run(id);
    await idle(upload);
    expect(requests).toEqual([]);
    expect(store.listSegments(upload)).toHaveLength(3);
  });

  test("a recording's model is settled as it starts, and only ever moves to this Mac", async () => {
    await service.setDeepgramKey(DEEPGRAM_KEY);
    await service.selectTranscriptionModel("deepgram:nova-3");
    expect(service.modelAtEnd("apple:system")).toBe("apple:system");
    expect(service.modelAtEnd("deepgram:nova-3")).toBe("deepgram:nova-3");
    await service.selectTranscriptionModel("apple:system");
    expect(service.modelAtEnd("deepgram:nova-3")).toBe("apple:system");
    expect(service.modelAtEnd("whisper:base.en")).toBe("whisper:base.en");
  });

  test("a recording queued without a model is never uploaded", async () => {
    await service.setDeepgramKey(DEEPGRAM_KEY);
    await service.selectTranscriptionModel("deepgram:nova-3");
    const id = record();
    db.run("UPDATE local_meeting_jobs SET model_id = NULL");
    await run(id);
    expect(requests).toEqual([]);
    expect(store.listJobs(id)[0]).toMatchObject({ status: "done", modelId: "apple:system" });
    expect(states.some((state) => state.activeJob?.modelId === "deepgram:nova-3")).toBe(false);
  });

  test("migrating a v2 database resets pending cloud jobs to local", async () => {
    const legacyDb = openDatabase(":memory:");
    legacyDb.run(`CREATE TABLE local_meetings (
      id TEXT PRIMARY KEY,
      event_external_id TEXT,
      event_item_id TEXT,
      event_occurrence_date TEXT,
      title TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      target_kind TEXT NOT NULL,
      target_app_name TEXT,
      target_bundle_id TEXT,
      audio_dir TEXT,
      personal_notes TEXT NOT NULL DEFAULT '',
      error_message TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`);
    legacyDb.run(`CREATE TABLE local_meeting_jobs (
      id TEXT PRIMARY KEY,
      meeting_id TEXT NOT NULL REFERENCES local_meetings(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      next_run_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      model_id TEXT
    )`);
    legacyDb.run(`CREATE TABLE local_meeting_notes (
      id TEXT PRIMARY KEY,
      meeting_id TEXT NOT NULL REFERENCES local_meetings(id) ON DELETE CASCADE,
      template_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      markdown TEXT NOT NULL,
      structured_json TEXT NOT NULL,
      synced_note_uuid TEXT,
      created_at INTEGER NOT NULL
    )`);
    legacyDb.run(`CREATE TABLE local_meeting_proposals (
      id TEXT PRIMARY KEY,
      meeting_id TEXT NOT NULL REFERENCES local_meetings(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      evidence_segment_ids TEXT NOT NULL,
      status TEXT NOT NULL,
      applied_proposal_id TEXT
    )`);
    legacyDb.run("PRAGMA user_version = 2");
    for (const [id, status] of [
      ["v2-queued", "queued"],
      ["v2-running", "running"],
    ] as const) {
      legacyDb.run(
        `INSERT INTO local_meetings (id, title, started_at, status, target_kind, created_at, updated_at)
         VALUES (?, ?, ?, 'transcribing', 'microphone', ?, ?)`,
        [id, id, START, START, START],
      );
      legacyDb.run(
        `INSERT INTO local_meeting_jobs (id, meeting_id, kind, status, next_run_at, created_at, updated_at, model_id)
         VALUES (?, ?, 'transcribe', ?, ?, ?, ?, 'deepgram:nova-3')`,
        [`job-${id}`, id, status, START, START, START],
      );
    }
    const migrated = createMeetingStore(legacyDb, () => clock);
    expect(migrated.listJobs("v2-queued")[0]).toMatchObject({
      status: "queued",
      modelId: undefined,
    });
    expect(migrated.listJobs("v2-running")[0]).toMatchObject({
      status: "queued",
      modelId: undefined,
    });
  });

  test("deleting the chosen model goes back to the default one", async () => {
    const { models } = await service.transcriptionState();
    const sizeBytes = models.find(({ id }) => id === "whisper:tiny.en")?.sizeBytes;
    const weights = join(dataDir, "models", "stt", "ggml-tiny.en.bin");
    writeFileSync(weights, "");
    truncateSync(weights, sizeBytes);
    program("whisper-cli");
    await service.selectTranscriptionModel("whisper:tiny.en");
    expect((await service.deleteModel("whisper:tiny.en")).selectedModelId).toBe("apple:system");
    expect(existsSync(weights)).toBe(false);
    expect(makeService().selectedModelId()).toBe("apple:system");
  });

  test("shows progress again when started after a quit that didn't happen", async () => {
    // Leaves news of the download's progress waiting as it stops.
    const download = code(service.downloadModel("whisper:tiny.en"));
    await service.dispose();
    await download;
    await Bun.sleep(250);
    service.start();
    let release: () => void = () => undefined;
    hear = () => new Promise((resolve) => (release = () => resolve("Hi")));
    states = [];
    const id = record();
    service.wake();
    await until(() => states.some((state) => state.activeJob?.meetingId === id));
    hear = async () => "Hi";
    release();
    await idle(id);
  });

  test("a manifest that is a link is damaged, and one that isn't there is gone", async () => {
    const id = record();
    const manifest = join(recordingsDir, id, "manifest.json");
    const read = () => {
      try {
        readAudioSegments(recordingsDir, id);
      } catch (error) {
        return error instanceof MeetingsError ? error.code : String(error);
      }
    };
    expect(read()).toBeUndefined();
    renameSync(manifest, join(base, "manifest.json"));
    expect(read()).toBe("audio_missing");
    symlinkSync(join(base, "manifest.json"), manifest);
    expect(read()).toBe("audio_damaged");
  });

  test("the chosen cloud model gets every file", async () => {
    await service.setDeepgramKey(DEEPGRAM_KEY);
    await service.selectTranscriptionModel("deepgram:nova-3");
    const id = record();
    await run(id);
    expect(requests).toHaveLength(3);
    expect(store.listSegments(id).map(({ text }) => text)).toEqual(["Cloud", "Cloud", "Cloud"]);
  });

  test("the Deepgram key is encrypted, or not kept at all", async () => {
    await service.setDeepgramKey(DEEPGRAM_KEY);
    const file = join(dataDir, "stt-vault.json");
    expect(readFileSync(file, "utf8")).not.toContain(DEEPGRAM_KEY);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect((await service.setDeepgramKey(null)).deepgramConnected).toBe(false);
    const locked = makeService({ available: () => false });
    expect(await code(locked.setDeepgramKey(DEEPGRAM_KEY))).toBe("vault_unavailable");
    expect(readFileSync(file, "utf8")).toBe("{}");
  });

  test("OpenAI needs the user's own API key: a ChatGPT plan's sign-in is refused", async () => {
    const vault = createVault(join(dataDir, "ai-vault.json"), crypto);
    const token = "eyJhbGciOiJSUzI1NiJ9.plan-token.signature";
    vault.set(
      "plan",
      JSON.stringify({ provider: "chatgpt", authKind: "chatgpt_plan", accessToken: token }),
    );
    // A connection made to look like an API key, over a plan's secret.
    vault.set(
      "forged",
      JSON.stringify({ provider: "openai", authKind: "chatgpt_plan", apiKey: token }),
    );
    const connection = (id: string, provider: string, authKind: string) => ({
      id,
      provider,
      authKind,
      label: id,
      status: "ready",
      modelCount: 0,
      createdAt: 1,
    });
    const using = async (...connections: object[]) => {
      writeFileSync(
        join(dataDir, "ai-state.json"),
        JSON.stringify({ version: 1, preferences: { enabled: true }, connections }),
      );
      ai = makeAi();
      expect(ai.state().connections).toHaveLength(connections.length);
      service = makeService();
      return code(service.selectTranscriptionModel("openai:whisper-1"));
    };
    expect(await using(connection("plan", "chatgpt", "chatgpt_plan"))).toBe("engine_unavailable");
    expect(() => ai.openAiApiKey()).toThrow("OpenAI API key");

    await using(connection("forged", "openai", "api_key"));
    expect(() => ai.openAiApiKey()).toThrow("another provider");
    const id = record(WAVS, "openai:whisper-1");
    await run(id);
    expect(jobs(id)[0]).toBe("transcribe failed");
    expect(requests).toEqual([]);

    await using();
    ai.setEnabled(true);
    await ai.connectApiKey({ provider: "openai", apiKey: OPENAI_KEY });
    expect(ai.openAiApiKey()).toBe(OPENAI_KEY);
    await service.selectTranscriptionModel("openai:whisper-1");
    // Turning AI off stops this too.
    ai.setEnabled(false);
    expect(() => ai.openAiApiKey()).toThrow("AI in Cal is off");
    expect(await code(service.selectTranscriptionModel("openai:whisper-1"))).toBe(
      "engine_unavailable",
    );
  });
});

test("a database from before models were kept with jobs is brought up to date", () => {
  const db = openDatabase(":memory:");
  createMeetingStore(db);
  db.run("ALTER TABLE local_meeting_jobs DROP COLUMN options_json");
  db.run("ALTER TABLE local_meeting_jobs DROP COLUMN model_id");
  db.run("ALTER TABLE local_meetings DROP COLUMN original_model_id");
  for (const table of ["local_meetings", "local_meeting_notes", "local_meeting_proposals"])
    db.run(`ALTER TABLE ${table} DROP COLUMN transcript_revision`);
  db.run("PRAGMA user_version = 1");
  const store = createMeetingStore(db);
  const { id } = store.createMeeting({
    title: "Old",
    startedAt: 1,
    status: "recorded",
    targetKind: "microphone",
  });
  expect(store.enqueueTranscription(id, "apple:system")?.modelId).toBe("apple:system");
  expect(db.all("PRAGMA user_version")).toEqual([{ user_version: 5 }]);
});

test("a database from before consent and revisions were kept agrees to no uploads", () => {
  const db = openDatabase(":memory:");
  const { id } = createMeetingStore(db).createMeeting({
    title: "Old",
    startedAt: 1,
    status: "recorded",
    targetKind: "microphone",
  });
  db.run("ALTER TABLE local_meeting_jobs DROP COLUMN options_json");
  db.run("ALTER TABLE local_meetings DROP COLUMN original_model_id");
  for (const table of ["local_meetings", "local_meeting_notes", "local_meeting_proposals"])
    db.run(`ALTER TABLE ${table} DROP COLUMN transcript_revision`);
  db.run("PRAGMA user_version = 2");
  const store = createMeetingStore(db);
  expect(store.getMeeting(id)).toMatchObject({ title: "Old", transcriptRevision: 0 });
  expect(store.getMeeting(id)?.originalModelId).toBeUndefined();
  store.replaceSegments(id, []);
  expect(store.getMeeting(id)?.transcriptRevision).toBe(1);
});
