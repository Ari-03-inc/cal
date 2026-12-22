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

const whisper = (
  size: string,
  displayName: string,
  sha256: string,
  rest: Pick<TranscriptionModelDescriptor, "sizeBytes" | "ramMb" | "speedTier" | "description">,
): TranscriptionModelDescriptor => ({
  id: `whisper:${size}`,
  engineId: "whisper_cpp",
  family: "whisper",
  displayName,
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
  engineId: "openai_audio" | "deepgram",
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
  requiresCloudAuth: engineId === "deepgram" ? "deepgram_api_key" : "openai_api_key",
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
    displayName: "NVIDIA Parakeet TDT 0.6B v3",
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
