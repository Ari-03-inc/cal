import {
  type AiConnectionPublic,
  type AiErrorInfo,
  type AiPrivacyPrefs,
  type AiRole,
  type AiState,
  type AuthKind,
  humanizeModelId,
  type ModelRef,
  PROVIDER_NAMES,
  type ProviderId,
  sameModelRef,
} from "@cal/ai";
import { useEffect, useState } from "react";
import { showToast } from "./toast";

/*
 * AI as this window sees it: the state main keeps (main/ai), the changes a window can ask
 * for, and the words for showing connections, models and errors. No keys here: they only
 * pass through the Add API key form on their way to main.
 */

// The current AI state, kept up to date. `state` is null until it has loaded, or if main
// couldn't say.
export function useAiState(): { state: AiState | null; loading: boolean } {
  const [value, setValue] = useState<{ state: AiState | null; loading: boolean }>({
    state: null,
    loading: true,
  });
  useEffect(() => {
    // A change is newer than the answer to `state()`, so it wins even if it comes first.
    let settled = false;
    const settle = (state: AiState | null) => {
      settled = true;
      setValue({ state, loading: false });
    };
    const stop = window.cal.ai.onChange(settle);
    window.cal.ai.state().then(
      (state) => {
        if (!settled) settle(state);
      },
      () => {
        if (!settled) settle(null);
      },
    );
    return () => {
      settled = true;
      stop();
    };
  }, []);
  return value;
}

// Runs a change, with a toast if it fails or has something to say. The new state arrives through `onChange`.
// Resolves with whether it worked.
const attempt = (change: Promise<AiState>) =>
  change.then(
    ({ notice }) => {
      if (notice) showToast(notice);
      return true;
    },
    (error: unknown) => {
      showToast(aiErrorMessage(error));
      return false;
    },
  );

// Changes from a control that has no place of its own for an error. (`connectApiKey` does,
// so its form calls the bridge itself.)
export const aiActions = {
  setEnabled: (enabled: boolean) => attempt(window.cal.ai.setEnabled(enabled)),
  setDefaultModel: (role: AiRole, { connectionId, modelId }: ModelRef, effort?: string) =>
    attempt(window.cal.ai.setDefaultModel(role, { connectionId, modelId }, effort)),
  toggleFavorite: ({ connectionId, modelId }: ModelRef) =>
    attempt(window.cal.ai.toggleFavorite({ connectionId, modelId })),
  setPrivacy: (patch: Partial<AiPrivacyPrefs>) => attempt(window.cal.ai.setPrivacy(patch)),
  disconnect: (connectionId: string) => attempt(window.cal.ai.disconnect(connectionId)),
  // Fetches the lists now: one connection's, or all of them.
  refresh: (connectionId?: string) =>
    attempt(window.cal.ai.refreshModels(connectionId, { force: true })),
  clearCache: () => attempt(window.cal.ai.clearCache()),
  clearAllConnections: () => attempt(window.cal.ai.clearAllConnections()),
};

// Fetches the model lists that are due. Quiet: nobody asked, and a list that couldn't be
// fetched shows on its connection.
export const refreshStaleModels = () => void window.cal.ai.refreshModels().catch(() => undefined);

// Fetches the lists that came due while the Mac was offline. For the main window, once.
export function useAiOnlineRefresh() {
  useEffect(() => {
    const online = () =>
      void window.cal.ai.state().then(
        ({ enabled }) => enabled && refreshStaleModels(),
        () => undefined,
      );
    window.addEventListener("online", online);
    return () => window.removeEventListener("online", online);
  }, []);
}

const isAiErrorInfo = (error: unknown): error is AiErrorInfo =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  typeof error.code === "string" &&
  "message" in error &&
  typeof error.message === "string";

// What to tell the user. A failed AI call rejects with an AiErrorInfo, whose message is
// written for them; anything else is a fault in Cal and isn't quoted.
export function aiErrorMessage(error: unknown): string {
  if (!isAiErrorInfo(error)) return "Something went wrong. Try again.";
  if (error.code === "vault_unavailable")
    return "Cal can't reach encrypted storage (macOS Keychain), so keys can't be saved or read.";
  return error.message;
}

