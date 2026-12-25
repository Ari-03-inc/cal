import {
  type AiCache,
  type AiCompletionResult,
  type AiConnectionPublic,
  AiError,
  type AiPreferences,
  type AiPrivacyPrefs,
  type AiRole,
  type AiRunRequest,
  type AiState,
  type AiStreamEvent,
  type ByokProviderId,
  byokAdapter,
  CATALOG_TIMEOUT_MS,
  type CatalogModel,
  CatalogRefreshController,
  containsKey,
  emptyAiCache,
  type FetchLike,
  looksLikeSecret,
  type ModelRef,
  PROVIDER_NAMES,
  type RefreshOutcome,
  resolveModelSelection,
  sameModelRef,
  toAiErrorInfo,
  withDeadline,
  withoutKey,
} from "@cal/ai";
import type { AiStore } from "./aiStore";
import type { AiVault } from "./aiVault";

/*
 * AI on iPhone and iPad: the user's own API keys, straight from this device to the
 * provider. It keeps the same rules as the Mac's main/ai/index.ts, so a change to one
 * belongs in the other. What differs: the Keychain deletes asynchronously, and there are
 * no windows, so callers are the app's own code.
 */

// Long enough for a model that thinks hard.
const RUN_TIMEOUT_MS = 5 * 60 * 1000;

// An id such as "constructor" must not find what every object inherits.
const cachedModels = (models: AiCache["models"], id: string) =>
  Object.hasOwn(models, id) ? models[id] : undefined;

export type AiService = ReturnType<typeof createAiService>;

