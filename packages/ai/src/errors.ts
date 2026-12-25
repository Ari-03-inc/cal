export type AiErrorCode =
  | "auth_invalid"
  | "quota_exceeded"
  | "rate_limited"
  | "model_not_found"
  | "model_unsupported"
  | "network"
  | "timeout"
  | "cancelled"
  | "invalid_output"
  | "vault_unavailable"
  | "disabled"
  | "provider_error";

// An AiError as plain JSON, safe to store, log and send to a window.
export interface AiErrorInfo {
  code: AiErrorCode;
  message: string;
  retryAfterMs?: number;
  status?: number;
  connectionId?: string;
  modelId?: string;
}

const MESSAGES: Record<AiErrorCode, string> = {
  auth_invalid: "The provider didn't accept this API key.",
  quota_exceeded: "This account is out of credit or has reached its usage limit.",
  rate_limited: "The provider is getting too many requests. Try again shortly.",
  model_not_found: "This model isn't available on this connection.",
  model_unsupported: "This model can't do what was asked.",
  network: "Couldn't reach the provider.",
  timeout: "The provider took too long to answer.",
  cancelled: "Cancelled.",
  invalid_output: "The model's answer couldn't be read.",
  vault_unavailable: "This device can't store keys securely right now.",
  disabled: "AI in Cal is off. Turn it on in Settings > AI.",
  provider_error: "The provider had a problem with this request.",
};

// What keys and tokens look like: OpenAI and Anthropic (sk-), xAI (xai-), Google (AIza, AQ.,
// ya29.), JWTs, and anything written as a credential.
const SECRETS: readonly [RegExp, string][] = [
  [/\bBearer\s+[^\s"',;]+/gi, "Bearer [redacted]"],
  [
    /((?:x-api-key|x-goog-api-key|api[_-]?key|access[_-]?token|authorization)["']?\s*[:=]\s*["']?)(?!Bearer\b)[^\s"',;&]+/gi,
    "$1[redacted]",
  ],
  [/([?&]key=)[^\s"'&]+/gi, "$1[redacted]"],
  [/\b(?:sk|xai)-[A-Za-z0-9_*.-]{4,}/g, "[redacted]"],
  [/\bAIza[A-Za-z0-9_-]{10,}/g, "[redacted]"],
  [/\b(?:AQ|ya29)\.[A-Za-z0-9_-]{10,}/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?/g, "[redacted]"],
];

// `text` without anything that looks like a key or token, or that is `secret` itself.
export function redactSecrets(text: string, secret?: string): string {
  const known = secret ? text.replaceAll(secret, "[redacted]") : text;
  return SECRETS.reduce((clean, [pattern, mask]) => clean.replace(pattern, mask), known);
}

// Whether `text` has something shaped like a key or token in it.
export const looksLikeSecret = (text: string) => redactSecrets(text) !== text;

// Whether `text` has this very key in it, even if spaced out, in other letter case or in
// look-alike full-width characters.
export function containsKey(text: string, apiKey: string): boolean {
  const plain = (each: string) =>
    each
      .normalize("NFKC")
      .replace(/[\s\p{Cf}]/gu, "")
      .toLowerCase();
  return plain(text).includes(plain(apiKey));
}

interface AiErrorOptions {
  retryAfterMs?: number;
  status?: number;
  connectionId?: string;
  modelId?: string;
  // For debugging in the process that threw. Never serialized.
  cause?: unknown;
}

export class AiError extends Error {
  readonly code: AiErrorCode;
  readonly retryAfterMs?: number;
  readonly status?: number;
  readonly connectionId?: string;
  readonly modelId?: string;

  constructor(code: AiErrorCode, message = MESSAGES[code], options: AiErrorOptions = {}) {
    super(
      redactSecrets(message),
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "AiError";
    this.code = code;
    this.retryAfterMs = options.retryAfterMs;
    this.status = options.status;
    this.connectionId = options.connectionId;
    this.modelId = options.modelId;
  }
}

// Any thrown value as plain JSON. An error Cal didn't make could say anything, so only its
// kind is reported.
export function toAiErrorInfo(error: unknown): AiErrorInfo {
  if (!(error instanceof AiError))
    return { code: "provider_error", message: MESSAGES.provider_error };
  const { code, message, retryAfterMs, status, connectionId, modelId } = error;
  return {
    code,
    message: redactSecrets(message),
    ...(retryAfterMs !== undefined && { retryAfterMs }),
    ...(status !== undefined && { status }),
    ...(connectionId !== undefined && { connectionId }),
    ...(modelId !== undefined && { modelId }),
  };
}
