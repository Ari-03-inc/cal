import type { AiErrorInfo } from "./errors";

/*
 * What Cal knows about AI connections and models. Model ids and effort levels are always
 * plain strings that came from a provider's own list, so a model released tomorrow works
 * without an app update.
 */

// A model as one connection offers it. The same model on a ChatGPT plan and on an API key
// differs in price, limits and options, so an id alone never names one.
export interface ModelRef {
  connectionId: string;
  modelId: string;
}

export type ProviderId = "openai" | "anthropic" | "gemini" | "xai" | "chatgpt" | "claude_agent";
// The providers that take the user's own API key.
export type ByokProviderId = "openai" | "anthropic" | "gemini" | "xai";
export type AuthKind = "api_key" | "chatgpt_plan" | "claude_agent";

// The Claude account a connection was made with, as Claude Code reports it. A request runs
// only while Claude Code is still signed in to the same one.
export interface ClaudeIdentity {
  email: string;
  organization?: string;
  subscriptionType: string;
  tokenSource?: string;
  apiProvider: string;
}

// A connection as any window may see it. Its secret stays in the vault.
export interface AiConnectionPublic {
  id: string;
  provider: ProviderId;
  authKind: AuthKind;
  label: string;
  accountLabel?: string;
  claude?: ClaudeIdentity;
  // The end of the API key, e.g. "…72F9".
  keyHint?: string;
  // "error" means the provider refused the key; being offline doesn't change the status.
  status: "ready" | "error" | "expired" | "disconnected";
  lastError?: AiErrorInfo;
  // Epoch milliseconds, like every time here.
  lastRefreshedAt?: number;
  modelCount: number;
  createdAt: number;
}

export interface ModelCapabilities {
  streaming: boolean;
  // Whether the provider can hold a reply to a JSON Schema. Without it, the schema goes in
  // the instructions.
  structuredOutputs: boolean;
  // In the provider's own words and order, lowest first. Empty: it can't be set.
  effortLevels: readonly string[];
  // What the provider uses when a request doesn't say.
  defaultEffort?: string;
  contextWindow?: number;
  // The longest answer the model can give, thinking included, when its list says.
  maxOutputTokens?: number;
  // Whether it takes Anthropic's "adaptive" thinking. Unset is no.
  adaptiveThinking?: boolean;
  // Whether these come from the provider or from Cal's table, rather than a cautious guess.
  verified: boolean;
}

export interface CatalogModel extends ModelRef {
  provider: ProviderId;
  authKind: AuthKind;
  // What an alias (`sonnet`) currently points to.
  resolvedModelId?: string;
  displayName: string;
  description?: string;
  capabilities: ModelCapabilities;
  // Its place in the connection's list.
  sortOrder: number;
  deprecated?: boolean;
}

// Fast: Quick Entry and simple edits. Smart: planning and questions.
export type AiRole = "fast" | "smart";

export interface RoleSelection {
  model: ModelRef;
  // Left out: the provider's default ("Auto").
  effort?: string;
}

// What a request may include beyond the user's own words. All off until turned on.
export interface AiPrivacyPrefs {
  includeEventTitles: boolean;
  includeEventNotes: boolean;
  shareAvailability: boolean;
}

export interface AiPreferences {
  enabled: boolean;
  // A default stays when its connection is removed, and then runs nothing: only the user may
  // move a role to another account.
  defaults: Partial<Record<AiRole, RoleSelection>>;
  favorites: readonly ModelRef[];
  privacy: AiPrivacyPrefs;
}

// Everything a window needs to draw AI settings and the model picker. No secrets.
export interface AiState {
  enabled: boolean;
  connections: readonly AiConnectionPublic[];
  models: readonly CatalogModel[];
  preferences: AiPreferences;
  // Ids of connections whose models are being fetched.
  refreshing: readonly string[];
  // Whether this device can keep keys encrypted; without it nothing can be connected.
  vaultAvailable: boolean;
  // Whether this build may use the Claude Code signed in on this Mac. Off in builds that are
  // handed out: Anthropic doesn't allow other apps to offer it.
  claudeAgentEnabled: boolean;
  // Whether this build may offer "Sign in with ChatGPT". Off in builds that are handed out
  // until Cal has an open-source license and OpenAI has confirmed it may.
  chatGptOAuthEnabled: boolean;
  // Something to tell whoever made this change; only on the answer to their call.
  notice?: string;
}

export interface AiRunRequest {
  // Made by the caller; names the request in stream events and `cancel`.
  requestId: string;
  role: AiRole;
  // For this request only; by default the role's model.
  model?: ModelRef;
  effort?: string;
  system: string;
  prompt: string;
  // Asks for JSON. Every object needs `additionalProperties: false` and all of its keys in
  // `required` (see `strictJsonSchema`).
  schema?: { name: string; schema: Record<string, unknown> };
  // Sends the text as it is written, as "delta" events. Off by default.
  stream?: boolean;
}

export interface AiCompletionResult {
  text: string;
  // Set when the request had a schema: `text`, parsed. Cal knows it is a JSON object, but
  // whoever asked still has to check its shape.
  json?: unknown;
  model: ModelRef;
  usage?: { inputTokens?: number; outputTokens?: number };
}

// Each request ends with exactly one "done" or "error".
export type AiStreamEvent =
  | { requestId: string; kind: "delta"; text: string }
  | { requestId: string; kind: "done"; result: AiCompletionResult }
  | { requestId: string; kind: "error"; error: AiErrorInfo };
