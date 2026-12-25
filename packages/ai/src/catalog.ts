import { withDeadline } from "./deadline";
import { AiError, containsKey } from "./errors";
import type { AuthKind, CatalogModel, ModelCapabilities, ProviderId } from "./types";

export const CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
export const CATALOG_TIMEOUT_MS = 15_000;

/*
 * What a model can do, from the best source there is, without ever sending a request (and a
 * bill) to find out:
 * 1. what the provider's own list says;
 * 2. the table below, for families whose lists say little;
 * 3. for anything newer, a cautious guess: plain text, no optional settings.
 */

// Raised when the table changes; cached catalogs from another version are fetched again.
export const COMPATIBILITY_VERSION = 2;

type Known = Omit<ModelCapabilities, "streaming" | "verified">;

const known = (effort: string, defaultEffort?: string, contextWindow?: number): Known => ({
  structuredOutputs: true,
  effortLevels: effort ? effort.split(" ") : [],
  ...(defaultEffort !== undefined && { defaultEffort }),
  ...(contextWindow !== undefined && { contextWindow }),
});

// Claude models with a "max" level are those that take adaptive thinking.
const claude = (...args: Parameters<typeof known>): Known => {
  const family = known(...args);
  return { ...family, adaptiveThinking: family.effortLevels.includes("max") };
};

// First match wins. Checked against each provider's documentation in December 2026. Levels
// that only some models of a family take ("none", mostly) are left out unless they're sure.
const FAMILIES: Partial<Record<ProviderId, readonly [RegExp, Known][]>> = {
  openai: [
    [/^gpt-6(\.\d+)?(-|$)/, known("low medium high xhigh max", "medium", 1_050_000)],
    [/^gpt-5(\.\d+)?-chat/, known("")],
    [/^gpt-5(\.\d+)?-pro/, known("high", "high")],
    [/^gpt-5\.6(-|$)/, known("none low medium high xhigh max", "medium")],
    [/^gpt-5(\.\d+)?-codex/, known("low medium high")],
    [/^gpt-5\.5(-|$)/, known("none low medium high xhigh", "medium")],
    [/^gpt-5\.[24](-|$)/, known("none low medium high xhigh", "none")],
    [/^gpt-5\.\d+(-|$)/, known("low medium high")],
    [/^gpt-5(-|$)/, known("minimal low medium high", "medium", 400_000)],
    [/^o[34](-|$)/, known("low medium high", "medium", 200_000)],
    [/^gpt-4(\.1|o)(-|$)/, known("")],
  ],
  // Anthropic's list has all of this but the default level; the rest is for proxies and
  // lists that leave it out.
  anthropic: [
    [/^claude-opus-5-[56](-|$)/, claude("low medium high xhigh max", "medium", 1_000_000)],
    [/^claude-sonnet-5-6(-|$)/, claude("low medium high xhigh max", "medium", 1_000_000)],
    [/^claude-haiku-5-5(-|$)/, claude("low medium high xhigh max", "medium", 1_000_000)],
    [
      /^claude-(opus|sonnet|haiku|fable|mythos)-5(-|$)/,
      claude("low medium high xhigh max", "high", 1_000_000),
    ],
    [/^claude-opus-4-[78](-|$)/, claude("low medium high xhigh max", "high", 1_000_000)],
    [/^claude-(opus|sonnet)-4-6(-|$)/, claude("low medium high max", "high", 1_000_000)],
    [/^claude-opus-4-5(-|$)/, claude("low medium high", "high", 200_000)],
    [/^claude-(sonnet|haiku)-4-5(-|$)/, claude("", undefined, 200_000)],
    [
      /^claude-(opus|sonnet|haiku)-4(-|$)/,
      { ...claude("", undefined, 200_000), structuredOutputs: false },
    ],
  ],
  gemini: [
    [/^gemini-4-carbon/, known("low medium high", "medium")],
    [/^gemini-4-(neon|hydrogen)/, known("low medium high xhigh", "high")],
    [/^gemini-helium/, known("minimal low medium high xhigh", "high")],
    [/^gemini-3-pro/, known("low high", "high")],
    [/^gemini-3(\.\d+)?-flash-lite/, known("minimal low medium high", "minimal")],
    [/^gemini-3-flash/, known("minimal low medium high", "high")],
    [/^gemini-3(\.\d+)?-/, known("low medium high")],
    // Takes a token budget instead of a level.
    [/^gemini-2\.5-/, known("")],
  ],
  xai: [
    [/^grok-4\.[67](-|$)/, known("low medium high xhigh", "high", 500_000)],
    [/^grok-4\.5(-|$)/, known("low medium high", "high", 500_000)],
    [/^grok-4\.3(-|$)/, known("none low medium", "low", 1_000_000)],
    [/^grok-3-mini/, known("low high")],
    [/^grok-[34]([.-]|$)/, known("")],
  ],
};

