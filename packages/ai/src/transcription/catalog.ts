import { z } from "zod";
import type { TranscriptChunk, TranscriptionModelDescriptor } from "./types";

// The model a fresh install uses.
export const DEFAULT_TRANSCRIPTION_MODEL = "apple:system";

/*
 * Downloads name a commit, so what is behind the URL never changes. The checksums are the
 * SHA-256s Hugging Face publishes for those files (their Git LFS ids), and the sizes are exact.
 */
const WHISPER_FILES =
  "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1";
const PARAKEET_FILES =
  "https://huggingface.co/ggml-org/parakeet-GGUF/resolve/35156454d1a39de06863303dd209fd2bed6ee079";

const MULTILINGUAL = ["multilingual"];
const ENGLISH = ["en"];
// As each model's own list has them. The first of two for one language is used for its plain tag.
const COHERE = "en fr de it es pt el nl pl zh ja ko vi ar".split(" ");
const PARAKEET = "en bg hr cs da nl et fi fr de el hu it lv lt mt pl pt ro ru sk sl es sv uk".split(
  " ",
);
const QWEN =
  "en zh yue ar de fr es pt id it ko ru th vi ja tr hi ms nl sv da fi pl cs fil fa el ro hu mk".split(
    " ",
  );
const NEMOTRON =
  "en-US en-GB es-ES es-US fr-FR fr-CA it-IT pt-BR pt-PT nl-NL de-DE tr-TR ru-RU ar-AR hi-IN ja-JP ko-KR vi-VN uk-UA pl-PL sv-SE cs-CZ nb-NO da-DK bg-BG fi-FI hr-HR sk-SK zh-CN hu-HU ro-RO et-EE".split(
    " ",
  );

// A model the engine that comes with Cal runs (transcribe.cpp), from that project's own files.
const gguf = (
  family: TranscriptionModelDescriptor["family"],
  name: string,
  precision: string,
  {
    commit,
    sha256,
    ...rest
  }: { commit: string; sha256: string } & Pick<
    TranscriptionModelDescriptor,
    | "displayName"
    | "languages"
    | "sizeBytes"
    | "ramMb"
    | "speedTier"
    | "description"
    | "needsLanguage"
  >,
): TranscriptionModelDescriptor => {
  const filename = `${name}-${precision}.gguf`;
  return {
    id: `gguf:${name.toLowerCase()}`,
    engineId: "transcribe_cpp",
    family,
    supportsStreaming: false,
    local: true,
    download: {
      url: `https://huggingface.co/handy-computer/${name}-gguf/resolve/${commit}/${filename}`,
      sha256,
      filename,
    },
    ...rest,
  };
};

// For whisper-cli, which users install themselves.
const whisper = (
  size: string,
  displayName: string,
  sha256: string,
  rest: Pick<TranscriptionModelDescriptor, "sizeBytes" | "ramMb" | "speedTier" | "description">,
): TranscriptionModelDescriptor => ({
  id: `whisper:${size}`,
  engineId: "whisper_cpp",
  family: "whisper",
  legacy: true,
  displayName: `${displayName}, for whisper-cli`,
  languages: size.endsWith(".en") ? ["en"] : MULTILINGUAL,
  supportsStreaming: false,
  local: true,
  download: {
    url: `${WHISPER_FILES}/ggml-${size}.bin`,
    sha256,
    filename: `ggml-${size}.bin`,
  },
  ...rest,
});

const cloud = (
  engineId: string,
  id: string,
  displayName: string,
  rest: Pick<TranscriptionModelDescriptor, "speedTier" | "description" | "retires">,
): TranscriptionModelDescriptor => ({
  id,
  engineId,
  family: "cloud",
  displayName,
  languages: MULTILINGUAL,
  supportsStreaming: false,
  local: false,
  ...rest,
});

// OpenAI's older models all go on the same day (developers.openai.com/api/docs/deprecations).
const RETIRES = { on: "2027-02-26", replacedBy: "openai:gpt-transcribe" };

