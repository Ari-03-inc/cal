import type { AiCompletionResult, AiRunRequest, ByokProviderId, CatalogModel } from "../types";

// `fetch`, passed in so each app can use its own (Expo's streams, a test's answers).
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

interface AdapterCall {
  apiKey: string;
  fetch: FetchLike;
  signal?: AbortSignal;
}

export interface ListModelsCall extends AdapterCall {
  connectionId: string;
}

export interface CompleteCall extends AdapterCall {
  model: CatalogModel;
  // `effort` must be one the model takes (see `normalizeEffort`); others are left out.
  request: Pick<AiRunRequest, "system" | "prompt" | "effort" | "schema" | "stream">;
  // Called with each piece of text when the request streams.
  onDelta?: (text: string) => void;
}

// One provider's API, spoken with the user's own key. Both calls throw AiErrors.
export interface ByokAdapter {
  provider: ByokProviderId;
  // The models that can answer in text. Free, so it is also how a key is checked.
  listModels(call: ListModelsCall): Promise<CatalogModel[]>;
  complete(call: CompleteCall): Promise<AiCompletionResult>;
}
