import { BUILTIN_TRANSCRIPTION_MODELS } from "./catalog";
import type {
  TranscriptionEngine,
  TranscriptionEngineId,
  TranscriptionEngineInfo,
  TranscriptionModelDescriptor,
} from "./types";

/**
 * The engines and models there are to choose from, each listed in the order it was added:
 * the built-in models first, then the user's own.
 */
export class TranscriptionEngineRegistry {
  private readonly engines = new Map<TranscriptionEngineId, TranscriptionEngine>();
  private readonly models = new Map<string, TranscriptionModelDescriptor>();

  constructor(models: readonly TranscriptionModelDescriptor[] = BUILTIN_TRANSCRIPTION_MODELS) {
    for (const model of models) this.registerModel(model);
  }

  // Both throw on an id already taken: one model must never quietly stand in for another.
  registerEngine(engine: TranscriptionEngine) {
    if (this.engines.has(engine.id)) throw new Error(`Engine ${engine.id} is already registered`);
    this.engines.set(engine.id, engine);
  }
  registerModel(model: TranscriptionModelDescriptor) {
    if (this.models.has(model.id)) throw new Error(`Model ${model.id} is already registered`);
    this.models.set(model.id, model);
  }

  // Whether it was there.
  unregisterModel(id: string) {
    return this.models.delete(id);
  }

  getEngine(id: TranscriptionEngineId) {
    return this.engines.get(id);
  }
  getModel(id: string) {
    return this.models.get(id);
  }
  listEngines(): TranscriptionEngine[] {
    return [...this.engines.values()];
  }
  // The engines without what runs them, for windows.
  describeEngines(): TranscriptionEngineInfo[] {
    return this.listEngines().map(({ id, displayName, local, keyFrom, customSpec }) => ({
      id,
      displayName,
      local,
      ...(keyFrom && { keyFrom }),
      ...(customSpec && { customSpec }),
    }));
  }
  // What a model of the user's own needs for an engine; undefined when it takes none.
  customSpec(id: TranscriptionEngineId) {
    const engine = this.engines.get(id);
    return engine?.local ? engine.customSpec : undefined;
  }
  // The model to use for `id` at `now`: itself, or its stand-in once its provider retired it.
  currentModelId(id: string, now: number) {
    const retires = this.models.get(id)?.retires;
    return retires && now >= Date.parse(retires.on) ? retires.replacedBy : id;
  }
  listModels(): TranscriptionModelDescriptor[] {
    return [...this.models.values()];
  }
}