export const BUILTIN_TRANSCRIPTION_MODELS: readonly TranscriptionModelDescriptor[] = [
  {
    id: DEFAULT_TRANSCRIPTION_MODEL,
    engineId: "apple_speech",
    family: "apple",
    displayName: "Apple Speech",
    description: "Built into macOS 26 and later, which looks after its language files",
    languages: MULTILINGUAL,
    sizeBytes: 0,
    speedTier: "fast",
    supportsStreaming: true,
    local: true,
  },
  gguf("cohere", "cohere-transcribe-2.0", "Q8_0", {
    commit: "c5ee570b152bafdede71a08da15a10526d889209",
    sha256: "5541edf296d1c2eac72aa299d653ad750dc1161c8986e1a3df560c3f1507d9ca",
    sizeBytes: 2_352_361_856,
    ramMb: 2570,
    displayName: "Cohere Transcribe 2",
    languages: COHERE,
    speedTier: "accurate",
  }),
  gguf("cohere", "cohere-transcribe-2.0-nano", "Q8_0", {
    commit: "e964315c3683c5c767418452ccce0819f455ac11",
    sha256: "2afb16bce03e75f2c25aefc3dbc0eaba8734a98a6ddb3bba50147d6b6fcbcd89",
    sizeBytes: 527_797_280,
    ramMb: 710,
    displayName: "Cohere Transcribe 2 Nano",
    languages: COHERE,
    speedTier: "fast",
  }),
  gguf("cohere", "cohere-transcribe-03-2026", "Q4_K_M", {
    commit: "7353b6040bdc1be9e5a3823d99d5fe12afe88264",
    sha256: "0ea56826d8bd5d74b7143a4a04e022dc1bb75452cfae49d98b6acb0c1d16a1fb",
    sizeBytes: 1_558_162_944,
    ramMb: 1720,
    displayName: "Cohere Transcribe",
    languages: COHERE,
    speedTier: "balanced",
    description: "Older model. Times are to the nearest 30 seconds.",
    needsLanguage: true,
  }),
  gguf("whisper", "whisper-large-v3-turbo", "Q8_0", {
    commit: "18ada752005f5fddef499256f9a458d0b37a203a",
    sha256: "257aa7ec9121c22c167d5e2c49e3e76b4ba0e6e27ebc13074eba0a80f8190220",
    sizeBytes: 886_381_728,
    ramMb: 1040,
    displayName: "Whisper Large v3 Turbo",
    languages: MULTILINGUAL,
    speedTier: "balanced",
  }),
  gguf("whisper", "whisper-large-v3", "Q8_0", {
    commit: "274ad1d1cf680b7ee53cc70f78461394cd3a344b",
    sha256: "2fa1a5f179f8a511a53e2108db270aa4af3ce08cd976af4180e2854666bb4ba3",
    sizeBytes: 1_668_741_440,
    ramMb: 2090,
    displayName: "Whisper Large v3",
    languages: MULTILINGUAL,
    speedTier: "accurate",
  }),
  gguf("whisper", "whisper-medium", "Q8_0", {
    commit: "60cfb00405a9a5bb85ee347ef93b68df7a311dc5",
    sha256: "09e6a65e7de377aa5b10bae24608bc6f8ca2ed04b3993ef10d4a02bcd9a82adf",
    sizeBytes: 831_538_144,
    ramMb: 1120,
    displayName: "Whisper Medium",
    languages: MULTILINGUAL,
    speedTier: "accurate",
  }),
  gguf("whisper", "whisper-small", "Q8_0", {
    commit: "4afdc7942ecf1997f359deae48a63506b062eac4",
    sha256: "9b9c8811bbcc82a7766f0fb0925614bdacb0923b2cc630daeac17108b655b860",
    sizeBytes: 269_751_136,
    ramMb: 450,
    displayName: "Whisper Small",
    languages: MULTILINGUAL,
    speedTier: "balanced",
  }),
  gguf("whisper", "whisper-small.en", "Q8_0", {
    commit: "ab86448a84fcc15a96a9a2216d93a8dac8427da3",
    sha256: "9614e6b7fda2d26018e4f268aece8ca25a83296ea0b534169a585b740bfd71ef",
    sizeBytes: 269_674_144,
    ramMb: 430,
    displayName: "Whisper Small (English)",
    languages: ENGLISH,
    speedTier: "balanced",
  }),
  gguf("whisper", "whisper-base.en", "Q8_0", {
    commit: "0dd374130837de419035c77d76440aad61ca135c",
    sha256: "3b46ca40bccbf7609c68d88a36d96077a04ca7c87f2060ede06f129fac3e7652",
    sizeBytes: 84_886_208,
    ramMb: 200,
    displayName: "Whisper Base (English)",
    languages: ENGLISH,
    speedTier: "fast",
  }),
  gguf("whisper", "whisper-tiny.en", "Q8_0", {
    commit: "9dd46e00ef0577e354e658c07b3ac5580e9cd211",
    sha256: "e8c9b73c06344307d8b346e07fbe93dd88d894627854bcff31523f1ce44394fa",
    sizeBytes: 45_904_544,
    ramMb: 150,
    displayName: "Whisper Tiny (English)",
    languages: ENGLISH,
    speedTier: "fast",
    description: "Rough but quick",
  }),
  gguf("parakeet", "parakeet-ultra", "Q8_0", {
    commit: "a1539be1b849ea7463b88343e5277b373d0c4ea9",
    sha256: "007a59761e9258779f189df396b50d12b83bb5b79e66df4b955c230d2f2a0a59",
    sizeBytes: 740_363_168,
    ramMb: 950,
    displayName: "Parakeet Ultra",
    languages: PARAKEET,
    speedTier: "fast",
  }),
  gguf("parakeet", "parakeet-tdt-0.6b-v3", "Q8_0", {
    commit: "d8d8c32cb2017c57e5307767343e97870f8a7f53",
    sha256: "5859f77944efcd8eafa23a6350731960b2b55b2203df51f319665c807d802cc7",
    sizeBytes: 739_508_576,
    ramMb: 950,
    displayName: "Parakeet TDT 0.6B v3",
    languages: PARAKEET,
    speedTier: "fast",
  }),
  gguf("parakeet", "parakeet-tdt-0.6b-v2", "Q8_0", {
    commit: "58239cf6d0ecb0af921e7936c1e5e0a8dba91dbb",
    sha256: "f0d0e99cebb6d3b83f1f7069b82b5d3c2e39a54545b0da039cb4bafd9c4e5caa",
    sizeBytes: 729_574_912,
    ramMb: 880,
    displayName: "Parakeet TDT 0.6B v2",
    languages: ENGLISH,
    speedTier: "fast",
  }),
  gguf("qwen", "Qwen3-ASR-1.7B", "Q8_0", {
    commit: "0e0a596e3959c3f3f2ab7d443a5b6f0f4a4bba6f",
    sha256: "9a0d81792dfea2d5f278b8a63deb3ea6e02139ce42c2301f32ea19c4f77526b7",
    sizeBytes: 2_185_030_624,
    ramMb: 2550,
    displayName: "Qwen3-ASR 1.7B",
    languages: QWEN,
    speedTier: "accurate",
    description: "Times are to the nearest 30 seconds",
  }),
  gguf("qwen", "Qwen3-ASR-0.6B", "Q8_0", {
    commit: "7e7c69a577fa2725dfedbe34b5e999336e30a19b",
    sha256: "f081b2d5e23bd669d92cc331d722a8a0681943b8e6f34b48996fd5c319b5acd8",
    sizeBytes: 850_423_456,
    ramMb: 1210,
    displayName: "Qwen3-ASR 0.6B",
    languages: QWEN,
    speedTier: "fast",
    description: "Times are to the nearest 30 seconds",
  }),
  gguf("moonshine", "moonshine-base", "Q8_0", {
    commit: "124f8cf8d3c1c56ad0f6ebc44aaafc0622e62d97",
    sha256: "7f0027dfd857d310b63a85ef57cadf183da712cc374f85a648f8bc18aaa2efc8",
    sizeBytes: 77_476_480,
    ramMb: 220,
    displayName: "Moonshine Base",
    languages: ENGLISH,
    speedTier: "fast",
    description: "Times are to the nearest 30 seconds",
  }),
  gguf("moonshine", "moonshine-tiny", "Q8_0", {
    commit: "c71a93b8f1cb2b7f7336f31bb54bc96960c16f41",
    sha256: "2fd348d7b38f97d309cc3ec6848f3f57f537b80244950f07d2637e463f95a3a1",
    sizeBytes: 35_466_912,
    ramMb: 140,
    displayName: "Moonshine Tiny",
    languages: ENGLISH,
    speedTier: "fast",
    description: "Rough but quick. Times are to the nearest 30 seconds.",
  }),
  gguf("nemotron", "nemotron-3.5-asr-streaming-0.6b", "Q8_0", {
    commit: "53ce288f69326b415aeef030cfcb02a08a8096dd",
    sha256: "b94545b313b3223fda7b2857a52681da813935c2127643d1e9ff0c23d988089c",
    sizeBytes: 751_094_240,
    ramMb: 1000,
    displayName: "Nemotron 3.5 ASR 0.6B",
    languages: NEMOTRON,
    speedTier: "fast",
  }),
  whisper(
    "tiny.en",
    "Whisper Tiny (English)",
    "921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f",
    { sizeBytes: 77_704_715, ramMb: 273, speedTier: "fast", description: "Rough but quick" },
  ),
  whisper(
    "base.en",
    "Whisper Base (English)",
    "a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002",
    { sizeBytes: 147_964_211, ramMb: 388, speedTier: "fast" },
  ),
  whisper(
    "small.en",
    "Whisper Small (English)",
    "c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d",
    { sizeBytes: 487_614_201, ramMb: 852, speedTier: "balanced" },
  ),
  whisper(
    "small",
    "Whisper Small",
    "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b",
    { sizeBytes: 487_601_967, ramMb: 852, speedTier: "balanced" },
  ),
  whisper(
    "medium",
    "Whisper Medium",
    "6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208",
    { sizeBytes: 1_533_763_059, ramMb: 2100, speedTier: "accurate" },
  ),
  whisper(
    "large-v3-turbo-q5_0",
    "Whisper Large v3 Turbo (compact)",
    "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
    {
      sizeBytes: 574_041_195,
      ramMb: 1000,
      speedTier: "balanced",
      description: "Close to the full Turbo at a third of its size",
    },
  ),
  whisper(
    "large-v3-turbo",
    "Whisper Large v3 Turbo",
    "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69",
    { sizeBytes: 1_624_555_275, ramMb: 2300, speedTier: "accurate" },
  ),
  {
    id: "parakeet:tdt-0.6b-v3",
    engineId: "parakeet",
    family: "parakeet",
    legacy: true,
    displayName: "Parakeet TDT 0.6B v3, for parakeet-cli",
    description: "25 European languages, quick on Apple silicon",
    languages: MULTILINGUAL,
    sizeBytes: 668_757_119,
    ramMb: 900,
    speedTier: "fast",
    supportsStreaming: false,
    local: true,
    download: {
      url: `${PARAKEET_FILES}/ggml-parakeet-tdt-0.6b-v3-q8_0.bin`,
      sha256: "4d64e9e96c2792186d072fde0034df0ad670cf680a2f53069052ead827fd600e",
      filename: "ggml-parakeet-tdt-0.6b-v3-q8_0.bin",
    },
  },
  // The API gives the GPT models no times within a file.
  cloud("openai_audio", "openai:gpt-transcribe", "OpenAI GPT Transcribe", {
    speedTier: "accurate",
    description: "Times are to the nearest 30 seconds",
  }),
  cloud("openai_audio", "openai:gpt-4o-transcribe", "OpenAI GPT-4o Transcribe", {
    speedTier: "accurate",
    description: "Older model. OpenAI turns it off on February 26, 2027.",
    retires: RETIRES,
  }),
  cloud("openai_audio", "openai:gpt-4o-mini-transcribe", "OpenAI GPT-4o mini Transcribe", {
    speedTier: "fast",
    description: "Older model. OpenAI turns it off on February 26, 2027.",
    retires: RETIRES,
  }),
  cloud("openai_audio", "openai:whisper-1", "OpenAI Whisper", {
    speedTier: "balanced",
    description: "Older model, with exact times. OpenAI turns it off on February 26, 2027.",
    retires: RETIRES,
  }),
  cloud("deepgram", "deepgram:nova-3", "Deepgram Nova-3", {
    speedTier: "fast",
    description: "English, unless you choose another spoken language below",
  }),
  cloud("xai", "xai:grok-voice-transcribe-2.0", "Grok Voice Transcribe 2.0", {
    speedTier: "balanced",
  }),
  cloud("groq", "groq:whisper-large-v3-turbo", "Groq Whisper Large v3 Turbo", {
    speedTier: "fast",
  }),
  cloud("groq", "groq:whisper-large-v3", "Groq Whisper Large v3", { speedTier: "accurate" }),
  cloud("elevenlabs", "elevenlabs:scribe_v3", "ElevenLabs Scribe v3", { speedTier: "accurate" }),
  cloud("elevenlabs", "elevenlabs:scribe_v2", "ElevenLabs Scribe v2", { speedTier: "accurate" }),
  cloud("assemblyai", "assemblyai:universal-3-6-pro", "AssemblyAI Universal 3.6 Pro", {
    speedTier: "accurate",
    description: "AssemblyAI may train on your audio unless you opt out in your account",
  }),
];

