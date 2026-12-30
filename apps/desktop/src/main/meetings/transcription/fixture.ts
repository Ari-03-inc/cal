import {
  type CustomModelInput,
  DEFAULT_TRANSCRIPTION_MODEL,
  TranscriptionEngineRegistry,
} from "@cal/ai";
import type { TranscriptionState } from "../../../shared/meetings";
import { MeetingsError } from "../errors";
import { createTranscriptionEngines } from "./engines";
import { modelStatus, type TranscriptionService } from "./index";

/*
 * Transcription for fixture launches: the real list of models, with Apple Speech and one
 * of Cohere's ready to use. Nothing is downloaded, run, uploaded or saved.
 */
export function createFixtureTranscription(
  onChange: (state: TranscriptionState) => void,
): TranscriptionService {
  const registry = new TranscriptionEngineRegistry();
  // For what they say of themselves: none is ever asked to run.
  const nothing = () => {
    throw new MeetingsError("offline", "Fixture launches are offline.");
  };
  for (const engine of createTranscriptionEngines(
    {
      audio: { appleSpeechStatus: nothing, transcribeApple: nothing },
      models: { files: () => undefined },
      transcribeCpp: "",
      apiKey: nothing,
      keyAvailability: () => ({ available: false }),
    },
    () => null,
  ))
    registry.registerEngine(engine);
  const installed = new Set(["gguf:cohere-transcribe-2.0-nano"]);
  let added = 0;
  let prefs = {
    selectedModelId: DEFAULT_TRANSCRIPTION_MODEL,
    autoDeleteAudio: true,
    locale: null as string | null,
  };
  const state = (): TranscriptionState => ({
    ...prefs,
    engines: registry.describeEngines(),
    models: registry
      .listModels()
      .filter(({ legacy }) => !legacy)
      .map((model) => {
        const here = model.download === undefined || installed.has(model.id);
        return modelStatus(model, {
          installed: here,
          downloading: false,
          paused: false,
          available: here && model.local,
          ...(!model.local && { availabilityReason: "Fixture launches are offline." }),
        });
      }),
    failed: [],
    cleanupFailed: [],
    connectedEngines: [],
  });
  const changed = async () => {
    onChange(state());
    return state();
  };
  const offline = async (): Promise<never> => {
    throw new MeetingsError("offline", "Fixture launches are offline.");
  };
  return {
    transcriptionState: async () => state(),
    selectTranscriptionModel: async (selectedModelId) => {
      if (!state().models.find(({ id }) => id === selectedModelId)?.available)
        throw new MeetingsError("engine_unavailable", "That model isn't ready to use.");
      prefs = { ...prefs, selectedModelId };
      return changed();
    },
    downloadModel: offline,
    pauseDownload: changed,
    cancelDownload: changed,
    deleteModel: async (id) => {
      installed.delete(id);
      if (prefs.selectedModelId === id)
        prefs = { ...prefs, selectedModelId: DEFAULT_TRANSCRIPTION_MODEL };
      return changed();
    },
    registerCustomModel: async ({
      weightsPath: _weights,
      runnerPath,
      ...model
    }: CustomModelInput) => {
      registry.registerModel({
        ...model,
        id: `custom:${++added}`,
        family: "custom",
        supportsStreaming: false,
        local: true,
        custom: true,
        ...(runnerPath !== undefined && { customRunner: true }),
      });
      return changed();
    },
    removeCustomModel: async (id) => {
      registry.unregisterModel(id);
      if (prefs.selectedModelId === id)
        prefs = { ...prefs, selectedModelId: DEFAULT_TRANSCRIPTION_MODEL };
      return changed();
    },
    setTranscriptionKey: offline,
    retryTranscription: offline,
    retryCleanup: offline,
    setTranscriptionPrefs: async (patch) => {
      prefs = { ...prefs, ...patch };
      return changed();
    },
    selectedModelId: () => prefs.selectedModelId,
    modelAtEnd: (modelId) => modelId,
    start: () => undefined,
    wake: () => undefined,
    forget: () => undefined,
    aiChanged: () => undefined,
    running: () => false,
    dispose: async () => undefined,
  };
}
