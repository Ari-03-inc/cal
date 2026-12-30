import {
  AiError,
  type CustomModelInput,
  DEFAULT_TRANSCRIPTION_MODEL,
  type EngineAvailability,
  type FetchLike,
  type TranscriptionEngineInfo,
  TranscriptionEngineRegistry,
  type TranscriptionModelDescriptor,
} from "@cal/ai";
import type {
  MeetingsBridge,
  TranscriptionModelStatus,
  TranscriptionPrefs,
  TranscriptionState,
} from "../../../shared/meetings";
import type { AiService } from "../../ai";
import { readJsonFile, writeJsonFile } from "../../ai/files";
import { isObject } from "../../ai/input";
import type { Vault } from "../../ai/vault";
import { MeetingsError, TranscriptionError } from "../errors";
import { parseTranscriptionPrefs } from "../input";
import type { MeetingStore } from "../store";
import { createTranscriptionEngines, type EngineOptions } from "./engines";
import { createModelManager, type ModelManagerOptions } from "./models";
import { createTranscriptionWorker } from "./worker";

/*
 * Turning recordings into transcripts: which model does it, the models there are, and the
 * worker that runs them. Windows see `TranscriptionState`, which has no paths and no keys.
 */

// What windows may call, by the names MeetingsBridge gives them.
export type TranscriptionCalls = Pick<
  MeetingsBridge,
  | "transcriptionState"
  | "selectTranscriptionModel"
  | "downloadModel"
  | "pauseDownload"
  | "cancelDownload"
  | "deleteModel"
  | "registerCustomModel"
  | "removeCustomModel"
  | "setTranscriptionKey"
  | "retryTranscription"
  | "retryCleanup"
  | "setTranscriptionPrefs"
>;

export interface TranscriptionService extends TranscriptionCalls {
  // The model for a recording that starts now.
  selectedModelId(): string;
  // The model for a recording that ends now, having started with `modelId`.
  modelAtEnd(modelId: string): string;
  start(): void;
  wake(): void;
  // Stops using a meeting's audio, before it is deleted.
  forget(meetingId: string): void;
  // Checks again what can run if AI settings gained or lost a key that transcribes too.
  aiChanged(): void;
  // Whether a quit has a job to put back first.
  running(): boolean;
  dispose(): Promise<void>;
}

// Often enough for a progress bar.
const PROGRESS_MS = 200;

// The status of a model as windows get it: without where its weights come from.
export function modelStatus(
  { download, ...model }: TranscriptionModelDescriptor,
  now: Omit<TranscriptionModelStatus, keyof TranscriptionModelDescriptor | "downloadable">,
): TranscriptionModelStatus {
  return { ...model, downloadable: download !== undefined, ...now };
}

