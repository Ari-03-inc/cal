import { toCatalog } from "../catalog";
import { completeWith, type Dialect, type Reply } from "./complete";
import { listIn, readPages } from "./http";
import { asFlag, asList, asNumber, asObject, asText, type Json } from "./json";
import type { ByokAdapter } from "./types";

const API = "https://generativelanguage.googleapis.com/v1beta";
// Always this header. Google also takes `?key=`, but URLs end up in logs.
const headers = (apiKey: string) => ({ "x-goog-api-key": apiKey });

// These list `generateContent` too, but don't answer in text or need special tools.
const NOT_CHAT =
  /embedding|aqa|imagen|veo|lyria|image|nano-banana|tts|audio|(^|-)live(-|$)|robotics|computer-use/i;

// Adds one answer, or one streamed piece of it, to `reply`.
function add(body: Json, reply: Reply) {
  const candidate = asList(body.candidates)[0] ?? {};
  for (const part of asList(asObject(candidate.content).parts))
    if (part.thought !== true) reply.text += asText(part.text) ?? "";
  const reason = asText(candidate.finishReason);
  if (reason === "STOP") reply.end = "done";
  else if (reason === "MAX_TOKENS") reply.end = "cut";
  // Safety, recitation, blocked words and the like.
  else if (
    (reason !== undefined && reason !== "FINISH_REASON_UNSPECIFIED") ||
    asObject(body.promptFeedback).blockReason !== undefined
  )
    reply.end = "declined";
  const usage = asObject(body.usageMetadata);
  const answer = asNumber(usage.candidatesTokenCount);
  const thoughts = asNumber(usage.thoughtsTokenCount);
  reply.inputTokens = asNumber(usage.promptTokenCount) ?? reply.inputTokens;
  if (answer !== undefined || thoughts !== undefined)
    reply.outputTokens = (answer ?? 0) + (thoughts ?? 0);
}

const dialect = (apiKey: string): Dialect => ({
  request: (model, { system, prompt, effort, schema, stream }) => ({
    url: `${API}/models/${encodeURIComponent(model)}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`,
    headers: headers(apiKey),
    body: {
      // Gemini turns down an empty one.
      ...(system && { systemInstruction: { parts: [{ text: system }] } }),
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      ...((effort || schema) && {
        generationConfig: {
          ...(schema && {
            responseMimeType: "application/json",
            responseJsonSchema: schema.schema,
          }),
          ...(effort && { thinkingConfig: { thinkingLevel: effort.toUpperCase() } }),
        },
      }),
    },
  }),
  read: (body) => {
    const reply: Reply = { text: "" };
    add(body, reply);
    return reply;
  },
  readEvent: (event, reply) => {
    if (event.error !== undefined) return true;
    add(event, reply);
    return false;
  },
});

export const gemini: ByokAdapter = {
  provider: "gemini",
  listModels: async (call) => {
    const first = `${API}/models?pageSize=1000`;
    const pages = await readPages(call, first, headers(call.apiKey), ({ nextPageToken }) => {
      // Google leaves out empty fields, or sends "".
      if (nextPageToken === undefined || nextPageToken === "") return undefined;
      const token = asText(nextPageToken);
      return token ? `${first}&pageToken=${encodeURIComponent(token)}` : null;
    });
    const listed = pages
      .flatMap((page) => listIn(call, page, "models", "name"))
      .flatMap((model) => {
        const id = asText(model.name)?.replace(/^models\//, "");
        const methods = model.supportedGenerationMethods;
        if (!id || NOT_CHAT.test(id)) return [];
        if (!Array.isArray(methods) || !methods.includes("generateContent")) return [];
        const contextWindow = asNumber(model.inputTokenLimit);
        return [
          {
            id,
            displayName: asText(model.displayName),
            description: asText(model.description),
            reported: {
              ...(contextWindow !== undefined && { contextWindow }),
              // The list says whether a model thinks, but not at which levels.
              ...(asFlag(model.thinking) === false && { effortLevels: [] }),
            },
          },
        ];
      });
    return toCatalog(
      { connectionId: call.connectionId, provider: "gemini", authKind: "api_key" },
      listed,
    );
  },
  complete: (call) => completeWith(dialect(call.apiKey), call),
};
