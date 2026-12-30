/*
 * Speech-to-text as Cal sees it: engines that turn a WAV file into text, and the models
 * they run. Both are open sets named by plain strings, so a new engine or model is
 * registered, never added to a union.
 */

export type TranscriptionEngineId = string;

export interface TranscriptionModelDescriptor {
  id: string;
  engineId: TranscriptionEngineId;
  // What it is listed under. Cloud models are listed by engine instead.
  family:
    | "apple"
    | "cohere"
    | "whisper"
    | "parakeet"
    | "qwen"
    | "moonshine"
    | "nemotron"
    | "custom"
    | "cloud";
  displayName: string;
  description?: string;
  // BCP 47 tags as the model itself takes them, or "multilingual" for one that takes most
  // languages.
  languages: readonly string[];
  // It can't tell which language it hears, so the user has to have chosen one.
  needsLanguage?: true;
  // The weights' exact size, for a model with a `download`.
  sizeBytes?: number;
  // Roughly what it takes to run.
  ramMb?: number;
  speedTier: "fast" | "balanced" | "accurate";
  supportsStreaming: boolean;
  // Whether the audio stays on this device. False means it is uploaded.
  local: boolean;
  // Added by the user, who can remove it again.
  custom?: boolean;
  // Run by a program the user supplied. It gets the audio, and Cal can't say what it does
  // with it, so `local` promises less for these.
  customRunner?: boolean;
  // When its provider turns it off (an ISO date), and the model of the same provider's that
  // stands in for it from then on.
  retires?: { on: string; replacedBy: string };
  // Where its weights come from. `sha256` is what the finished file must hash to, in lower
  // case hex, and `filename` is its plain name in the models directory.
  download?: { url: string; sha256: string; filename: string };
  // There is a better way to get it now, so it is offered only to those who already have it.
  legacy?: true;
}

export interface TranscriptChunk {
  // Whose track it was said on: the microphone's, or the call's.
  speaker: "you" | "remote";
  // On the recording's timeline.
  startMs: number;
  endMs: number;
  text: string;
  // 0 to 1, when the engine says.
  confidence?: number;
}

// One WAV file to transcribe.
export interface TranscriptionCall {
  model: TranscriptionModelDescriptor;
  // Checked by the caller: the engine opens it as it is.
  wavPath: string;
  speaker: TranscriptChunk["speaker"];
  // Where the file starts in its recording; added to every time in the result.
  startOffsetMs: number;
  durationMs: number;
  // A BCP 47 tag; the engine decides without one.
  locale?: string;
  signal?: AbortSignal;
}

export interface EngineAvailability {
  available: boolean;
  // Why not, in words for the user.
  reason?: string;
}

// What a model of the user's own must bring to run on an engine.
export interface CustomModelSpec {
  weightsRequired: boolean;
  // Without one, the engine's usual program runs the weights.
  runnerRequired: boolean;
  // How Cal will run it, in words for the user.
  hint: string;
}

// An engine as windows may know it.
export interface TranscriptionEngineInfo {
  id: TranscriptionEngineId;
  displayName: string;
  local: boolean;
  // Whose key pays for a service: one of its own that Settings > Meetings asks for, or the one
  // for that provider in Settings > AI. Set for every engine that uploads audio.
  keyFrom?: "own" | "openai" | "xai";
  // Set for an engine that takes models of the user's own.
  customSpec?: CustomModelSpec;
}

export interface TranscriptionEngine extends TranscriptionEngineInfo {
  // Whether it could run now; for `model`, when given, since models can bring their own runner.
  availability(model?: TranscriptionModelDescriptor): Promise<EngineAvailability>;
  transcribe(call: TranscriptionCall): Promise<TranscriptChunk[]>;
  // Transcribes a whole recording's files, all with the same model, language and signal, giving
  // each one's text in turn. For an engine that is slow to start, instead of `transcribe`.
  transcribeAll?(calls: readonly TranscriptionCall[]): AsyncIterable<TranscriptChunk[]>;
}
