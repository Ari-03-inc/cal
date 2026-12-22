import { toCatalog } from "../catalog";
import { completeWith, type Dialect, type Reply } from "./complete";
import { listIn, readJson, send } from "./http";
import { asList, asNumber, asObject, asText, type Json } from "./json";
import { newestFirst } from "./openai";
import type { ByokAdapter } from "./types";

const API = "https://api.x.ai/v1";
const headers = (apiKey: string) => ({ authorization: `Bearer ${apiKey}` });

// Multi-agent models only work through xAI's Responses API.
const NOT_CHAT = /imagine|image|video|voice|audio|tts|stt|embedding|multi-agent/i;

function finish(reason: unknown, reply: Reply) {
  // A streamed refusal still ends with "stop".
  if (reply.end === "declined") return;
  if (reason === "stop" || reason === "end_turn") reply.end = "done";
  else if (reason === "length") reply.end = "cut";
  else if (reason === "content_filter") reply.end = "declined";
}

function addUsage(body: Json, reply: Reply) {
  const usage = asObject(body.usage);
  reply.inputTokens = asNumber(usage.prompt_tokens) ?? reply.inputTokens;
  reply.outputTokens = asNumber(usage.completion_tokens) ?? reply.outputTokens;
}

const dialect = (apiKey: string): Dialect => ({
  request: (model, { system, prompt, effort, schema, stream }) => ({
    url: `${API}/chat/completions`,
    headers: headers(apiKey),
    body: {
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ],
      ...(stream && { stream, stream_options: { include_usage: true } }),
      ...(effort && { reasoning_effort: effort }),
      ...(schema && {
        response_format: { type: "json_schema", json_schema: { ...schema, strict: true } },
      }),
    },
  }),
  read: (body) => {
    const choice = asList(body.choices)[0] ?? {};
    const message = asObject(choice.message);
    const reply: Reply = { text: asText(message.content) ?? "" };
    addUsage(body, reply);
    finish(choice.finish_reason, reply);
    if (asText(message.refusal)) reply.end = "declined";
    return reply;
  },
  readEvent: (event, reply) => {
    if (event.error !== undefined) return true;
    addUsage(event, reply);
    const choice = asList(event.choices)[0];
    if (!choice) return false;
    const delta = asObject(choice.delta);
    reply.text += asText(delta.content) ?? "";
    finish(choice.finish_reason, reply);
    if (asText(delta.refusal)) reply.end = "declined";
    return false;
  },
});

export const xai: ByokAdapter = {
  provider: "xai",
  listModels: async (call) => {
    const response = await send(call, `${API}/models`, { headers: headers(call.apiKey) });
    const data = listIn(call, await readJson(call, response), "data");
    const listed = newestFirst(data).flatMap((model) => {
      const id = asText(model.id);
      if (!id || NOT_CHAT.test(id)) return [];
      const { reasoning_effort: levels, default_reasoning_effort } = asObject(model.capabilities);
      const defaultEffort = asText(default_reasoning_effort);
      const contextWindow = asNumber(model.context_length);
      return [
        {
          id,
          reported: {
            ...(Array.isArray(levels) && {
              effortLevels: levels.filter((level) => typeof level === "string"),
            }),
            ...(defaultEffort !== undefined && { defaultEffort }),
            ...(contextWindow !== undefined && { contextWindow }),
          },
        },
      ];
    });
    return toCatalog(
      { connectionId: call.connectionId, provider: "xai", authKind: "api_key" },
      listed,
    );
  },
  complete: (call) => completeWith(dialect(call.apiKey), call),
};