export const providerName = (provider: ProviderId) => PROVIDER_NAMES[provider];

// Who pays: the user's subscription, or the account behind an API key.
export const authBadge = (authKind: AuthKind) => (authKind === "api_key" ? "API key" : "Plan");

// The same where accounts are listed, in full.
export const accountBadge = (authKind: AuthKind) =>
  authKind === "chatgpt_plan"
    ? "ChatGPT plan"
    : authKind === "claude_agent"
      ? "Claude plan"
      : "API key";

// "OpenAI", or "OpenAI · Work" once it has a label of its own.
export function connectionName({ provider, label }: AiConnectionPublic): string {
  const name = providerName(provider);
  return label && label !== name ? `${name} · ${label}` : name;
}

// What tells two connections to one provider apart: the account, or the key's last letters.
export const connectionAccount = ({ accountLabel, keyHint }: AiConnectionPublic) =>
  accountLabel ?? keyHint;

// Whose account a connection is, in one short piece: "sam@example.com", "Work", or "…72F9"
// for a key without a label. Two connections with the same name get their key's end (or a
// distinct label / short id tag for OAuth workspaces without key hints) to tell them apart.
export function connectionIdentity(
  connection: AiConnectionPublic,
  connections: readonly AiConnectionPublic[] = [],
): string {
  const { id, provider, keyHint, label } = connection;
  const named = (each: AiConnectionPublic) =>
    each.accountLabel || (each.label !== providerName(each.provider) && each.label);
  const name = named(connection);
  if (!name) return keyHint || providerName(provider);
  const shared = connections.some(
    (each) => each.id !== id && each.provider === provider && named(each) === name,
  );
  if (!shared) return name;
  if (keyHint) return `${name} ${keyHint}`;
  const customLabel = label !== providerName(provider) && label !== name ? label : undefined;
  const tag = customLabel ?? `#${id.slice(-4).toUpperCase()}`;
  return `${name} (${tag})`;
}

// The same with its provider: "OpenAI …72F9".
export function connectionOrigin(
  connection: AiConnectionPublic,
  connections?: readonly AiConnectionPublic[],
): string {
  const provider = providerName(connection.provider);
  const identity = connectionIdentity(connection, connections);
  return identity === provider ? provider : `${provider} ${identity}`;
}

// Whether the provider's name alone doesn't say which connection it is.
export const sharesProvider = (
  { id, provider }: AiConnectionPublic,
  connections: readonly AiConnectionPublic[],
) => connections.some((each) => each.id !== id && each.provider === provider);

const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"}`;

export const modelCountText = (count: number) => plural(count, "model");

// When a model list was fetched, e.g. "Refreshed 5 minutes ago". The times are real ones,
// not the fixture clock's.
export function refreshedText(at: number | undefined, now = Date.now()): string {
  if (at === undefined) return "Not refreshed yet";
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "Refreshed just now";
  if (minutes < 60) return `Refreshed ${plural(minutes, "minute")} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Refreshed ${plural(hours, "hour")} ago`;
  return `Refreshed ${plural(Math.floor(hours / 24), "day")} ago`;
}

// A level in words: "Medium". Levels are the provider's own, so any string can come.
export const effortName = (level: string) =>
  level === "xhigh" ? "Extra high" : level.charAt(0).toUpperCase() + level.slice(1);

// What is chosen, for a picker's button. A connection that is gone or has
// expired can't run the model.
export type ChosenModel =
  | { kind: "unset" }
  | { kind: "disconnected" }
  | { kind: "model"; name: string; connection: AiConnectionPublic };

export function chosenModel(state: AiState, value: ModelRef | undefined): ChosenModel {
  if (!value) return { kind: "unset" };
  const connection = state.connections.find(({ id }) => id === value.connectionId);
  if (!connection || connection.status === "disconnected" || connection.status === "expired")
    return { kind: "disconnected" };
  const model = state.models.find((each) => sameModelRef(each, value));
  // Without its list (a cleared cache) the id still says which one it is.
  return { kind: "model", name: model?.displayName ?? humanizeModelId(value.modelId), connection };
}
