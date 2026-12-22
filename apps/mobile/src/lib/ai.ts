import {
  type AiConnectionPublic,
  type AiPrivacyPrefs,
  type AiRole,
  type AiState,
  type ByokProviderId,
  humanizeModelId,
  type ModelRef,
  PROVIDER_NAMES,
  sameModelRef,
  toAiErrorInfo,
} from "@cal/ai";
import { useEffect, useSyncExternalStore } from "react";
import { Alert } from "react-native";
import { ai } from "../data/ai";

/*
 * AI for the sheets: its state, the changes they can ask for, and the words for showing
 * connections, models and errors (the Mac's are in renderer/src/lib/ai.ts).
 */

export const useAiState = (): AiState => useSyncExternalStore(ai.subscribe, ai.state);

// Fetches the model lists that are due when a sheet that shows them opens, or when AI is
// turned on in it. Quiet: a list that couldn't be fetched shows on its connection.
export function useFreshModels({ enabled }: AiState) {
  useEffect(() => {
    if (enabled) void ai.refreshModels().catch(() => undefined);
  }, [enabled]);
}

export const aiErrorMessage = (error: unknown) => toAiErrorInfo(error).message;

// Runs a change, with an alert if it fails.
async function attempt(change: () => unknown) {
  try {
    await change();
  } catch (error) {
    Alert.alert("Couldn't change AI settings", aiErrorMessage(error));
  }
}

export const aiActions = {
  setEnabled: (enabled: boolean) => attempt(() => ai.setEnabled(enabled)),
  setDefaultModel: (role: AiRole, model: ModelRef, effort?: string) =>
    attempt(() => ai.setDefaultModel(role, model, effort)),
  toggleFavorite: (model: ModelRef) => attempt(() => ai.toggleFavorite(model)),
  setPrivacy: (patch: Partial<AiPrivacyPrefs>) => attempt(() => ai.setPrivacy(patch)),
  // Rejects with an AiError, for the form to show beside the key.
  connectApiKey: (input: { provider: ByokProviderId; apiKey: string; label?: string }) =>
    ai.connectApiKey(input),
  disconnect: (connectionId: string) => attempt(() => ai.disconnect(connectionId)),
  // Fetches the lists now: one connection's, or all of them.
  refresh: (connectionId?: string) =>
    attempt(() => ai.refreshModels(connectionId, { force: true })),
  clearCache: () => attempt(() => ai.clearCache()),
  clearAllConnections: () => attempt(() => ai.clearAllConnections()),
};

// "OpenAI", or "OpenAI · Work" once it has a label of its own.
export function connectionName({ provider, label }: AiConnectionPublic): string {
  const name = PROVIDER_NAMES[provider];
  return label && label !== name ? `${name} · ${label}` : name;
}

// Whose account a connection is, in one short piece: "sam@example.com", "Work", or "…72F9"
// for a key without a label. Two connections with one label get their key's end as well.
export function connectionIdentity(
  connection: AiConnectionPublic,
  connections: readonly AiConnectionPublic[] = [],
): string {
  const { id, provider, keyHint } = connection;
  const named = (each: AiConnectionPublic) =>
    each.accountLabel || (each.label !== PROVIDER_NAMES[each.provider] && each.label);
  const name = named(connection);
  if (!name) return keyHint || PROVIDER_NAMES[provider];
  const shared = connections.some(
    (each) => each.id !== id && each.provider === provider && named(each) === name,
  );
  return shared && keyHint ? `${name} ${keyHint}` : name;
}

// The same with its provider: "OpenAI …72F9".
export function connectionOrigin(
  connection: AiConnectionPublic,
  connections?: readonly AiConnectionPublic[],
): string {
  const provider = PROVIDER_NAMES[connection.provider];
  const identity = connectionIdentity(connection, connections);
  return identity === provider ? provider : `${provider} ${identity}`;
}

// The end of a key as VoiceOver should say it: "…72F9" is "ending in 72F9".
export const spokenHint = (text: string) => text.replace(/…(?=\w)/, "ending in ");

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

// What a row that opens the picker says: the model and who pays for it. A connection that is gone or has expired can't run
// the model.
export function chosenModelText(state: AiState, value: ModelRef | undefined) {
  if (!value) return { text: "Choose model", disconnected: false };
  const connection = state.connections.find(({ id }) => id === value.connectionId);
  if (!connection || connection.status === "disconnected" || connection.status === "expired")
    return { text: "Reconnect or choose", disconnected: true };
  const model = state.models.find((each) => sameModelRef(each, value));
  const name = model?.displayName ?? humanizeModelId(value.modelId);
  const origin = connectionOrigin(connection, state.connections);
  return { text: `${name} · ${origin} · API key`, disconnected: false };
}