export function inferCapabilities(
  provider: ProviderId,
  modelId: string,
  // What the provider's list says; fields it doesn't mention are left out.
  reported: Partial<Omit<ModelCapabilities, "verified">> = {},
): ModelCapabilities {
  // A ChatGPT plan runs OpenAI's own models.
  const families = FAMILIES[provider === "chatgpt" ? "openai" : provider];
  const family = families?.find(([pattern]) => pattern.test(modelId))?.[1];
  const effortLevels = reported.effortLevels ?? family?.effortLevels ?? [];
  const defaultEffort = reported.defaultEffort ?? family?.defaultEffort;
  const contextWindow = reported.contextWindow ?? family?.contextWindow;
  const maxOutputTokens = reported.maxOutputTokens ?? family?.maxOutputTokens;
  const adaptiveThinking = reported.adaptiveThinking ?? family?.adaptiveThinking;
  return {
    streaming: reported.streaming ?? true,
    structuredOutputs: reported.structuredOutputs ?? family?.structuredOutputs ?? false,
    effortLevels,
    ...(defaultEffort !== undefined && effortLevels.includes(defaultEffort) && { defaultEffort }),
    ...(contextWindow !== undefined && { contextWindow }),
    ...(maxOutputTokens !== undefined && { maxOutputTokens }),
    ...(adaptiveThinking !== undefined && { adaptiveThinking }),
    verified:
      family !== undefined ||
      reported.effortLevels !== undefined ||
      reported.structuredOutputs !== undefined,
  };
}

// "gpt-6.3-astra" as "GPT-6.3 Astra", for providers that only list ids.
export function humanizeModelId(modelId: string): string {
  const words = modelId
    .split("-")
    .map((word) => (/^[a-z]{3,}$/.test(word) ? word.charAt(0).toUpperCase() + word.slice(1) : word))
    .join(" ");
  return words.replace(/^Gpt (?=\d)/, "GPT-");
}

// One entry of a provider's list, as its adapter read it.
export interface ListedModel {
  id: string;
  displayName?: string;
  description?: string;
  resolvedModelId?: string;
  deprecated?: boolean;
  reported?: Partial<Omit<ModelCapabilities, "verified">>;
}

// A provider's list as Cal keeps it, in the same order, each id once.
export function toCatalog(
  source: { connectionId: string; provider: ProviderId; authKind: AuthKind },
  listed: readonly ListedModel[],
): CatalogModel[] {
  const { connectionId, provider, authKind } = source;
  const byId = new Map<string, ListedModel>();
  for (const model of listed) if (!byId.has(model.id)) byId.set(model.id, model);
  return [...byId.values()].map((model, sortOrder) => ({
    connectionId,
    provider,
    authKind,
    modelId: model.id,
    ...(model.resolvedModelId && { resolvedModelId: model.resolvedModelId }),
    displayName: model.displayName || humanizeModelId(model.id),
    ...(model.description && { description: model.description }),
    capabilities: inferCapabilities(provider, model.id, model.reported),
    sortOrder,
    ...(model.deprecated && { deprecated: true }),
  }));
}

// `models` with nothing in them that quotes `apiKey`, since they are stored and shown. A
// name can be replaced and a description left out; a model whose id has the key can't be kept.
export const withoutKey = (models: readonly CatalogModel[], apiKey: string): CatalogModel[] =>
  models.flatMap(({ description, ...model }) => {
    const { effortLevels, defaultEffort = "" } = model.capabilities;
    const fixed = [model.modelId, model.resolvedModelId ?? "", defaultEffort, ...effortLevels];
    if (fixed.some((text) => containsKey(text, apiKey))) return [];
    return [
      {
        ...model,
        displayName: containsKey(model.displayName, apiKey)
          ? humanizeModelId(model.modelId)
          : model.displayName,
        ...(description !== undefined && !containsKey(description, apiKey) && { description }),
      },
    ];
  });