/**
 * One transcript from both tracks, in the order things were said. Speech that starts and
 * ends together goes to "you" first, so the order never depends on which track came first.
 */
export function mergeTranscriptTracks(
  you: readonly TranscriptChunk[],
  remote: readonly TranscriptChunk[],
): TranscriptChunk[] {
  const rank = (chunk: TranscriptChunk) => (chunk.speaker === "you" ? 0 : 1);
  return [...you, ...remote]
    .map((chunk) => ({
      ...chunk,
      text: chunk.text.trim(),
      endMs: Math.max(chunk.startMs, chunk.endMs),
    }))
    .filter((chunk) => chunk.text !== "")
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || rank(a) - rank(b));
}

// A path spelled out in full. Whether anything is there is for the device to check.
const absolutePath = (what: string) =>
  z
    .string()
    .trim()
    .max(4096, `The ${what} is too long.`)
    .refine(
      (path) =>
        path.startsWith("/") &&
        !path.includes("\0") &&
        !path.split("/").some((part) => part === "." || part === ".."),
      `The ${what} must be a full path, like /Users/you/model.bin.`,
    );

// A code Intl can work with. The pattern alone lets through tags it throws on, like en-foo,
// and Intl alone lets through words, like "english".
function isLanguage(tag: string) {
  if (tag === "multilingual") return true;
  if (!/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/.test(tag)) return false;
  try {
    return Intl.getCanonicalLocales(tag).length === 1;
  } catch {
    return false;
  }
}

// A model already on this Mac, as the user describes it. The messages are for them. Which of
// the paths its engine needs is for that engine's `customSpec` to say.
export const customModelInputSchema = z.strictObject({
  displayName: z.string().trim().min(1, "Give the model a name.").max(100, "Use a shorter name."),
  // Which engine runs it; "custom_local" for a program of the user's own.
  engineId: z.string().min(1).max(100),
  weightsPath: absolutePath("model weights path").optional(),
  runnerPath: absolutePath("engine path").optional(),
  languages: z
    .array(z.string().trim().refine(isLanguage, "Write languages as codes, like en or pt-BR."))
    .min(1, "Add at least one language.")
    .max(100),
  speedTier: z.enum(["fast", "balanced", "accurate"]),
  description: z.string().trim().max(500, "Use a shorter description.").optional(),
});

export type CustomModelInput = z.infer<typeof customModelInputSchema>;
