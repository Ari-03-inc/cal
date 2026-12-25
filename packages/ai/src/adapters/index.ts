import type { ByokProviderId, ProviderId } from "../types";
import { anthropic } from "./anthropic";
import { gemini } from "./gemini";
import { openai } from "./openai";
import type { ByokAdapter } from "./types";
import { xai } from "./xai";

// What an app needs to speak to a provider that isn't one of the adapters here: the Mac's
// ChatGPT plan, which uses OpenAI's API with its own rules.
export { type Ask, completeWith, type Dialect } from "./complete";
export { listIn, parseRetryAfter, type RequestContext, readJson, send } from "./http";
export { isChatModelId, newestFirst, responsesReader } from "./openai";
export type { ByokAdapter, CompleteCall, FetchLike, ListModelsCall } from "./types";
export { anthropic, gemini, openai, xai };

const ADAPTERS: Record<ByokProviderId, ByokAdapter> = { openai, anthropic, gemini, xai };

// The adapter for a provider, if it is one that takes an API key.
export const byokAdapter = (provider: ProviderId): ByokAdapter | undefined =>
  Object.values(ADAPTERS).find((adapter) => adapter.provider === provider);
