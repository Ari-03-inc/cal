import { randomUUID } from "node:crypto";
import {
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
import { completeWithChatGpt, listChatGptModels } from "./chatgpt";
import {
  allowsPlan,
  type ChatGptSecret,
  createChatGptTokens,
  parseChatGptSecret,
  revokeChatGpt,
  signInWithChatGpt,
  withoutTokens,
} from "./chatgptAuth";
import { type ClaudeAgent, createClaudeAgent } from "./claudeAgent";
import {
  checkFlag,
  checkId,
  checkModelRef,
  checkObject,
  checkPrivacy,
  checkRole,
  checkRunRequest,
  checkText,
  isObject,
} from "./input";
import { createRequests } from "./requests";
import type { AiStore, AiStored } from "./store";
import type { Vault } from "./vault";

/*
 * AI in the main process: the only place that holds keys and talks to providers. Windows
 * get `state()`, which has no secrets, and ask for changes through ipc.ts.
 */

// Long enough for a model that thinks hard.
const RUN_TIMEOUT_MS = 5 * 60 * 1000;
// Starting Claude Code takes longer than asking a provider for a list.
const CLAUDE_TIMEOUT_MS = 60_000;

const NOT_REVOKED =
  "Removed from this Mac, but Cal couldn't confirm that OpenAI ended the sign-in. You can remove Cal in ChatGPT's settings.";

export type AiService = ReturnType<typeof createAiService>;

// The providers whose key can also pay to have recordings transcribed.
export type AudioProviderId = Extract<ByokProviderId, "openai" | "xai">;

export function createAiService({
  vault,
  store,
  onChange,
  fetch = (url, init) => globalThis.fetch(url, init),
  now = Date.now,
  openExternal = () => Promise.reject(new Error("No browser")),
  claude = createClaudeAgent(),
  chatGptOAuth = false,
}: {
  vault: Vault;
  store: AiStore;
  // Runs after every change, with the new state.
  onChange: (state: AiState) => void;
  fetch?: FetchLike;
  now?: () => number;
  // Opens a page in the user's browser, for signing in.
  openExternal?: (url: string) => Promise<void>;
  claude?: ClaudeAgent;
  // Whether this build may use "Sign in with ChatGPT"; see `chatGptOAuthAllowed`.
  chatGptOAuth?: boolean;
}) {
  const requests = createRequests();
  // The keys being connected. `id` is the connection the key already has, if any.
  const connecting = new Set<{
    provider: ByokProviderId;
    apiKey: string;
    id?: string;
    abort: AbortController;
  }>();
  const stopConnecting = (id?: string) => {
    for (const attempt of connecting)
      if (id === undefined || attempt.id === id) attempt.abort.abort();
  };
  // The sign-in under way; there is one at a time. `id` is the connection it renews, if any.
  let signingIn: { id?: string; abort: AbortController } | undefined;
  const stopSigningIn = (id?: string) => {
    if (id === undefined || signingIn?.id === id) signingIn?.abort.abort();
  };
  async function signingInAs<T>(id: string | undefined, work: (signal: AbortSignal) => Promise<T>) {
    stopSigningIn();
    const attempt = { id, abort: new AbortController() };
    signingIn = attempt;
    try {
      return await work(attempt.abort.signal);
    } finally {
      if (signingIn === attempt) signingIn = undefined;
    }
  }
  let disposed = false;

  const connection = (id: string) => store.get().connections.find((each) => each.id === id);
  const keyFor = ({ id, provider, authKind }: AiConnectionPublic) => {
    const secret = vault.get(id);
    let saved: unknown;
    try {
      saved = secret === undefined ? undefined : JSON.parse(secret);
    } catch {
      // Damaged is as good as gone. The parser's own error would quote the secret.
    }
    if (isObject(saved) && typeof saved.apiKey === "string" && saved.apiKey) {
      // Whose key it is is encrypted along with it, so an edited connection can't send it
      // to another provider.
      if (saved.provider === provider && saved.authKind === authKind) return saved.apiKey;
      throw new AiError(
        "auth_invalid",
        "The key for this connection belongs to another provider. Connect it again.",
        { connectionId: id },
      );
    }
    throw new AiError("auth_invalid", "The key for this connection is gone. Connect it again.", {
      connectionId: id,
    });
  };

  const tokens = createChatGptTokens({
    // An expired sign-in stays that way until the user signs in again, whatever is left of it.
    read: (id) =>
      connection(id)?.status === "expired" ? undefined : parseChatGptSecret(vault.get(id)),
    save: (id, secret) => {
      if (connection(id)) vault.set(id, JSON.stringify(secret));
    },
    onExpired: (id, error) => {
      failed(id, error);
      changed();
    },
    fetch,
    now,
  });

  // How to reach a connection's provider, or undefined if Cal can't. The connection says
  // where its secret goes, never a cached model.
  function clientFor(owner: AiConnectionPublic):
    | {
        listModels(signal: AbortSignal): Promise<CatalogModel[]>;
        complete(call: {
          model: CatalogModel;
          request: AiRunRequest;
          signal: AbortSignal;
          onDelta: (text: string) => void;
        }): Promise<AiCompletionResult>;
      }
    | undefined {
    const { id, provider, authKind } = owner;
    if (authKind === "chatgpt_plan" && provider === "chatgpt")
      return {
        listModels: (signal) => listChatGptModels({ tokens, connectionId: id, fetch, signal }),
        complete: (call) => completeWithChatGpt({ ...call, tokens, fetch }),
      };
    if (authKind === "claude_agent" && provider === "claude_agent")
      return {
        listModels: (signal) => claude.listModels(id, owner.claude, signal),
        complete: (call) => claude.complete({ ...call, identity: owner.claude }),
      };
    const adapter = authKind === "api_key" ? byokAdapter(provider) : undefined;
    if (!adapter) return undefined;
    return {
      listModels: async (signal) => {
        const apiKey = keyFor(owner);
        const listed = await adapter.listModels({ apiKey, connectionId: id, fetch, signal });
        return withoutKey(listed, apiKey);
      },
      complete: async (call) => adapter.complete({ ...call, apiKey: keyFor(owner), fetch }),
    };
  }

  const catalog = new CatalogRefreshController({
    now,
    cached: (id) => ({
      models: store.get().cache.models[id],
      lastRefreshedAt: connection(id)?.lastRefreshedAt,
    }),
    timeoutMs: (id) =>
      connection(id)?.provider === "claude_agent" ? CLAUDE_TIMEOUT_MS : CATALOG_TIMEOUT_MS,
    fetchModels: async (id, signal) => {
      const found = connection(id);
      const client = found && clientFor(found);
      if (!client) throw new AiError("provider_error", undefined, { connectionId: id });
      return client.listModels(signal);
    },
  });

  // A connection this build may not use isn't shown, and nothing runs on it.
  const hidden = ({ authKind }: AiConnectionPublic) =>
    (authKind === "claude_agent" && !claude.enabled) ||
    (authKind === "chatgpt_plan" && !chatGptOAuth);
  const notHere = (authKind: AiConnectionPublic["authKind"]) =>
    new AiError(
      "disabled",
      `This version of Cal can't use ${authKind === "claude_agent" ? "Claude Code" : "a ChatGPT plan"}.`,
    );

  const state = (): AiState => {
    const { preferences, cache, ...stored } = store.get();
    const connections = stored.connections.filter((each) => !hidden(each));
    return {
      // Without an account there is nothing to use, whatever the switch was left at.
      enabled: preferences.enabled && connections.length > 0,
      connections,
      models: connections.flatMap(({ id }) => cache.models[id] ?? []),
      preferences,
      refreshing: catalog.refreshing,
      vaultAvailable: vault.available(),
      claudeAgentEnabled: claude.enabled,
      chatGptOAuthEnabled: chatGptOAuth,
    };
  };
  // Goes up each time the user sets the switch.
  let enabledVersion = 0;
  const noAccounts = () => store.get().connections.every(hidden);
  // The first account connected turns AI on, saved together with it. Called as connecting
  // starts, since only someone without an account is told so; what it returns gives the change
  // to save. An account there at either end, or the switch set meanwhile, leaves it alone.
  const turningOn = () => {
    const startedEmpty = noAccounts();
    const version = enabledVersion;
    return (): Partial<AiStored> =>
      startedEmpty && noAccounts() && version === enabledVersion
        ? { preferences: { ...store.get().preferences, enabled: true } }
        : {};
  };
  const changed = () => {
    const next = state();
    if (!disposed) onChange(next);
    return next;
  };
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
    if (disposed || !connection(id)) return;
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
  // Notes a failure. Only a refused key or sign-in changes the connection itself.
  const failed = (id: string, error: unknown) =>
    patchConnection(id, (old) => {
      const lastError = toAiErrorInfo(error);
      return {
        ...old,
        lastError,
        status:
          lastError.code !== "auth_invalid"
            ? old.status
            : old.authKind === "api_key"
              ? "error"
              : "expired",
      };
    });

  // Whether there was a refresh, as opposed to a list that wasn't due.
  async function refreshOne(id: string, force: boolean): Promise<boolean> {
    const outcome = await catalog.refresh(id, { force });
    if (outcome.status === "refreshed")
      patchConnection(
        id,
        (old) =>
          // A concurrent model refresh that finished after expiry must never mark the sign-in ready.
          old.status === "expired"
            ? old
            : {
                ...ready(old),
                lastRefreshedAt: outcome.refreshedAt,
                modelCount: outcome.models.length,
              },
        outcome.models,
      );
    // Being cancelled says nothing about the connection.
    else if (outcome.status === "failed" && toAiErrorInfo(outcome.error).code !== "cancelled")
      failed(id, outcome.error);
    return outcome.status !== "skipped";
  }

  async function refreshModels(
    connectionId?: string,
    { force = false }: { force?: boolean } = {},
  ): Promise<AiState> {
    if (connectionId !== undefined) checkId(connectionId, "connectionId");
    checkFlag(force, "force");
    const { connections, preferences } = store.get();
    const asked = connectionId === undefined ? undefined : connection(connectionId);
    if (asked && hidden(asked)) throw notHere(asked.authKind);
    // Turned off, Cal contacts providers only when asked to.
    if (disposed || (!preferences.enabled && !force)) return state();
    const before = catalog.refreshing;
    const refreshes = connections
      .filter((each) => (connectionId === undefined ? !hidden(each) : each.id === connectionId))
      .map(({ id }) => refreshOne(id, force));
    if (catalog.refreshing.some((id) => !before.includes(id))) changed();
    const refreshed = await Promise.all(refreshes);
    return refreshed.includes(true) ? changed() : state();
  }

  async function connectApiKey(input: {
    provider: ByokProviderId;
    apiKey: string;
    label?: string;
  }): Promise<AiConnectionPublic> {
    checkObject(input, "connection");
    checkId(input.provider, "provider");
    checkText(input.apiKey, "apiKey");
    if (input.label !== undefined) checkText(input.label, "label");
    const { provider, label } = input;
    const adapter = byokAdapter(provider);
    if (!adapter) throw new AiError("provider_error", "Cal can't connect to this provider.");
    const apiKey = input.apiKey.trim();
    // Anything else can't go in a header.
    if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new AiError("auth_invalid");
    // Labels are stored and shown as plain text.
    if (label !== undefined && (containsKey(label, apiKey) || looksLikeSecret(label)))
      throw new AiError("provider_error", "Label cannot contain an API key.");
    if (!vault.available()) throw new AiError("vault_unavailable");
    if (disposed) throw new AiError("cancelled");
    const turnedOn = turningOn();

    // Connecting the same key again updates its connection.
    const sameKey = store.get().connections.find((each) => {
      if (each.provider !== provider || each.authKind !== "api_key") return false;
      try {
        return keyFor(each) === apiKey;
      } catch {
        return false;
      }
    });
    const listedAs = sameKey?.id ?? randomUUID();
    // Throws if the vault can't be read, before the key goes anywhere: it couldn't be kept.
    if (!sameKey) vault.get(listedAs);
    const abort = new AbortController();
    const { signal } = abort;
    const attempt = { provider, apiKey, id: sameKey?.id, abort };
    connecting.add(attempt);
    let listed: CatalogModel[];
    try {
      listed = await withDeadline(
        CATALOG_TIMEOUT_MS,
        signal,
        (inner) => adapter.listModels({ apiKey, connectionId: listedAs, fetch, signal: inner }),
        { connectionId: listedAs },
      );
    } finally {
      connecting.delete(attempt);
    }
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
    const { authKind } = connected;
    vault.set(id, JSON.stringify({ provider, authKind, apiKey }));
    const { connections, cache } = store.get();
    try {
      store.update({
        connections: existing
          ? connections.map((each) => (each.id === id ? connected : each))
          : [...connections, connected],
        cache: { ...cache, models: { ...cache.models, [id]: models } },
        ...turnedOn(),
      });
    } catch (error) {
      // Without its connection the key could never be removed.
      if (!existing) vault.delete(id);
      throw error;
    }
    // This list is newer than any refresh under way, and the key works: no need to wait.
    catalog.cancel(id);
    for (const other of connecting)
      if (other.provider === provider && other.apiKey === apiKey) other.id = id;
    changed();
    return connected;
  }

  // Saves a connection that signs in, in place of what it was. Without `models` it fetches
  // them, but doesn't wait: the account is connected, and there is no more sign-in to cancel.
  function connected(
    next: AiConnectionPublic,
    turnedOn: ReturnType<typeof turningOn>,
    models?: CatalogModel[],
  ): AiConnectionPublic {
    const { id } = next;
    const { connections, cache } = store.get();
    store.update({
      connections: connection(id)
        ? connections.map((each) => (each.id === id ? next : each))
        : [...connections, next],
      ...(models && { cache: { ...cache, models: { ...cache.models, [id]: models } } }),
      ...turnedOn(),
    });
    catalog.cancel(id);
    // Tells the windows of the account and its refresh at once. A list that doesn't come shows
    // on the connection; one that can't be saved only ends the refresh.
    if (!models) void refreshModels(id, { force: true }).catch(() => void changed());
    else changed();
    return next;
  }

  // Signs in with ChatGPT in the browser. With an id, signs that connection in again.
  async function connectChatGpt(connectionId?: string): Promise<AiConnectionPublic> {
    if (!chatGptOAuth) throw notHere("chatgpt_plan");
    if (connectionId !== undefined) checkId(connectionId, "connectionId");
    const renewed = connectionId === undefined ? undefined : connection(connectionId);
    if (connectionId !== undefined && renewed?.authKind !== "chatgpt_plan")
      throw new AiError("provider_error", "This connection doesn't use ChatGPT.");
    if (!vault.available()) throw new AiError("vault_unavailable");
    if (disposed) throw new AiError("cancelled");
    const turnedOn = turningOn();
    const newId = randomUUID();
    // Throws if the vault can't be read, before anyone signs in: it couldn't be kept.
    const old = parseChatGptSecret(vault.get(renewed?.id ?? newId));
    // The connection's name for itself (its email) proves nothing, so what is there stays.
    if (renewed && !old)
      throw new AiError(
        "auth_invalid",
        "Cal can't tell which ChatGPT account this connection was. Remove it, then sign in again.",
        { connectionId: renewed.id },
      );
    const setHost = (patch: Partial<AiStored["chatgpt"]>) =>
      store.update({ chatgpt: { ...store.get().chatgpt, ...patch } });
    const { hostId = `urn:uuid:${randomUUID()}`, registration } = store.get().chatgpt;
    setHost({ hostId });
    const unfinished = old ? undefined : registration;

    return signingInAs(renewed?.id, async (signal) => {
      const { secret, email } = await signInWithChatGpt({
        hostId,
        clientId: old?.clientId ?? unfinished?.clientId,
        consent: old ? !allowsPlan(old) : unfinished?.consent,
        loginHint: renewed?.accountLabel,
        saveClient: (clientId) => {
          // A client that still has to ask for permission does until a sign-in works.
          const consent = clientId === unfinished?.clientId && unfinished.consent;
          if (!old) setHost({ registration: { clientId, ...(consent && { consent }) } });
        },
        forgetClient: () => {
          if (!old) setHost({ registration: undefined });
        },
        openExternal,
        fetch,
        signal,
        now,
      });
      // Stopped, or its connection removed, while the answer was on its way.
      if (signal.aborted) throw new AiError("cancelled");
      // Two workspaces of one person share a subject, but each has a client of its own.
      const isFor = (saved: ChatGptSecret | undefined) =>
        saved?.clientId === secret.clientId && saved.subject === secret.subject;
      if (old && !isFor(old))
        throw new AiError(
          "auth_invalid",
          "That is another ChatGPT account. Add it as its own connection instead.",
        );
      if (!allowsPlan(secret)) {
        // Remembered, so the next sign-in asks for permission again.
        if (renewed && old)
          vault.set(renewed.id, JSON.stringify({ ...withoutTokens(old), scopes: secret.scopes }));
        else setHost({ registration: { clientId: secret.clientId, consent: true } });
        throw new AiError(
          "auth_invalid",
          "ChatGPT signed you in but didn't let Cal use your plan. Try again and allow it, or check that your plan includes this.",
        );
      }
      // Signing in to the same account again updates its connection.
      const existing =
        renewed ??
        store.get().connections.find((each) => {
          if (each.authKind !== "chatgpt_plan") return false;
          try {
            return isFor(parseChatGptSecret(vault.get(each.id)));
          } catch {
            // Whose it is can't be read, so it isn't taken for this one.
            return false;
          }
        });
      const id = existing?.id ?? newId;
      const accountLabel = email ?? existing?.accountLabel;
      // What is under way uses the sign-in this one replaces.
      tokens.forget(id);
      requests.cancelConnection(id);
      vault.set(id, JSON.stringify(secret));
      try {
        setHost({ registration: undefined });
        return connected(
          {
            id,
            provider: "chatgpt",
            authKind: "chatgpt_plan",
            label: existing?.label ?? PROVIDER_NAMES.chatgpt,
            ...(accountLabel && { accountLabel }),
            status: "ready",
            modelCount: existing?.modelCount ?? 0,
            createdAt: existing?.createdAt ?? now(),
          },
          turnedOn,
        );
      } catch (error) {
        // Without its connection the sign-in could never be removed.
        if (!connection(id)) vault.delete(id);
        throw error;
      }
    });
  }

  // Uses the Claude Code signed in on this Mac. It keeps its own sign-in, so there is
  // nothing for the vault, and only ever one such connection.
  async function connectClaudeAgent(): Promise<AiConnectionPublic> {
    if (!claude.enabled) throw notHere("claude_agent");
    if (disposed) throw new AiError("cancelled");
    const turnedOn = turningOn();
    const existing = store.get().connections.find(({ authKind }) => authKind === "claude_agent");
    const id = existing?.id ?? randomUUID();
    return signingInAs(existing?.id, async (signal) => {
      const { identity, models } = await withDeadline(CLAUDE_TIMEOUT_MS, signal, async (inner) => ({
        account: await claude.account(inner),
        ...(await claude.discover(id, inner)),
      }));
      return connected(
        {
          id,
          provider: "claude_agent",
          authKind: "claude_agent",
          label: existing?.label ?? "Claude Code",
          accountLabel: identity.email,
          claude: identity,
          status: "ready",
          lastRefreshedAt: now(),
          modelCount: models.length,
          createdAt: existing?.createdAt ?? now(),
        },
        turnedOn,
        models,
      );
    });
  }

  // Asks OpenAI to end a ChatGPT sign-in that is being removed here. Reads the vault and sends
  // the request before it returns, so the caller can delete the secret without waiting.
  // Resolves with whether there is nothing left to end.
  const revoke = async ({ id, authKind }: AiConnectionPublic): Promise<boolean> => {
    if (authKind !== "chatgpt_plan") return true;
    let secret: ChatGptSecret | undefined;
    try {
      secret = parseChatGptSecret(vault.get(id));
    } catch {
      // It can't be ended without its token, but it can still be removed.
    }
    if (!secret) return false;
    return revokeChatGpt(secret, fetch);
  };
  // The state after a removal, once OpenAI has answered (or hasn't in time).
  async function removed(revoking: Promise<boolean>[]): Promise<AiState> {
    changed();
    const confirmed = (await Promise.all(revoking)).every(Boolean);
    return confirmed ? state() : { ...state(), notice: NOT_REVOKED };
  }

  async function disconnect(connectionId: string): Promise<AiState> {
    checkId(connectionId, "connectionId");
    stopConnecting(connectionId);
    stopSigningIn(connectionId);
    tokens.forget(connectionId);
    requests.cancelConnection(connectionId);
    catalog.cancel(connectionId);
    const owner = connection(connectionId);
    const revoking = owner ? [revoke(owner)] : [];
    // The key goes first: if anything after this fails, it is gone all the same.
    vault.delete(connectionId);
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
    return removed(revoking);
  }

  // The connection a request should run on: its model's, or the only one there is to see.
  function ownerFor({ role, model }: AiRunRequest): AiConnectionPublic | undefined {
    const { connections, preferences } = store.get();
    const wanted = model ?? preferences.defaults[role]?.model;
    if (wanted) return connection(wanted.connectionId);
    const [only, ...others] = connections.filter((each) => !hidden(each));
    return others.length === 0 ? only : undefined;
  }

  // Why there is no model for a request.
  function noModel(request: AiRunRequest): AiError {
    const { role, model } = request;
    const chosen = store.get().preferences.defaults[role]?.model;
    const owner = ownerFor(request);
    if (owner && hidden(owner)) return notHere(owner.authKind);
    // Never another connection instead: that would bill another account.
    if (owner?.status === "expired")
      return new AiError(
        "auth_invalid",
        `Your ${PROVIDER_NAMES[owner.provider]} sign-in has expired. Reconnect it in Settings > AI.`,
        { connectionId: owner.id },
      );
    if (model) return new AiError("model_not_found", undefined, model);
    if (!chosen) return new AiError("model_not_found", "Choose a model in Settings > AI.");
    return new AiError(
      "model_not_found",
      connection(chosen.connectionId)
        ? "The selected model isn't available right now. Try again soon, or choose another model in Settings."
        : "Selected model's connection was disconnected. Choose another model in Settings.",
      chosen,
    );
  }

  async function run(
    request: AiRunRequest,
    onEvent: (event: AiStreamEvent) => void = () => undefined,
  ): Promise<AiCompletionResult> {
    checkRunRequest(request);
    const { requestId } = request;
    // No event for this one: windows would take it for the end of the request under way.
    if (requests.has(requestId))
      throw new AiError("provider_error", "This request is already running.");
    let signal: AbortSignal | undefined;
    let used: ModelRef | undefined;
    try {
      if (disposed) throw new AiError("cancelled");
      if (!store.get().preferences.enabled) throw new AiError("disabled");
      const selection = resolveModelSelection(state(), request.role, request);
      if (!selection) {
        // The list of the connection it should run on may be lost or out of date. One whose
        // sign-in has ended can't fetch it.
        const owner = ownerFor(request);
        if (owner && !hidden(owner) && owner.status !== "expired")
          void refreshModels(owner.id).catch(() => undefined);
        throw noModel(request);
      }
      const { model, effort } = selection;
      // Before the key is read: a missing one is this connection's error too.
      used = model;
      const owner = connection(model.connectionId);
      // A cached model that isn't its connection's: the list is wrong, so it is fetched again.
      if (owner?.provider !== model.provider || owner.authKind !== model.authKind)
        throw new AiError("model_not_found", undefined, model);
      const client = clientFor(owner);
      if (!client) throw new AiError("model_unsupported", undefined, model);
      const started = requests.start(requestId, model.connectionId);
      signal = started;
      const result = await withDeadline(
        RUN_TIMEOUT_MS,
        started,
        (inner) =>
          client.complete({
            model,
            request: { ...request, effort },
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
      if (signal) requests.finish(requestId);
    }
  }

  // The connections whose key may pay for a provider's audio API: only the user's own API keys.
  // A ChatGPT plan's sign-in never counts, whatever provider its connection claims.
  const audioKeyOwners = (wanted: AudioProviderId) =>
    store
      .get()
      .connections.filter(
        ({ provider, authKind, status }) =>
          provider === wanted && authKind === "api_key" && status === "ready",
      );

  return {
    state,
    // For main's transcription engines alone; no window can ask for these. Whether there is
    // a key they may use, without reading it.
    audioKeyStatus(provider: AudioProviderId): "ready" | "disabled" | "missing" {
      if (audioKeyOwners(provider).length === 0) return "missing";
      return store.get().preferences.enabled ? "ready" : "disabled";
    },
    audioApiKey(provider: AudioProviderId): string {
      if (disposed) throw new AiError("cancelled");
      if (!store.get().preferences.enabled) throw new AiError("disabled");
      const [owner] = audioKeyOwners(provider);
      if (!owner)
        throw new AiError(
          "auth_invalid",
          `Add an ${provider === "xai" ? "xAI" : "OpenAI"} API key in Settings > AI.`,
        );
      // Checks the vault's own record of whose key, and what kind, it is.
      return keyFor(owner);
    },
    setEnabled(enabled: boolean): AiState {
      checkFlag(enabled, "enabled");
      enabledVersion++;
      if (!enabled) {
        requests.cancelAll();
        catalog.cancelAll();
      }
      return setPreferences({ enabled });
    },
    // null goes back to letting Cal choose.
    setDefaultModel(role: AiRole, model: ModelRef | null, effort?: string): AiState {
      checkRole(role);
      if (model !== null) checkModelRef(model);
      if (effort !== undefined) checkText(effort, "effort");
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
    toggleFavorite(model: ModelRef): AiState {
      checkModelRef(model);
      const { connectionId, modelId } = model;
      const ref = { connectionId, modelId };
      const { favorites } = store.get().preferences;
      const others = favorites.filter((each) => !sameModelRef(each, ref));
      const starred = others.length < favorites.length;
      if (!starred && !connection(connectionId))
        throw new AiError("model_not_found", undefined, ref);
      return setPreferences({ favorites: starred ? others : [...favorites, ref] });
    },
    setPrivacy(patch: Partial<AiPrivacyPrefs>): AiState {
      checkPrivacy(patch);
      const { privacy } = store.get().preferences;
      return setPreferences({
        privacy: {
          includeEventTitles: patch.includeEventTitles ?? privacy.includeEventTitles,
          includeEventNotes: patch.includeEventNotes ?? privacy.includeEventNotes,
          shareAvailability: patch.shareAvailability ?? privacy.shareAvailability,
        },
      });
    },
    connectApiKey,
    connectChatGpt,
    connectClaudeAgent,
    // Gives up on the sign-in under way, if there is one.
    cancelConnect: () => stopSigningIn(),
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
    async clearAllConnections(): Promise<AiState> {
      stopConnecting();
      stopSigningIn();
      tokens.forget();
      requests.cancelAll();
      catalog.cancelAll();
      const revoking = store.get().connections.map(revoke);
      vault.clear();
      const { preferences, chatgpt } = store.get();
      store.update({
        chatgpt: { hostId: chatgpt.hostId },
        connections: [],
        cache: emptyAiCache(),
        preferences: { ...preferences, defaults: {}, favorites: [] },
      });
      return removed(revoking);
    },
    // `onEvent` gets the text as it comes (for `stream`), then one "done" or "error".
    run,
    cancel(requestId: string) {
      checkId(requestId, "requestId");
      requests.cancel(requestId);
    },
    // Stops everything, for quitting.
    dispose() {
      disposed = true;
      stopConnecting();
      stopSigningIn();
      tokens.forget();
      requests.cancelAll();
      catalog.cancelAll();
    },
  };
}