export function createTranscription({
  audio,
  store,
  recordingsDir,
  dataDir,
  prefsFile,
  vault,
  ai,
  now,
  onChange,
  onStored,
  onTranscribed,
  fetch,
  engines,
  downloads = {},
  uploadRetriesMs,
}: {
  audio: EngineOptions["audio"];
  store: MeetingStore;
  recordingsDir: string;
  dataDir: string;
  prefsFile: string;
  // Holds the keys Settings > Meetings asks for, by their engine, and nothing else.
  vault: Vault;
  ai: Pick<AiService, "audioKeyStatus" | "audioApiKey">;
  now(): number;
  onChange(state: TranscriptionState): void;
  // A stored meeting has changed.
  onStored(): void;
  // A meeting has a new transcript with something in it.
  onTranscribed?(meetingId: string): void;
  fetch?: FetchLike;
  engines: Pick<EngineOptions, "transcribeCpp"> &
    Partial<Pick<EngineOptions, "run" | "runLines" | "runners" | "searchDirs">>;
  // For tests, which have servers of their own.
  downloads?: Pick<ModelManagerOptions, "allowHost" | "lookup">;
  uploadRetriesMs?: readonly number[];
}): TranscriptionService {
  const registry = new TranscriptionEngineRegistry();
  let prefs = parseTranscriptionPrefs(readJsonFile(prefsFile), DEFAULT_TRANSCRIPTION_MODEL);
  const savePrefs = (patch: Partial<typeof prefs>) => {
    const next = { ...prefs, ...patch };
    writeJsonFile(prefsFile, next);
    prefs = next;
  };

  let progressTimer: NodeJS.Timeout | undefined;
  const progressed = () => {
    progressTimer ??= setTimeout(() => {
      progressTimer = undefined;
      publish();
    }, PROGRESS_MS).unref();
  };
  // Whose key it is is encrypted along with it, as in the AI vault.
  const ownKey = (engineId: string) => {
    const secret = vault.get(engineId);
    if (secret === undefined) return undefined;
    let saved: unknown;
    try {
      saved = JSON.parse(secret);
    } catch {
      // Damaged is as good as gone. The parser's own error would quote the secret.
    }
    return isObject(saved) && saved.provider === engineId && typeof saved.apiKey === "string"
      ? saved.apiKey
      : undefined;
  };
  // The engines that have the key they ask for.
  const connectedEngines = () =>
    registry.listEngines().flatMap(({ id, keyFrom }) => {
      try {
        return keyFrom === "own" && ownKey(id) !== undefined ? [id] : [];
      } catch {
        return [];
      }
    });

  // Errors from the vault and AI service, in terms of this one.
  const translated = <T>(work: () => T): T => {
    try {
      return work();
    } catch (error) {
      if (error instanceof AiError) throw new MeetingsError(error.code, error.message);
      throw error;
    }
  };

  const apiKey = ({ id, displayName, keyFrom }: TranscriptionEngineInfo) =>
    translated(() => {
      if (keyFrom === "openai" || keyFrom === "xai") return ai.audioApiKey(keyFrom);
      const key = ownKey(id);
      if (key === undefined)
        throw new TranscriptionError(
          "auth_missing",
          `Add your ${displayName} API key in Settings > Meetings.`,
        );
      return key;
    });
  const keyAvailability = ({
    id,
    displayName,
    keyFrom,
  }: TranscriptionEngineInfo): EngineAvailability => {
    if (keyFrom !== "openai" && keyFrom !== "xai")
      return translated(() => ownKey(id)) === undefined
        ? {
            available: false,
            reason: `Needs your own ${displayName} API key in Settings > Meetings.`,
          }
        : { available: true };
    switch (ai.audioKeyStatus(keyFrom)) {
      case "ready":
        return { available: true };
      case "disabled":
        return { available: false, reason: "Turn on AI in Settings > AI." };
      case "missing":
        return {
          available: false,
          reason:
            keyFrom === "openai"
              ? "Needs an OpenAI API key in Settings > AI. A ChatGPT plan can't be used."
              : "Needs an xAI API key in Settings > AI.",
        };
    }
  };

  for (const engine of createTranscriptionEngines(
    {
      audio,
      // Asked only once there is something to run, by when it is there.
      models: { files: (model) => models.files(model) },
      fetch,
      ...engines,
      apiKey,
      keyAvailability,
    },
    () => prefs.locale,
  ))
    registry.registerEngine(engine);
  // After the engines, which say what the user's own models need.
  const models = createModelManager({
    dataDir,
    registry,
    fetch,
    onProgress: progressed,
    ...downloads,
  });

  // The chosen model, or the one that took its place once its provider turned it off.
  const selectedModelId = () => registry.currentModelId(prefs.selectedModelId, now());

  // What each model's engine said when last asked, so progress can be shown without asking.
  let availability = new Map<string, EngineAvailability>();
  let connected: readonly string[] = [];
  const aiKeyStatuses = () => `${ai.audioKeyStatus("openai")} ${ai.audioKeyStatus("xai")}`;
  let aiKeys = aiKeyStatuses();
  let checks = 0;
  const check = (model: TranscriptionModelDescriptor): Promise<EngineAvailability> =>
    Promise.resolve(registry.getEngine(model.engineId))
      .then((engine) =>
        registry.currentModelId(model.id, now()) === model.id
          ? (engine?.availability(model) ?? { available: false })
          : { available: false, reason: "Its provider has turned this model off." },
      )
      .catch((error: unknown) => ({
        available: false,
        reason: error instanceof MeetingsError ? error.message : "Cal couldn't check this engine.",
      }));
  async function checkAll() {
    const number = ++checks;
    const checked = await Promise.all(
      registry.listModels().map(async (model) => [model.id, await check(model)] as const),
    );
    // A later check knows better.
    if (number !== checks) return;
    availability = new Map(checked);
    connected = connectedEngines();
  }

  const worker = createTranscriptionWorker({
    store,
    registry,
    recordingsDir,
    installed: models.installed,
    prefs: () => ({ ...prefs, selectedModelId: selectedModelId() }),
    now,
    uploadRetriesMs,
    onProgress: progressed,
    onStored: () => {
      publish();
      onStored();
    },
    onTranscribed,
  });

  const statusOf = (model: TranscriptionModelDescriptor) => {
    const installed = models.installed(model);
    const progress = models.progress(model.id);
    const { available, reason } = availability.get(model.id) ?? { available: false };
    return modelStatus(model, {
      installed,
      downloading: progress?.paused === false,
      paused: progress?.paused === true,
      ...(progress && {
        progress: { bytesReceived: progress.bytesReceived, totalBytes: progress.totalBytes },
      }),
      available: installed && available,
      ...(!available && reason !== undefined && { availabilityReason: reason }),
    });
  };
  // Whether to offer a model at all: one there is a better way to get now, only to those who
  // have it, or part of it.
  const offered = (model: TranscriptionModelDescriptor) =>
    !model.legacy ||
    model.id === prefs.selectedModelId ||
    models.installed(model) ||
    models.progress(model.id) !== undefined;
  // The engine a recording made for model `id` may be uploaded to: none unless that uploads.
  const uploadEngine = (id: string | undefined) => {
    const model = id === undefined ? undefined : registry.getModel(id);
    return model && !model.local ? model.engineId : undefined;
  };
  // The audio that should have been deleted; none while the user wants to keep it all.
  const undeleted = () =>
    prefs.autoDeleteAudio
      ? store
          .listFailed("cleanup_audio")
          .map(({ originalModelId: _model, ...recording }) => recording)
      : [];
  const state = (): TranscriptionState => {
    const activeJob = worker.active();
    return {
      ...prefs,
      selectedModelId: selectedModelId(),
      engines: registry.describeEngines(),
      models: registry.listModels().filter(offered).map(statusOf),
      ...(activeJob && { activeJob }),
      failed: store.listFailed("transcribe").map(({ originalModelId, ...failed }) => {
        const uploadsTo = uploadEngine(originalModelId);
        return { ...failed, ...(uploadsTo !== undefined && { uploadsTo }) };
      }),
      cleanupFailed: undeleted(),
      connectedEngines: connected,
    };
  };
  const publish = () => onChange(state());
  // After a change to what can run, or to the preferences.
  const changed = async () => {
    await checkAll();
    publish();
    return state();
  };

  const modelFor = (id: string) => {
    const model = registry.getModel(id);
    if (!model) throw new MeetingsError("not_found", "That model is no longer here.");
    return model;
  };
  // The model for trying a recording again when none is named: the one it was made for. Another
  // on this Mac takes over if that one is gone, or uploads and the user has since moved to
  // this Mac; never one that uploads.
  const retryModelId = (originalModelId: string | undefined) => {
    const selected = registry.getModel(selectedModelId());
    const here = selected?.local ? selected.id : DEFAULT_TRANSCRIPTION_MODEL;
    const original =
      originalModelId === undefined
        ? undefined
        : registry.getModel(registry.currentModelId(originalModelId, now()));
    if (!original || !models.installed(original)) return here;
    return original.local || !selected?.local ? original.id : here;
  };
  const refuseInUse = (id: string) => {
    if (worker.active()?.modelId === id)
      throw new MeetingsError("busy", "This model is transcribing a recording. Try again after.");
  };

  return {
    async transcriptionState() {
      await checkAll();
      return state();
    },

    async selectTranscriptionModel(id) {
      const model = modelFor(id);
      if (!models.installed(model))
        throw new MeetingsError("model_missing", `Download ${model.displayName} first.`);
      const { available, reason } = await check(model);
      if (!available)
        throw new MeetingsError(
          "engine_unavailable",
          reason ?? `${model.displayName} isn't ready to use.`,
        );
      savePrefs({ selectedModelId: id });
      // Choosing a model on this Mac goes for everything still to be uploaded too, whichever
      // service it was for, and for the rest of an upload under way. The other way round,
      // what was recorded for this Mac stays on it.
      if (model.local) {
        const uploading = registry.listModels().filter(({ local }) => !local);
        store.moveTranscriptions(
          uploading.map((each) => each.id),
          id,
        );
        worker.stopUpload();
        worker.wake();
      }
      return changed();
    },

    async downloadModel(id) {
      if (!models.installed(modelFor(id))) await models.downloadModel(id);
      return changed();
    },
    async pauseDownload(id) {
      models.pauseDownload(id);
      return state();
    },
    async cancelDownload(id) {
      models.cancelDownload(id);
      // One that was paused is gone at once, with no download to say so.
      publish();
      return state();
    },
    async deleteModel(id) {
      refuseInUse(id);
      models.deleteModel(id);
      if (prefs.selectedModelId === id) savePrefs({ selectedModelId: DEFAULT_TRANSCRIPTION_MODEL });
      return changed();
    },
    async registerCustomModel(input: CustomModelInput) {
      models.registerCustomModel(input);
      return changed();
    },
    async removeCustomModel(id) {
      refuseInUse(id);
      models.removeCustomModel(id);
      if (prefs.selectedModelId === id) savePrefs({ selectedModelId: DEFAULT_TRANSCRIPTION_MODEL });
      return changed();
    },

    async setTranscriptionKey(engineId, apiKey) {
      if (registry.getEngine(engineId)?.keyFrom !== "own")
        throw new MeetingsError("not_found", "That service doesn't take a key here.");
      translated(() => {
        if (apiKey === null) vault.delete(engineId);
        else vault.set(engineId, JSON.stringify({ provider: engineId, apiKey }));
      });
      return changed();
    },

    async retryTranscription(meetingId, modelId, { confirmCloudUpload = false } = {}) {
      const meeting = store.getMeeting(meetingId);
      if (!meeting) throw new MeetingsError("not_found", "That meeting is no longer here.");
      const { originalModelId } = meeting;
      const model = modelFor(
        modelId === undefined
          ? retryModelId(originalModelId)
          : registry.currentModelId(modelId, now()),
      );
      // Whatever a window offers, this is where a recording stays on this Mac.
      if (!model.local && !confirmCloudUpload && uploadEngine(originalModelId) !== model.engineId) {
        const provider = registry.getEngine(model.engineId)?.displayName ?? model.displayName;
        throw new MeetingsError(
          "cloud_confirmation_required",
          `This recording wasn't made to be uploaded to ${provider}. Confirm the upload first.`,
        );
      }
      await worker.retry(meetingId, model.id);
      publish();
      return state();
    },
    async retryCleanup(meetingId) {
      if (!undeleted().some((recording) => recording.meetingId === meetingId))
        throw new MeetingsError("not_found", "That recording has no audio waiting to be deleted.");
      store.enqueueCleanup(meetingId);
      worker.wake();
      publish();
      return state();
    },

    async setTranscriptionPrefs(patch: Partial<TranscriptionPrefs>) {
      savePrefs(patch);
      return changed();
    },

    selectedModelId,
    // As for what is queued: only moving from the cloud to this Mac changes anything.
    modelAtEnd(modelId) {
      const selected = selectedModelId();
      const toThisMac = registry.getModel(selected)?.local;
      return toThisMac && !registry.getModel(modelId)?.local ? selected : modelId;
    },
    start: worker.start,
    wake: worker.wake,
    forget: worker.forget,
    aiChanged() {
      const statuses = aiKeyStatuses();
      if (statuses === aiKeys) return;
      aiKeys = statuses;
      void changed().catch(() => undefined);
    },
    running: () => worker.active() !== undefined,
    dispose() {
      models.dispose();
      // Cleared as well as stopped, so progress shows again if `start` undoes this.
      clearTimeout(progressTimer);
      progressTimer = undefined;
      return worker.dispose();
    },
  };
}
