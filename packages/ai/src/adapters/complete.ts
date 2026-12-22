import { AiError } from "../errors";
import { normalizeEffort } from "../modelOptions";
import { parseSseStream } from "../stream";
import type { AiCompletionResult } from "../types";
import { providerError, type RequestContext, readJson, send } from "./http";
import { asObject, type Json } from "./json";
import type { CompleteCall } from "./types";

// What a provider has said so far.
export interface Reply {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
  // How it ended: finished, ran out of room, refused, or (with a schema) never matched it.
  // Unset while it is still being written.
  end?: "done" | "cut" | "declined" | "mismatch";
}

// What one request asks for, once Cal knows what the model can do.
export interface Ask {
  system: string;
  prompt: string;
  effort?: string;
  // Set when the provider should enforce it.
  schema?: { name: string; schema: Json };
  stream: boolean;
}

// How one provider writes requests and answers.
export interface Dialect {
  // Whether the provider can enforce this schema for the model. Left out: always.
  accepts?(modelId: string, schema: Json): boolean;
  request(modelId: string, ask: Ask): { url: string; headers: Record<string, string>; body: Json };
  // Reads a whole answer.
  read(body: Json): Reply;
  // Reads one streamed event into `reply`. Returns true if the event is an error.
  readEvent(event: Json, reply: Reply): boolean;
}

const inWords = (schema: Json) =>
  `\n\nAnswer with one JSON object and nothing else, no code fence. It must match this JSON Schema:\n${JSON.stringify(schema)}`;

function parseObject(text: string): unknown {
  const bare = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  try {
    const value: unknown = JSON.parse(bare);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Asks a model for one answer. The schema is enforced by the provider when the model can,
 * and takes one this complex, and otherwise put in the instructions. That is also what happens, once, when a provider
 * turns the schema itself down (too complex, say): nothing was billed for that attempt.
 */
export async function completeWith(
  dialect: Dialect,
  call: CompleteCall,
): Promise<AiCompletionResult> {
  const { model, request, signal, onDelta } = call;
  const { connectionId, modelId } = model;
  const context: RequestContext = {
    apiKey: call.apiKey,
    fetch: call.fetch,
    signal,
    connectionId,
    modelId,
  };
  const fail = (code: ConstructorParameters<typeof AiError>[0], message?: string) =>
    new AiError(code, message, { connectionId, modelId });
  const { schema } = request;

  // The stream's events; its errors, which know nothing of the request, say whose it was.
  async function* events(body: ReadableStream<Uint8Array>) {
    try {
      yield* parseSseStream(body, signal);
    } catch (error) {
      throw error instanceof AiError ? fail(error.code, error.message) : error;
    }
  }

  const attempt = async (enforced: boolean): Promise<Reply> => {
    const ask: Ask = {
      system: schema && !enforced ? request.system + inWords(schema.schema) : request.system,
      prompt: request.prompt,
      effort: normalizeEffort(model, request.effort),
      schema: enforced ? schema : undefined,
      stream: request.stream === true && model.capabilities.streaming,
    };
    const { url, headers, body } = dialect.request(modelId, ask);
    const response = await send(context, url, { headers, body });
    if (!ask.stream) return dialect.read(await readJson(context, response));
    if (!response.body) throw fail("provider_error");
    const reply: Reply = { text: "" };
    for await (const { data } of events(response.body)) {
      let event: Json;
      try {
        event = asObject(JSON.parse(data));
      } catch {
        throw fail("provider_error");
      }
      const before = reply.text.length;
      if (dialect.readEvent(event, reply)) throw providerError(context, event);
      if (reply.text.length > before) onDelta?.(reply.text.slice(before));
    }
    return reply;
  };

  const enforce =
    schema !== undefined &&
    model.capabilities.structuredOutputs &&
    (dialect.accepts?.(modelId, schema.schema) ?? true);
  const reply = await attempt(enforce).catch((error: unknown) => {
    const refused =
      enforce &&
      error instanceof AiError &&
      error.status === 400 &&
      /schema|response_format|text\.format|output_config/i.test(error.message);
    if (!refused) throw error;
    return attempt(false);
  });

  if (reply.end === undefined) throw fail("network", "The answer stopped before it was finished.");
  if (reply.end === "declined") throw fail("provider_error", "The model declined this request.");
  if (reply.end === "cut") throw fail("invalid_output", "The answer was too long and got cut off.");
  const json = schema && parseObject(reply.text);
  if (reply.end === "mismatch" || (schema && json === undefined)) throw fail("invalid_output");

  const { text, inputTokens, outputTokens } = reply;
  return {
    text,
    ...(schema && { json }),
    model: { connectionId, modelId },
    ...((inputTokens !== undefined || outputTokens !== undefined) && {
      usage: {
        ...(inputTokens !== undefined && { inputTokens }),
        ...(outputTokens !== undefined && { outputTokens }),
      },
    }),
  };
}
