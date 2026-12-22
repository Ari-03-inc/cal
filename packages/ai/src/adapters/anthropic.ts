import { toCatalog } from "../catalog";
import { schemaComplexity } from "../schemas";
import type { ModelCapabilities } from "../types";
import { completeWith, type Dialect, type Reply } from "./complete";
import { listIn, readPages } from "./http";
import { asFlag, asList, asNumber, asObject, asText, type Json } from "./json";
import type { ByokAdapter } from "./types";

const API = "https://api.anthropic.com/v1";
const headers = (apiKey: string) => ({
  "x-api-key": apiKey,
  "anthropic-version": "2023-06-01",
});

// Required, and counts thinking too. Less for a model that says it allows less.
const MAX_TOKENS = 32_000;

// Claude 5.5 and earlier turn down a schema with more of these. Later models have no such limit.
const MAX_UNIONS = 16;
const MAX_OPTIONAL = 24;
function acceptsSchema(modelId: string, schema: Json) {
  // An id that doesn't read "claude-line-major-minor" is taken for an old one.
  const [, major = "0", minor = "0"] =
    /^claude-[a-z]+-(\d{1,2})(?:-(\d{1,2}))?(?:-|$)/.exec(modelId) ?? [];
  if (Number(major) > 5 || (Number(major) === 5 && Number(minor) > 5)) return true;
  const { unions, optional } = schemaComplexity(schema);
  return unions <= MAX_UNIONS && optional <= MAX_OPTIONAL;
}

// The list gives levels as { low: { supported }, … } in no order. Ones Cal hasn't heard of
// go last.
const LEVELS = ["low", "medium", "high", "xhigh", "max"];
const rank = (level: string) => (LEVELS.indexOf(level) + LEVELS.length + 1) % (LEVELS.length + 1);

function reported(model: Json) {
  const { effort, structured_outputs, thinking } = asObject(model.capabilities);
  const { supported, ...levels } = asObject(effort);
  const structuredOutputs = asFlag(asObject(structured_outputs).supported);
  const contextWindow = asNumber(model.max_input_tokens);
  const maxOutputTokens = asNumber(model.max_tokens) ?? asNumber(model.max_output_tokens);
  const { supported: thinks, types } = asObject(thinking);
  const adaptiveThinking =
    asFlag(asObject(asObject(types).adaptive).supported) ??
    asFlag(model.supports_adaptive_thinking) ??
    // A model that doesn't think at all doesn't think adaptively.
    (thinks === false ? false : undefined);
  return {
    ...(typeof supported === "boolean" && {
      effortLevels: supported
        ? Object.keys(levels)
            .filter((level) => asObject(levels[level]).supported === true)
            .sort((a, b) => rank(a) - rank(b))
        : [],
    }),
    ...(structuredOutputs !== undefined && { structuredOutputs }),
    ...(contextWindow !== undefined && { contextWindow }),
    ...(maxOutputTokens !== undefined && maxOutputTokens > 0 && { maxOutputTokens }),
    ...(adaptiveThinking !== undefined && { adaptiveThinking }),
  };
}

const ENDS: Record<string, Reply["end"]> = {
  end_turn: "done",
  stop_sequence: "done",
  max_tokens: "cut",
  model_context_window_exceeded: "cut",
  refusal: "declined",
  schema_enforcement_failed: "mismatch",
};
// A reason added since: the answer did end, so take it as it is.
const endOf = (reason: unknown) => {
  const known = asText(reason);
  return known === undefined ? undefined : (ENDS[known] ?? "done");
};

// `input_tokens` leaves out what came from or went to the cache.
const inputTokens = (usage: Json) => {
  const parts = [
    usage.input_tokens,
    usage.cache_read_input_tokens,
    usage.cache_creation_input_tokens,
  ].map(asNumber);
  return parts[0] === undefined
    ? undefined
    : parts.reduce<number>((sum, each) => sum + (each ?? 0), 0);
};

const dialect = (
  apiKey: string,
  { maxOutputTokens, adaptiveThinking }: ModelCapabilities,
): Dialect => ({
  accepts: acceptsSchema,
  request: (model, { system, prompt, effort, schema, stream }) => ({
    url: `${API}/messages`,
    headers: headers(apiKey),
    body: {
      model,
      max_tokens: Math.min(MAX_TOKENS, maxOutputTokens ?? MAX_TOKENS),
      system,
      messages: [{ role: "user", content: prompt }],
      ...(stream && { stream }),
      // Claude 4.6 to 4.8 only think when told to; for later models this is the default.
      ...(effort && adaptiveThinking === true && { thinking: { type: "adaptive" } }),
      ...((effort || schema) && {
        output_config: {
          ...(effort && { effort }),
          ...(schema && { format: { type: "json_schema", schema: schema.schema } }),
        },
      }),
    },
  }),
  read: (body) => {
    const usage = asObject(body.usage);
    return {
      text: asList(body.content)
        .map((block) => (block.type === "text" ? (asText(block.text) ?? "") : ""))
        .join(""),
      inputTokens: inputTokens(usage),
      outputTokens: asNumber(usage.output_tokens),
      end: endOf(body.stop_reason),
    };
  },
  readEvent: (event, reply) => {
    if (event.type === "message_start")
      reply.inputTokens = inputTokens(asObject(asObject(event.message).usage));
    else if (event.type === "content_block_delta") {
      const delta = asObject(event.delta);
      if (delta.type === "text_delta") reply.text += asText(delta.text) ?? "";
    } else if (event.type === "message_delta") {
      reply.end = endOf(asObject(event.delta).stop_reason) ?? reply.end;
      reply.outputTokens = asNumber(asObject(event.usage).output_tokens) ?? reply.outputTokens;
    }
    return event.type === "error";
  },
});

export const anthropic: ByokAdapter = {
  provider: "anthropic",
  listModels: async (call) => {
    const first = `${API}/models?limit=1000`;
    const pages = await readPages(call, first, headers(call.apiKey), ({ has_more, last_id }) => {
      if (has_more !== undefined && typeof has_more !== "boolean") return null;
      if (has_more !== true) return undefined;
      const after = asText(last_id);
      return after ? `${first}&after_id=${encodeURIComponent(after)}` : null;
    });
    const listed = pages
      .flatMap((page) => listIn(call, page, "data"))
      .flatMap((model) => {
        const id = asText(model.id);
        if (!id) return [];
        return [
          {
            id,
            displayName: asText(model.display_name),
            deprecated: model.lifecycle === "deprecated",
            reported: reported(model),
          },
        ];
      });
    return toCatalog(
      { connectionId: call.connectionId, provider: "anthropic", authKind: "api_key" },
      listed,
    );
  },
  complete: (call) => completeWith(dialect(call.apiKey, call.model.capabilities), call),
};