export function createAiService({
  vault,
  store,
  newId,
  fetch = (url, init) => globalThis.fetch(url, init),
  now = Date.now,
}: {
  vault: AiVault;
  store: AiStore;
  newId: () => string;
  fetch?: FetchLike;
  now?: () => number;
}) {
  const listeners = new Set<() => void>();
  let vaultAvailable = true;
  // The requests under way, by id.
  const requests = new Map<string, { abort: AbortController; connectionId: string }>();
  // The keys being connected. `id` is the connection the key already has, if any.
  const connecting = new Set<{
    provider: ByokProviderId;
    apiKey: string;
    id?: string;
    abort: AbortController;
  }>();
  // Stops everything that uses a connection's key, or everything there is.
  const stop = (id?: string) => {
    for (const attempt of connecting)
      if (id === undefined || attempt.id === id) attempt.abort.abort();
    for (const request of requests.values())
      if (id === undefined || request.connectionId === id) request.abort.abort();
    if (id === undefined) catalog.cancelAll();
    else catalog.cancel(id);
  };

  // The removals asked for and not finished: of one connection, or (no id) of them all. Set
  // before anything is awaited, so a key on its way out starts nothing new.
  const removals = new Set<{ id?: string }>();
  const isRemoving = (id?: string) =>
    [...removals].some((each) => each.id === undefined || each.id === id);
  const beingRemoved = (connectionId?: string) =>
    new AiError("cancelled", "This connection is being removed.", { connectionId });
  // Whether the saved connections couldn't be read, and so may be missing.
  let storageFailed = store.loaded === "failed";

  const connection = (id: string) => store.get().connections.find((each) => each.id === id);
  // The connection says which provider its key goes to, never a cached model.
  const adapterFor = ({ provider, authKind }: AiConnectionPublic) =>
    authKind === "api_key" ? byokAdapter(provider) : undefined;
  const keyFor = ({ id, provider, authKind }: AiConnectionPublic) => {
    const saved = vault.get(id);
    if (!saved)
      throw new AiError("auth_invalid", "The key for this connection is gone. Connect it again.", {
        connectionId: id,
      });
    if (saved.provider !== provider || saved.authKind !== authKind)
      throw new AiError(
        "auth_invalid",
        "The key for this connection belongs to another provider. Connect it again.",
        { connectionId: id },
      );
    return saved.apiKey;
  };

  const catalog = new CatalogRefreshController({
    now,
    cached: (id) => ({
      models: cachedModels(store.get().cache.models, id),
      lastRefreshedAt: connection(id)?.lastRefreshedAt,
    }),
    fetchModels: async (id, signal) => {
      const found = connection(id);
      const adapter = found && adapterFor(found);
      if (!adapter) throw new AiError("provider_error", undefined, { connectionId: id });
      const apiKey = keyFor(found);
      return withoutKey(
        await adapter.listModels({ apiKey, connectionId: id, fetch, signal }),
        apiKey,
      );
    },
  });

  const read = (): AiState => {
    const { preferences, connections, cache } = store.get();
    return {
      // Without an account there is nothing to use, whatever the switch was left at.
      enabled: preferences.enabled && connections.length > 0,
      connections,
      models: connections.flatMap(({ id }) => cachedModels(cache.models, id) ?? []),
      preferences,
      refreshing: catalog.refreshing,
      vaultAvailable,
      // Claude Code runs on a Mac.
      claudeAgentEnabled: false,
      // Nor is there a ChatGPT sign-in here.
      chatGptOAuthEnabled: false,
    };
  };
  // The same object until something changes, for useSyncExternalStore.
  let current = read();
  const changed = () => {
    current = read();
    for (const listener of listeners) listener();
    return current;
  };
  void vault.available().then((available) => {
    if (available === vaultAvailable) return;
    vaultAvailable = available;
    changed();
  });

  // Goes up each time the user sets the switch.
  let enabledVersion = 0;
  const setPreferences = (patch: Partial<AiPreferences>) => {
    store.update({ preferences: { ...store.get().preferences, ...patch } });
    return changed();
  };
  // Changes a connection, if it is still there.
  const patchConnection = (
    id: string,
    patch: (old: AiConnectionPublic) => AiConnectionPublic,
    models?: RefreshOutcome["models"],
  ) => {
    const { connections, cache } = store.get();
    if (!connection(id)) return;
    store.update({
      connections: connections.map((each) => (each.id === id ? patch(each) : each)),
      ...(models && {
        cache: { ...cache, models: { ...cache.models, [id]: [...models] } },
      }),
    });
  };
  const ready = ({ lastError: _gone, ...rest }: AiConnectionPublic): AiConnectionPublic => ({
    ...rest,
    status: "ready",
  });
  // Notes a failure. Only a refused key makes the connection itself an error.
  const failed = (id: string, error: unknown) =>
    patchConnection(id, (old) => {
      const lastError = toAiErrorInfo(error);
      return {
        ...old,
        lastError,
        status: lastError.code === "auth_invalid" ? "error" : old.status,
      };
    });

  // Whether there was a refresh, as opposed to a list that wasn't due.
  async function refreshOne(id: string, force: boolean): Promise<boolean> {
    const outcome = await catalog.refresh(id, { force });
    if (outcome.status === "refreshed")
      patchConnection(
        id,
        (old) => ({
          ...ready(old),
          lastRefreshedAt: outcome.refreshedAt,
          modelCount: outcome.models.length,
        }),
        outcome.models,
      );
    // Being cancelled says nothing about the connection.
    else if (outcome.status === "failed" && toAiErrorInfo(outcome.error).code !== "cancelled")
      failed(id, outcome.error);
    return outcome.status !== "skipped";
  }

  // Fetches lists over 6 hours old, or all of them with `force`. A failed refresh doesn't
  // reject: it shows as the connection's `lastError`, and the old models stay.
  async function refreshModels(
    connectionId?: string,
    { force = false }: { force?: boolean } = {},
  ): Promise<AiState> {
    const { connections, preferences } = store.get();
    // Turned off, Cal contacts providers only when asked to.
    if (!preferences.enabled && !force) return current;
    const before = catalog.refreshing;
    const refreshes = connections
      .filter(({ id }) => (connectionId === undefined || id === connectionId) && !isRemoving(id))
      .map(({ id }) => refreshOne(id, force));
    if (catalog.refreshing.some((id) => !before.includes(id))) changed();
    // One rejects when what it brought couldn't be saved. Every one is waited for, and then
    // none is being refreshed any more, which has to be told either way.
    const refreshed = await Promise.allSettled(refreshes);
    const unsaved = refreshed.find((each) => each.status === "rejected");
    if (unsaved || refreshed.some((each) => each.status === "fulfilled" && each.value)) changed();
    if (unsaved) throw unsaved.reason;
    return current;
  }

  // The removal under way. Keys are deleted asynchronously, and a key saved meanwhile would
  // be left behind without its connection, so saving one waits.
  let removing: Promise<void> | undefined;
  async function removal(id: string | undefined, work: () => Promise<void>) {
    const asked = { id };
    removals.add(asked);
    stop(id);
    try {
      while (removing) await removing.catch(() => undefined);
      removing = work();
      try {
        await removing;
      } finally {
        removing = undefined;
      }
    } finally {
      removals.delete(asked);
    }
  }

  async function connectApiKey(input: {
    provider: ByokProviderId;
    apiKey: string;
    label?: string;
  }): Promise<AiConnectionPublic> {
    const { provider, label } = input;
    const adapter = byokAdapter(provider);
    if (!adapter) throw new AiError("provider_error", "Cal can't connect to this provider.");
    if (removals.size > 0) throw beingRemoved();
    // Only someone without an account is told that connecting turns AI on.
    const startedEmpty = store.get().connections.length === 0;
    const version = enabledVersion;
    const apiKey = input.apiKey.trim();
    // Anything else can't go in a header.
    if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new AiError("auth_invalid");
    // Labels are stored and shown as plain text.
    if (label !== undefined && (containsKey(label, apiKey) || looksLikeSecret(label)))
      throw new AiError("provider_error", "Label cannot contain an API key.");

    // Connecting the same key again updates its connection. Looked up before anything is
    // awaited, so disconnecting that connection meanwhile stops this too.
    const existingId = store.get().connections.find((each) => {
      if (each.provider !== provider || each.authKind !== "api_key") return false;
      try {
        return keyFor(each) === apiKey;
      } catch {
        return false;
      }
    })?.id;
    if (existingId !== undefined && isRemoving(existingId)) throw beingRemoved(existingId);
    const abort = new AbortController();
    const { signal } = abort;
    const attempt: {
      provider: ByokProviderId;
      apiKey: string;
      id?: string;
      abort: AbortController;
    } = { provider, apiKey, id: existingId, abort };
    connecting.add(attempt);
    try {
      const available = await vault.available();
      if (signal.aborted) throw new AiError("cancelled");
      if (!available) throw new AiError("vault_unavailable");
      const listedAs = attempt.id ?? newId();
      // Throws if the Keychain can't be read, before the key goes anywhere: it couldn't be kept.
      vault.get(listedAs);
      const listed: CatalogModel[] = await withDeadline(
        CATALOG_TIMEOUT_MS,
        signal,
        (inner) => adapter.listModels({ apiKey, connectionId: listedAs, fetch, signal: inner }),
        { connectionId: listedAs },
      );
      while (removing) await removing.catch(() => undefined);
      // Stopped, or removed while the list was on its way.
      if (signal.aborted) throw new AiError("cancelled");

      // Another call may have connected this key meanwhile; then this one updates that.
      const id = attempt.id ?? listedAs;
      const existing = connection(id);
      const models = withoutKey(listed, apiKey).map((model) => ({ ...model, connectionId: id }));
      const connected: AiConnectionPublic = {
        id,
        provider,
        authKind: "api_key",
        label: label?.trim() || existing?.label || PROVIDER_NAMES[provider],
        // A short key would be half given away by its last four characters.
        keyHint: apiKey.length >= 16 ? `…${apiKey.slice(-4)}` : "…",
        status: "ready",
        lastRefreshedAt: now(),
        modelCount: models.length,
        createdAt: existing?.createdAt ?? now(),
      };
      vault.set(id, { provider, authKind: connected.authKind, apiKey });
      const { connections, cache, preferences } = store.get();
      try {
        store.update({
          connections: existing
            ? connections.map((each) => (each.id === id ? connected : each))
            : [...connections, connected],
          cache: { ...cache, models: { ...cache.models, [id]: models } },
          // The first account connected turns AI on, saved together with it. An account there
          // when this started or now, or the switch set meanwhile, leaves it alone.
          ...(startedEmpty &&
            connections.length === 0 &&
            version === enabledVersion && { preferences: { ...preferences, enabled: true } }),
        });
      } catch (error) {
        // Without its connection the key could never be removed.
        if (!existing) await vault.delete(id);
        throw error;
      }
      // This list is newer than any refresh under way, and the key works: no need to wait.
      catalog.cancel(id);
      for (const other of connecting)
        if (other.provider === provider && other.apiKey === apiKey) other.id = id;
      changed();
      return connected;
    } finally {
      connecting.delete(attempt);
    }
  }

  async function disconnect(connectionId: string): Promise<AiState> {
    await removal(connectionId, async () => {
      // The key goes first: if anything after this fails, it is gone all the same.
      await vault.delete(connectionId);
      const { connections, cache, preferences } = store.get();
      const { [connectionId]: _gone, ...models } = cache.models;
      store.update({
        connections: connections.filter(({ id }) => id !== connectionId),
        cache: { ...cache, models },
        // Defaults stay, so a role that used this connection stops working until the user
        // chooses again, rather than moving to another account's bill.
        preferences: {
          ...preferences,
          favorites: preferences.favorites.filter((ref) => ref.connectionId !== connectionId),
        },
      });
    });
    return changed();
  }

  async function clearAllConnections(): Promise<AiState> {
    await removal(undefined, async () => {
      const known = store.get().connections.map(({ id }) => id);
      const { deleted, failed: left } = await vault.clearAll(known);
      const { connections, cache, preferences } = store.get();
      const [first] = left;
      if (!first) {
        store.update({
          connections: [],
          cache: emptyAiCache(),
          preferences: { ...preferences, defaults: {}, favorites: [] },
        });
        storageFailed = false;
        return;
      }
      // Some keys are still there. Their connections stay, to be removed again. Defaults
      // stay too: without them a role could move to the account of a connection that's left.
      const gone = new Set(deleted);
      const lastError = toAiErrorInfo(
        new AiError("vault_unavailable", "Couldn't delete this API key. Try removing it again."),
      );
      store.update({
        connections: connections
          .filter(({ id }) => !gone.has(id))
          .map((each) => ({ ...each, status: "error", lastError })),
        cache: {
          ...cache,
          models: Object.fromEntries(Object.entries(cache.models).filter(([id]) => !gone.has(id))),
        },
        preferences: {
          ...preferences,
          favorites: preferences.favorites.filter((ref) => !gone.has(ref.connectionId)),
        },
      });
      changed();
      throw first.error;
    });
    return changed();
  }

  // Why there is no model for a request.
  function noModel({ role, model }: AiRunRequest): AiError {
    if (model) return new AiError("model_not_found", undefined, model);
    const chosen = store.get().preferences.defaults[role]?.model;
    if (!chosen) return new AiError("model_not_found", "Choose a model in Settings > AI.");
    return new AiError(
      "model_not_found",
      connection(chosen.connectionId)
        ? "The selected model isn't available right now. Try again soon, or choose another model in Settings."
        : "Selected model's connection was disconnected. Choose another model in Settings.",
      chosen,
    );
  }

  // Asks a model. `onEvent` gets the text as it comes (for `stream`), then one "done" or
  // "error".
  async function run(
    request: AiRunRequest,
    onEvent: (event: AiStreamEvent) => void = () => undefined,
  ): Promise<AiCompletionResult> {
    const { requestId } = request;
    // No event for this one: it would be taken for the end of the request under way.
    if (requests.has(requestId))
      throw new AiError("provider_error", "This request is already running.");
    let started = false;
    let used: ModelRef | undefined;
    try {
      if (!store.get().preferences.enabled) throw new AiError("disabled");
      const selection = resolveModelSelection(read(), request.role, request);
      if (!selection) {
        // The list of the connection it should run on may be lost or out of date.
        const { connections, preferences } = store.get();
        const wanted = request.model ?? preferences.defaults[request.role]?.model;
        const owner = wanted?.connectionId ?? (connections.length === 1 && connections[0]?.id);
        if (owner) void refreshModels(owner).catch(() => undefined);
        throw noModel(request);
      }
      const { model, effort } = selection;
      // Before the key is read: a missing one is this connection's error too.
      used = model;
      const owner = connection(model.connectionId);
      // A cached model that isn't its connection's: the list is wrong, so it is fetched again.
      if (owner?.provider !== model.provider || owner.authKind !== model.authKind)
        throw new AiError("model_not_found", undefined, model);
      if (isRemoving(owner.id)) throw beingRemoved(owner.id);
      const adapter = adapterFor(owner);
      if (!adapter) throw new AiError("model_unsupported", undefined, model);
      const apiKey = keyFor(owner);
      const abort = new AbortController();
      requests.set(requestId, { abort, connectionId: model.connectionId });
      started = true;
      const result = await withDeadline(
        RUN_TIMEOUT_MS,
        abort.signal,
        (inner) =>
          adapter.complete({
            apiKey,
            model,
            request: { ...request, effort },
            fetch,
            signal: inner,
            onDelta: (text) => {
              if (!inner.aborted) onEvent({ requestId, kind: "delta", text });
            },
          }),
        { connectionId: model.connectionId, modelId: model.modelId },
      );
      if (connection(model.connectionId)?.status === "error") {
        patchConnection(model.connectionId, ready);
        changed();
      }
      onEvent({ requestId, kind: "done", result });
      return result;
    } catch (error) {
      const info = toAiErrorInfo(error);
      if (used && info.code === "auth_invalid") {
        failed(used.connectionId, error);
        changed();
      }
      // The list Cal has is out of date.
      if (used && info.code === "model_not_found")
        void refreshModels(used.connectionId, { force: true }).catch(() => undefined);
      onEvent({ requestId, kind: "error", error: info });
      throw error;
    } finally {
      if (started) requests.delete(requestId);
    }
  }

  return {
    state: () => current,
    // Whether the saved connections couldn't be read at launch, until all are removed.
    storageFailed: () => storageFailed,
    // Runs `listener` after every change; returns an unsubscribe.
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setEnabled(enabled: boolean): AiState {
      enabledVersion++;
      if (!enabled) {
        for (const request of requests.values()) request.abort.abort();
        catalog.cancelAll();
      }
      return setPreferences({ enabled });
    },
    // null goes back to letting Cal choose. No `effort` means the provider's default.
    setDefaultModel(role: AiRole, model: ModelRef | null, effort?: string): AiState {
      const { [role]: _old, ...others } = store.get().preferences.defaults;
      if (!model) return setPreferences({ defaults: others });
      const { connectionId, modelId } = model;
      if (!connection(connectionId))
        throw new AiError("model_not_found", undefined, { connectionId, modelId });
      return setPreferences({
        defaults: {
          ...others,
          [role]: { model: { connectionId, modelId }, ...(effort !== undefined && { effort }) },
        },
      });
    },
    toggleFavorite({ connectionId, modelId }: ModelRef): AiState {
      const ref = { connectionId, modelId };
      const { favorites } = store.get().preferences;
      const others = favorites.filter((each) => !sameModelRef(each, ref));
      const starred = others.length < favorites.length;
      if (!starred && !connection(connectionId))
        throw new AiError("model_not_found", undefined, ref);
      return setPreferences({ favorites: starred ? others : [...favorites, ref] });
    },
    setPrivacy: (patch: Partial<AiPrivacyPrefs>): AiState =>
      setPreferences({ privacy: { ...store.get().preferences.privacy, ...patch } }),
    // Checks the key by listing its models, which is free.
    connectApiKey,
    disconnect,
    refreshModels,
    // Forgets the model lists; choices and connections stay.
    clearCache(): AiState {
      const { connections } = store.get();
      catalog.cancelAll();
      store.update({
        cache: emptyAiCache(),
        connections: connections.map(({ lastRefreshedAt: _gone, ...rest }) => ({
          ...rest,
          modelCount: 0,
        })),
      });
      return changed();
    },
    clearAllConnections,
    run,
    cancel: (requestId: string) => requests.get(requestId)?.abort.abort(),
  };
}
