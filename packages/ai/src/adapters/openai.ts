import { toCatalog } from "../catalog";
import { completeWith, type Dialect, type Reply } from "./complete";
import { listIn, readJson, send } from "./http";
import { asList, asNumber, asObject, asText, type Json } from "./json";
import type { ByokAdapter } from "./types";

const API = "https://api.openai.com/v1";
const headers = (apiKey: string) => ({ authorization: `Bearer ${apiKey}` });

// The list has every model there is and doesn't say what each is for. These don't answer in
// text, or not through the Responses API without tools.
const NOT_CHAT =
  /embedding|whisper|tts|dall-e|image|audio|moderation|realtime|transcri|translate|babbage|davinci|sora|instruct|search|deep-research|computer-use|(^|-)live(-|$)/i;

export const isChatModelId = (id: string) => !NOT_CHAT.test(id);

// OpenAI and xAI list models in no useful order, so the newest come first.
export const newestFirst = (models: readonly Json[]) =>
  [...models].sort((a, b) => (asNumber(b.created) ?? 0) - (asNumber(a.created) ?? 0));

// Copies what a whole response object says about how it went.
function finish(response: Json, reply: Reply) {
  const usage = asObject(response.usage);
  reply.inputTokens = asNumber(usage.input_tokens);
  reply.outputTokens = asNumber(usage.output_tokens);
  const declined =
    asList(response.output)
      .flatMap((item) => asList(item.content))
      .some((part) => part.type === "refusal") ||
    asObject(response.incomplete_details).reason === "content_filter";
  if (declined) reply.end = "declined";
  else if (response.status === "completed") reply.end = "done";
  else if (response.status === "incomplete") reply.end = "cut";
}

// Reads what the Responses API answers, however it was asked.
export const responsesReader: Pick<Dialect, "read" | "readEvent"> = {
  read: (body) => {
    const text = asList(body.output)
      .filter((item) => item.type === "message")
      .flatMap((item) => asList(item.content))
      .map((part) => (part.type === "output_text" ? (asText(part.text) ?? "") : ""))
      .join("");
    const reply: Reply = { text };
    finish(body, reply);
    return reply;
  },
  readEvent: (event, reply) => {
    if (event.type === "response.output_text.delta") reply.text += asText(event.delta) ?? "";
    else if (event.type === "response.completed" || event.type === "response.incomplete")
      finish(asObject(event.response), reply);
    else if (event.type === "response.failed") {
      // The error is one level down; put it where `providerError` looks.
      event.error = asObject(event.response).error;
      return true;
    }
    return event.type === "error";
  },
};

const dialect = (apiKey: string): Dialect => ({
  ...responsesReader,
  request: (model, { system, prompt, effort, schema, stream }) => ({
    url: `${API}/responses`,
    headers: headers(apiKey),
    body: {
      model,
      instructions: system,
      input: prompt,
      // OpenAI otherwise keeps every response for 30 days.
      store: false,
      ...(stream && { stream }),
      ...(effort && { reasoning: { effort } }),
      ...(schema && { text: { format: { type: "json_schema", strict: true, ...schema } } }),
    },
  }),
});

export const openai: ByokAdapter = {
  provider: "openai",
  listModels: async (call) => {
    const response = await send(call, `${API}/models`, { headers: headers(call.apiKey) });
    const data = listIn(call, await readJson(call, response), "data");
    const listed = newestFirst(data).flatMap((model) => {
      const id = asText(model.id);
      return id && isChatModelId(id) ? [{ id }] : [];
    });
    return toCatalog(
      { connectionId: call.connectionId, provider: "openai", authKind: "api_key" },
      listed,
    );
  },
  complete: (call) => completeWith(dialect(call.apiKey), call),
};
