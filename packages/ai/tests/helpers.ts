import type { AiConnectionPublic, CatalogModel, FetchLike } from "../src";
import { inferCapabilities } from "../src";

export const KEY = "sk-test-SECRET-1234567890-72F9";

export const model = (
  connectionId: string,
  modelId: string,
  extra: Partial<CatalogModel> = {},
): CatalogModel => ({
  connectionId,
  modelId,
  provider: "openai",
  authKind: "api_key",
  displayName: modelId,
  capabilities: inferCapabilities(extra.provider ?? "openai", modelId),
  sortOrder: 0,
  ...extra,
});

export const connection = (
  id: string,
  extra: Partial<AiConnectionPublic> = {},
): AiConnectionPublic => ({
  id,
  provider: "openai",
  authKind: "api_key",
  label: id,
  status: "ready",
  modelCount: 0,
  createdAt: 0,
  ...extra,
});

export interface Sent {
  url: string;
  headers: Headers;
  // The parsed request body.
  body: Record<string, unknown>;
}

// A `fetch` that gives `answers` in turn and records what it was sent.
export function fakeFetch(...answers: (Response | (() => Response))[]) {
  const sent: Sent[] = [];
  const fetch: FetchLike = async (url, init) => {
    sent.push({
      url,
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? JSON.parse(init.body) : {},
    });
    const answer = answers.shift();
    if (!answer) throw new Error(`Unexpected request to ${url}`);
    return typeof answer === "function" ? answer() : answer;
  };
  return { fetch, sent };
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

// Bytes as a body, in the given pieces.
export const streamOf = (...chunks: (string | Uint8Array)[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const chunk of chunks)
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      controller.close();
    },
  });

export const sse = (...events: unknown[]) =>
  new Response(
    streamOf(
      ...events.map(
        (event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`,
      ),
    ),
  );

// What a promise rejects with.
export const rejection = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => {
      throw new Error("Expected a rejection");
    },
    (error: unknown) => error,
  );
