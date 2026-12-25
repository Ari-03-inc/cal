import { AiError, type AiErrorCode, redactSecrets } from "../errors";
import { asList, asObject, asText, type Json } from "./json";
import type { FetchLike } from "./types";

// Who a request is for, so its errors can say, and the key they must never contain.
export interface RequestContext {
  apiKey: string;
  fetch: FetchLike;
  signal?: AbortSignal;
  connectionId: string;
  modelId?: string;
}

const MESSAGE_LIMIT = 300;
const MAX_PAGES = 50;

// The wait in a Retry-After header: seconds, or a date.
export function parseRetryAfter(header: string | null, now = Date.now()): number | undefined {
  // Blank isn't a wait of 0 seconds, which is how `Number` reads it.
  const value = header?.trim();
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds >= 0 ? Math.ceil(seconds * 1000) : undefined;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

function errorCode(
  status: number | undefined,
  words: string,
  message: string,
  hasModel: boolean,
): AiErrorCode {
  // Gemini and xAI answer a wrong key with 400.
  const badKey =
    /API_KEY_INVALID|invalid_api_key|authentication_error/i.test(words) ||
    /api key[^.]*(not valid|invalid|expired)|(invalid|incorrect) api key/i.test(message);
  const outOfCredit =
    status === 402 ||
    /insufficient_quota|billing|usage_limit_exceeded/i.test(words) ||
    /credit balance|out of credits?|spending limit/i.test(message);
  // Gemini uses one status and one message for both; the quota's name says which ran out.
  const dailyQuota = /PerDay/i.test(words);

  // ChatGPT plans have their own words for what an API key can't run into.
  if (/subscription_sharing_unsupported_capability/i.test(words)) return "model_unsupported";
  if (hasModel && (/model_not_found/i.test(words) || status === 404)) return "model_not_found";
  if (badKey || status === 401) return "auth_invalid";
  if (status === 429 || /rate_limit|RESOURCE_EXHAUSTED/i.test(words))
    return outOfCredit || dailyQuota ? "quota_exceeded" : "rate_limited";
  if (outOfCredit) return "quota_exceeded";
  if (status === 403) return "auth_invalid";
  if (status === 408 || status === 504) return "timeout";
  if (status === 400 && /model/i.test(message) && /not support|unsupported/i.test(message))
    return "model_unsupported";
  return "provider_error";
}

// A provider's error, from an HTTP response or from the middle of a stream.
export function providerError(
  context: RequestContext,
  body: unknown,
  response?: Response,
): AiError {
  const outer = asObject(body);
  const inner = typeof outer.error === "object" ? asObject(outer.error) : outer;
  const details = asList(inner.details);
  const message = asText(inner.message) ?? asText(outer.error) ?? "";
  const words = [
    inner.code,
    inner.type,
    inner.status,
    ...details.flatMap((detail) => [
      detail.reason,
      ...asList(detail.violations).map((each) => each.quotaId),
    ]),
  ]
    .filter((word) => typeof word === "string")
    .join(" ");
  const code = errorCode(response?.status, words, message, context.modelId !== undefined);
  // Gemini puts the wait in the body, as "34s".
  const delay = details.map((detail) => asText(detail.retryDelay)).find(Boolean);
  const retryAfterMs =
    parseRetryAfter(response?.headers.get("retry-after") ?? null) ??
    parseRetryAfter(delay?.replace(/s$/, "") ?? null);
  // Redacted before it is cut, so half a key can't slip through.
  const said = redactSecrets(message, context.apiKey).slice(0, MESSAGE_LIMIT);
  return new AiError(code, said || undefined, {
    status: response?.status,
    retryAfterMs,
    connectionId: context.connectionId,
    modelId: context.modelId,
  });
}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

// Sends a request and gives back a good response, or throws what went wrong. What `fetch`
// itself throws can quote the headers, key included, so none of it is passed on.
export async function send(
  context: RequestContext,
  url: string,
  init: { headers: Record<string, string>; body?: Json },
): Promise<Response> {
  const { signal, connectionId, modelId } = context;
  const failed = () =>
    new AiError(signal?.aborted ? "cancelled" : "network", undefined, { connectionId, modelId });
  if (signal?.aborted) throw failed();
  const response = await context
    .fetch(url, {
      method: init.body ? "POST" : "GET",
      headers: { ...init.headers, ...(init.body && { "content-type": "application/json" }) },
      ...(init.body && { body: JSON.stringify(init.body) }),
      // A redirect would take the key's header along to wherever it points.
      redirect: "error",
      ...(signal && { signal }),
    })
    .catch(() => {
      throw failed();
    });
  if (response.ok) return response;
  const body = await response.text().catch(() => "");
  if (signal?.aborted) throw failed();
  throw providerError(context, parse(body), response);
}

export async function readJson(context: RequestContext, response: Response): Promise<Json> {
  const { signal, connectionId, modelId } = context;
  const body = await response.text().catch(() => {
    throw new AiError(signal?.aborted ? "cancelled" : "network", undefined, {
      connectionId,
      modelId,
    });
  });
  const value = parse(body);
  if (typeof value === "object" && value !== null) return asObject(value);
  throw new AiError("provider_error", undefined, { connectionId, modelId });
}

const malformedList = ({ connectionId }: RequestContext) =>
  new AiError("provider_error", "The provider's list of models couldn't be read.", {
    connectionId,
  });

// The list a page must have, and every entry must be a record with its required id field.
// Without this, a malformed page or `[null, {}]` would pass for an empty model list.
export function listIn(
  context: RequestContext,
  page: Json,
  field: string,
  idField: "id" | "name" | "slug" = "id",
): Json[] {
  const items = page[field];
  if (!Array.isArray(items)) throw malformedList(context);
  const records: Json[] = [];
  for (const item of items) {
    if (typeof item !== "object" || item === null || Array.isArray(item))
      throw malformedList(context);
    const record = asObject(item);
    if (!asText(record[idField])) throw malformedList(context);
    records.push(record);
  }
  return records;
}

// Every page of a list, or an error: part of a list never passes for all of it. `next` gives
// the following page's URL, undefined at the end, or null when the page doesn't say which it is.
export async function readPages(
  context: RequestContext,
  first: string,
  headers: Record<string, string>,
  next: (page: Json) => string | undefined | null,
): Promise<Json[]> {
  const pages: Json[] = [];
  const seen = new Set<string>();
  let url: string | undefined = first;
  while (url !== undefined) {
    // A provider that repeats itself, or never ends, doesn't loop forever.
    if (seen.has(url) || pages.length >= MAX_PAGES) throw malformedList(context);
    seen.add(url);
    const page: Json = await readJson(context, await send(context, url, { headers }));
    pages.push(page);
    const following = next(page);
    if (following === null) throw malformedList(context);
    url = following;
  }
  return pages;
}