// Whether a list fetched then is due again. One from the future (the clock was changed) is.
export const isCatalogStale = (
  lastRefreshedAt: number | undefined,
  now: number,
  ttlMs = CATALOG_TTL_MS,
) => lastRefreshedAt === undefined || lastRefreshedAt > now || now - lastRefreshedAt >= ttlMs;

const BACKOFF_FIRST_MS = 30_000;
const BACKOFF_MAX_MS = 60 * 60 * 1000;

export interface CachedCatalog {
  // undefined: there is no list, so one is due whatever `lastRefreshedAt` says. An empty
  // list is a real answer.
  models: readonly CatalogModel[] | undefined;
  lastRefreshedAt?: number;
}

// `models` is always the list to show: the new one, or the last good one.
export type RefreshOutcome =
  | { status: "refreshed"; models: readonly CatalogModel[]; refreshedAt: number }
  // Still fresh, or waiting out an earlier failure until `retryAt`.
  | { status: "skipped"; models: readonly CatalogModel[]; retryAt?: number }
  | { status: "failed"; models: readonly CatalogModel[]; error: unknown; retryAt: number };

/**
 * Decides when to fetch a connection's models, and fetches them: one request at a time per
 * connection (callers share it), none while the list is fresh, and longer and longer waits
 * after failures. `force` skips those, but never a wait the provider asked for.
 */
export class CatalogRefreshController {
  private readonly running = new Map<
    string,
    { promise: Promise<RefreshOutcome>; abort: AbortController }
  >();
  private readonly failures = new Map<
    string,
    // `askedUntil` is the wait the provider named, if it did.
    { count: number; retryAt: number; askedUntil: number }
  >();

  constructor(
    private readonly options: {
      fetchModels: (connectionId: string, signal: AbortSignal) => Promise<CatalogModel[]>;
      cached: (connectionId: string) => CachedCatalog;
      now?: () => number;
      // The same for every connection, or for each its own.
      timeoutMs?: number | ((connectionId: string) => number);
    },
  ) {}

  // Ids of the connections being refreshed.
  get refreshing(): string[] {
    return [...this.running.keys()];
  }

  refresh(connectionId: string, { force = false } = {}): Promise<RefreshOutcome> {
    const running = this.running.get(connectionId);
    if (running) return running.promise;

    const { cached, now = Date.now } = this.options;
    const { models: known, lastRefreshedAt } = cached(connectionId);
    const models = known ?? [];
    const failure = this.failures.get(connectionId);
    const retryAt = force ? failure?.askedUntil : failure?.retryAt;
    if (retryAt !== undefined && retryAt > now())
      return Promise.resolve({ status: "skipped", models, retryAt });
    if (!force && known && !isCatalogStale(lastRefreshedAt, now()))
      return Promise.resolve({ status: "skipped", models });

    const abort = new AbortController();
    const promise = this.fetch(connectionId, abort.signal).finally(() => {
      if (this.running.get(connectionId)?.abort === abort) this.running.delete(connectionId);
    });
    this.running.set(connectionId, { promise, abort });
    return promise;
  }

  // Stops a refresh and forgets its failures, for a connection that is going away.
  cancel(connectionId: string) {
    this.running.get(connectionId)?.abort.abort();
    this.running.delete(connectionId);
    this.failures.delete(connectionId);
  }

  cancelAll() {
    for (const id of this.refreshing) this.cancel(id);
  }

  private async fetch(connectionId: string, signal: AbortSignal): Promise<RefreshOutcome> {
    const { fetchModels, cached, now = Date.now, timeoutMs = CATALOG_TIMEOUT_MS } = this.options;
    try {
      const models = await withDeadline(
        typeof timeoutMs === "function" ? timeoutMs(connectionId) : timeoutMs,
        signal,
        (inner) => fetchModels(connectionId, inner),
        { connectionId },
      );
      this.failures.delete(connectionId);
      return { status: "refreshed", models, refreshedAt: now() };
    } catch (error) {
      const { models = [] } = cached(connectionId);
      if (signal.aborted) return { status: "failed", models, error, retryAt: now() };
      const count = (this.failures.get(connectionId)?.count ?? 0) + 1;
      const asked = (error instanceof AiError && error.retryAfterMs) || 0;
      const wait = Math.min(BACKOFF_FIRST_MS * 2 ** (count - 1), BACKOFF_MAX_MS);
      const retryAt = now() + Math.max(asked, wait);
      this.failures.set(connectionId, { count, retryAt, askedUntil: now() + asked });
      return { status: "failed", models, error, retryAt };
    }
  }
}
