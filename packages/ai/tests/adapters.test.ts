import { describe, expect, test } from "bun:test";
import {
  type AiRunRequest,
  aiIntentJsonSchema,
  anthropic,
  type ByokAdapter,
  byokAdapter,
  gemini,
  openai,
  parseRetryAfter,
  quickEntryIntentJsonSchema,
  toAiErrorInfo,
  toCatalog,
  xai,
} from "../src";
import { fakeFetch, json, KEY, rejection, type Sent, sse } from "./helpers";

const SCHEMA = { name: "reply", schema: { type: "object", properties: {} } };

const list = async (adapter: ByokAdapter, ...pages: Response[]) => {
  const { fetch, sent } = fakeFetch(...pages);
  return { models: await adapter.listModels({ apiKey: KEY, connectionId: "c", fetch }), sent };
};

// Asks `modelId` something, and gives back what was sent, streamed and answered.
async function ask(
  adapter: ByokAdapter,
  modelId: string,
  request: Partial<AiRunRequest>,
  ...answers: Response[]
) {
  const { fetch, sent } = fakeFetch(...answers);
  const source = { connectionId: "c", provider: adapter.provider, authKind: "api_key" } as const;
  const [model] = toCatalog(source, [{ id: modelId }]);
  if (!model) throw new Error("No model");
  const deltas: string[] = [];
  const result = await adapter.complete({
    apiKey: KEY,
    model,
    request: { system: "Be brief.", prompt: "Hi", ...request },
    fetch,
    onDelta: (text) => deltas.push(text),
  });
  return { result, deltas, sent, request: sent[0] as Sent };
}

describe("openai", () => {
  test("lists text models, newest first", async () => {
    const ids = [
      ["gpt-5.4", 1],
      ["gpt-7-nova", 3],
      ["text-embedding-3-large", 1],
      ["whisper-1", 1],
      ["gpt-4o-mini-tts", 1],
      ["dall-e-3", 1],
      ["gpt-image-2.6-flare", 1],
      ["gpt-audio-1.5", 1],
      ["omni-moderation-latest", 1],
      ["gpt-realtime-2.1", 1],
      ["gpt-live-1.2", 1],
      ["gpt-transcribe", 1],
      ["babbage-002", 1],
      ["davinci-002", 1],
      ["gpt-6.3-astra", 2],
    ].map(([id, created]) => ({ id, created, object: "model" }));
    const { models, sent } = await list(openai, json({ data: ids }));
    expect(models.map((each) => each.modelId)).toEqual(["gpt-7-nova", "gpt-6.3-astra", "gpt-5.4"]);
    expect(models[0]?.capabilities.verified).toBe(false);
    expect(sent[0]?.url).toBe("https://api.openai.com/v1/models");
    expect(sent[0]?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
  });

  test("streams from the Responses API with a schema and effort", async () => {
    const { result, deltas, request } = await ask(
      openai,
      "gpt-6.3-astra",
      { schema: SCHEMA, effort: "low", stream: true },
      sse(
        { type: "response.created" },
        { type: "response.output_text.delta", delta: '{"a"' },
        { type: "response.output_text.delta", delta: ":1}" },
        {
          type: "response.completed",
          response: { status: "completed", usage: { input_tokens: 3, output_tokens: 4 } },
        },
      ),
    );
    expect(deltas).toEqual(['{"a"', ":1}"]);
    expect(result).toEqual({
      text: '{"a":1}',
      json: { a: 1 },
      model: { connectionId: "c", modelId: "gpt-6.3-astra" },
      usage: { inputTokens: 3, outputTokens: 4 },
    });
    expect(request.url).toBe("https://api.openai.com/v1/responses");
    expect(request.body).toEqual({
      model: "gpt-6.3-astra",
      instructions: "Be brief.",
      input: "Hi",
      store: false,
      stream: true,
      reasoning: { effort: "low" },
      text: { format: { type: "json_schema", strict: true, ...SCHEMA } },
    });
  });

  test("an unknown model gets no optional settings; the schema goes in the instructions", async () => {
    const answer = {
      status: "completed",
      output: [
        { type: "reasoning" },
        { type: "message", content: [{ type: "output_text", text: '```json\n{"a":1}\n```' }] },
      ],
    };
    const { result, request } = await ask(
      openai,
      "gpt-7-nova",
      { schema: SCHEMA, effort: "low" },
      json(answer),
    );
    expect(result.json).toEqual({ a: 1 });
    expect(Object.keys(request.body)).toEqual(["model", "instructions", "input", "store"]);
    expect(request.body.instructions).toContain(JSON.stringify(SCHEMA.schema));
  });

  test("a schema the provider turns down is tried once more in the instructions", async () => {
    const { result, sent } = await ask(
      openai,
      "gpt-6-luna",
      { schema: SCHEMA },
      json({ error: { message: "Invalid schema for response_format 'reply'" } }, 400),
      json({
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: "{}" }] }],
      }),
    );
    expect(result.json).toEqual({});
    expect(sent.map((each) => "text" in each.body)).toEqual([true, false]);
  });

  test("a failure in the stream, a refusal, a cut and a dropped stream are errors", async () => {
    const failing = (...events: unknown[]) =>
      rejection(ask(openai, "gpt-6-luna", { stream: true }, sse(...events)));
    expect(
      await failing({
        type: "response.failed",
        response: { error: { code: "rate_limit_exceeded", message: "Slow down" } },
      }),
    ).toMatchObject({ code: "rate_limited", message: "Slow down" });
    expect(
      await failing({
        type: "response.completed",
        response: { status: "completed", output: [{ content: [{ type: "refusal" }] }] },
      }),
    ).toMatchObject({ code: "provider_error", message: "The model declined this request." });
    expect(
      await failing({ type: "response.incomplete", response: { status: "incomplete" } }),
    ).toMatchObject({ code: "invalid_output" });
    expect(await failing({ type: "response.output_text.delta", delta: "Hel" })).toMatchObject({
      code: "network",
    });
  });
});

describe("anthropic", () => {
  const on = { supported: true };
  const off = { supported: false };

  test("follows pages and reads capabilities", async () => {
    const { models, sent } = await list(
      anthropic,
      json({
        has_more: true,
        last_id: "claude-opus-6",
        data: [
          {
            id: "claude-opus-6",
            display_name: "Claude Opus 6",
            max_input_tokens: 2_000_000,
            capabilities: {
              effort: { ...on, high: on, low: on, max: off, medium: on, xhigh: null, ultra: on },
              structured_outputs: on,
            },
          },
        ],
      }),
      json({
        has_more: false,
        last_id: "x",
        data: [
          {
            id: "claude-haiku-4-5",
            display_name: "Claude Haiku 4.5",
            lifecycle: "deprecated",
            capabilities: { effort: { ...off, high: off }, structured_outputs: on },
          },
        ],
      }),
    );
    expect(models.map((each) => [each.modelId, each.displayName, each.sortOrder])).toEqual([
      ["claude-opus-6", "Claude Opus 6", 0],
      ["claude-haiku-4-5", "Claude Haiku 4.5", 1],
    ]);
    expect(models[0]?.capabilities).toEqual({
      streaming: true,
      structuredOutputs: true,
      effortLevels: ["low", "medium", "high", "ultra"],
      contextWindow: 2_000_000,
      verified: true,
    });
    expect(models[1]).toMatchObject({ deprecated: true, capabilities: { effortLevels: [] } });
    expect(sent.map((each) => new URL(each.url).searchParams.get("after_id"))).toEqual([
      null,
      "claude-opus-6",
    ]);
    expect(sent[1]?.headers.get("x-api-key")).toBe(KEY);
    expect(sent[1]?.headers.get("anthropic-version")).toBe("2023-06-01");
  });

  test("keeps to the limits and thinking the list reports", async () => {
    const answer = () => json({ content: [{ type: "text", text: "Hi" }], stop_reason: "end_turn" });
    const thinking = (supported: boolean) => ({
      supported: true,
      types: { adaptive: { supported } },
    });
    const effort = { ...on, low: on, max: on };
    // What is sent for a model listed like this.
    const sentFor = async (listed: Record<string, unknown>) => {
      const { models } = await list(anthropic, json({ has_more: false, data: [listed] }));
      const [model] = models;
      if (!model) throw new Error("No model");
      const { fetch, sent } = fakeFetch(answer());
      const request = { system: "", prompt: "Hi", effort: "low" };
      await anthropic.complete({ apiKey: KEY, model, request, fetch });
      return { capabilities: model.capabilities, body: sent[0]?.body };
    };

    // The list wins, even over a family Cal knows to think.
    const small = await sentFor({
      id: "claude-opus-5-6",
      max_tokens: 8192,
      capabilities: { effort, thinking: thinking(false) },
    });
    expect(small.capabilities).toMatchObject({ maxOutputTokens: 8192, adaptiveThinking: false });
    expect(small.body).toMatchObject({ max_tokens: 8192, output_config: { effort: "low" } });
    expect(small.body).not.toHaveProperty("thinking");

    const large = await sentFor({
      id: "claude-opus-7",
      max_tokens: 128_000,
      capabilities: { effort, thinking: thinking(true) },
    });
    expect(large.body).toMatchObject({ max_tokens: 32_000, thinking: { type: "adaptive" } });

    // A "max" level alone says nothing about thinking, and a null limit is no limit.
    const quiet = await sentFor({
      id: "claude-opus-7",
      max_tokens: null,
      capabilities: { effort },
    });
    expect(quiet.body).toMatchObject({ max_tokens: 32_000 });
    expect(quiet.body).not.toHaveProperty("thinking");
  });

  test("a schema too complex for the model goes straight in the instructions", async () => {
    const answer = () => json({ content: [{ type: "text", text: "{}" }], stop_reason: "end_turn" });
    const enforced = async (modelId: string, schema: AiRunRequest["schema"]) => {
      const { sent, request } = await ask(anthropic, modelId, { schema }, answer());
      expect(sent).toHaveLength(1);
      return "output_config" in request.body;
    };
    for (const id of ["claude-opus-5-5", "claude-opus-5", "claude-sonnet-4-6"]) {
      expect(await enforced(id, aiIntentJsonSchema())).toBe(false);
      expect(await enforced(id, quickEntryIntentJsonSchema())).toBe(true);
    }
    // Later models have no such limit.
    expect(await enforced("claude-opus-5-6", aiIntentJsonSchema())).toBe(true);
    const fields = (count: number) => ({
      name: "reply",
      schema: {
        type: "object",
        properties: Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, {}])),
      },
    });
    expect(await enforced("claude-opus-5-5", fields(24))).toBe(true);
    expect(await enforced("claude-opus-5-5", fields(25))).toBe(false);
  });

  test("streams messages, thinking left out", async () => {
    const { result, deltas, request } = await ask(
      anthropic,
      "claude-opus-5-6",
      { schema: SCHEMA, effort: "high", stream: true },
      sse(
        {
          type: "message_start",
          message: { usage: { input_tokens: 5, cache_read_input_tokens: 2, output_tokens: 1 } },
        },
        { type: "ping" },
        { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hmm" } },
        { type: "content_block_delta", delta: { type: "text_delta", text: "{}" } },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9 } },
        { type: "message_stop" },
      ),
    );
    expect(deltas).toEqual(["{}"]);
    expect(result).toMatchObject({ json: {}, usage: { inputTokens: 7, outputTokens: 9 } });
    expect(request.url).toBe("https://api.anthropic.com/v1/messages");
    expect(request.body).toEqual({
      model: "claude-opus-5-6",
      max_tokens: 32_000,
      system: "Be brief.",
      messages: [{ role: "user", content: "Hi" }],
      stream: true,
      thinking: { type: "adaptive" },
      output_config: {
        effort: "high",
        format: { type: "json_schema", schema: SCHEMA.schema },
      },
    });
  });

  test("sends neither thinking nor effort to a model without them", async () => {
    const answer = { content: [{ type: "text", text: "Hello" }], stop_reason: "end_turn" };
    const { result, request } = await ask(
      anthropic,
      "claude-haiku-4-5",
      { effort: "high" },
      json(answer),
    );
    expect(result.text).toBe("Hello");
    expect(result).not.toHaveProperty("json");
    expect(Object.keys(request.body)).toEqual(["model", "max_tokens", "system", "messages"]);
  });

  test("an output format turned down is tried once more in the instructions", async () => {
    const { result, sent } = await ask(
      anthropic,
      "claude-opus-5-6",
      { schema: SCHEMA },
      json(
        { error: { type: "invalid_request_error", message: "output_config.format: Too complex" } },
        400,
      ),
      json({ content: [{ type: "text", text: "{}" }], stop_reason: "end_turn" }),
    );
    expect(result.json).toEqual({});
    expect(sent.map((each) => "output_config" in each.body)).toEqual([true, false]);
    expect(sent[1]?.body.system).toContain(JSON.stringify(SCHEMA.schema));
  });

  test("reads how an answer ended", async () => {
    const ending = (stop_reason: string) =>
      rejection(ask(anthropic, "claude-opus-5-6", {}, json({ content: [], stop_reason })));
    expect(await ending("refusal")).toMatchObject({ message: "The model declined this request." });
    expect(await ending("max_tokens")).toMatchObject({ code: "invalid_output" });
    expect(await ending("schema_enforcement_failed")).toMatchObject({ code: "invalid_output" });
  });
});

describe("gemini", () => {
  const generates = { supportedGenerationMethods: ["generateContent", "countTokens"] };

  test("follows pages, strips models/, and keeps the key out of the URL", async () => {
    const { models, sent } = await list(
      gemini,
      json({
        nextPageToken: "next page",
        models: [
          {
            name: "models/gemini-4-neon",
            displayName: "Gemini 4 Neon",
            description: "Fast",
            inputTokenLimit: 1_048_576,
            thinking: true,
            ...generates,
          },
          { name: "models/gemini-embedding-001", supportedGenerationMethods: ["embedContent"] },
          { name: "models/gemini-embedding-chat", ...generates },
          { name: "models/aqa", ...generates },
          { name: "models/imagen-4", ...generates },
          { name: "models/veo-3", ...generates },
        ],
      }),
      json({ models: [{ name: "models/gemini-9", thinking: false, ...generates }] }),
    );
    expect(models.map((each) => each.modelId)).toEqual(["gemini-4-neon", "gemini-9"]);
    expect(models[0]).toMatchObject({
      displayName: "Gemini 4 Neon",
      description: "Fast",
      capabilities: { contextWindow: 1_048_576, defaultEffort: "high", verified: true },
    });
    expect(new URL(sent[1]?.url ?? "").searchParams.get("pageToken")).toBe("next page");
    for (const { url, headers } of sent) {
      expect(url).not.toContain(KEY);
      expect(new URL(url).searchParams.has("key")).toBe(false);
      expect(headers.get("x-goog-api-key")).toBe(KEY);
    }
  });

  test("streams with a schema and thinking level", async () => {
    const piece = (text: string, extra = {}) => ({
      candidates: [{ content: { parts: [{ text }] }, ...extra }],
    });
    const { result, deltas, request } = await ask(
      gemini,
      "gemini-4-neon",
      { schema: SCHEMA, effort: "xhigh", stream: true },
      sse(
        { candidates: [{ content: { parts: [{ text: "hmm", thought: true }] } }] },
        piece('{"a":'),
        {
          ...piece("1}", { finishReason: "STOP" }),
          usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3, thoughtsTokenCount: 4 },
        },
      ),
    );
    expect(deltas).toEqual(['{"a":', "1}"]);
    expect(result).toMatchObject({ json: { a: 1 }, usage: { inputTokens: 2, outputTokens: 7 } });
    expect(request.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    );
    expect(request.headers.get("x-goog-api-key")).toBe(KEY);
    expect(request.body.generationConfig).toEqual({
      responseMimeType: "application/json",
      responseJsonSchema: SCHEMA.schema,
      thinkingConfig: { thinkingLevel: "XHIGH" },
    });
  });

  test("an unspecified finish reason isn't a refusal, and no system means no field", async () => {
    const piece = (text: string, finishReason: string) => ({
      candidates: [{ content: { parts: [{ text }] }, finishReason }],
    });
    const { result, request } = await ask(
      gemini,
      "gemini-4-neon",
      { system: "", stream: true },
      sse(piece("Hel", "FINISH_REASON_UNSPECIFIED"), piece("lo", "STOP")),
    );
    expect(result.text).toBe("Hello");
    expect(request.body).not.toHaveProperty("systemInstruction");
    // On its own it means the answer never finished.
    expect(
      await rejection(
        ask(gemini, "gemini-4-neon", {}, json(piece("Hel", "FINISH_REASON_UNSPECIFIED"))),
      ),
    ).toMatchObject({ code: "network" });
  });

  test("without streaming; a blocked prompt is declined", async () => {
    const answer = { candidates: [{ content: { parts: [{ text: "Hi" }] }, finishReason: "STOP" }] };
    const { request, result } = await ask(
      gemini,
      "gemini-2.5-flash",
      { effort: "low" },
      json(answer),
    );
    expect(result.text).toBe("Hi");
    expect(request.url).toEndWith("/models/gemini-2.5-flash:generateContent");
    expect(request.body).not.toHaveProperty("generationConfig");
    expect(
      await rejection(
        ask(gemini, "gemini-2.5-flash", {}, json({ promptFeedback: { blockReason: "SAFETY" } })),
      ),
    ).toMatchObject({ message: "The model declined this request." });
  });
});

describe("xai", () => {
  test("lists text models with the levels they report", async () => {
    const { models, sent } = await list(
      xai,
      json({
        data: [
          { id: "grok-4.5", created: 1, context_length: 500_000 },
          {
            id: "grok-6",
            created: 2,
            capabilities: { reasoning_effort: ["low", "huge"], default_reasoning_effort: "huge" },
          },
          { id: "grok-imagine-image", created: 3 },
          { id: "grok-imagine-video", created: 3 },
        ],
      }),
    );
    expect(models.map((each) => each.modelId)).toEqual(["grok-6", "grok-4.5"]);
    expect(models[0]?.capabilities).toMatchObject({
      effortLevels: ["low", "huge"],
      defaultEffort: "huge",
      verified: true,
    });
    expect(sent[0]?.url).toBe("https://api.x.ai/v1/models");
  });

  test("streams chat completions with a schema", async () => {
    const { result, deltas, request } = await ask(
      xai,
      "grok-4.7",
      { schema: SCHEMA, effort: "high", stream: true },
      sse(
        { choices: [{ delta: { role: "assistant", reasoning_content: "hmm" } }] },
        { choices: [{ delta: { content: "{}" } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 1, completion_tokens: 2 } },
        "[DONE]",
      ),
    );
    expect(deltas).toEqual(["{}"]);
    expect(result).toMatchObject({ json: {}, usage: { inputTokens: 1, outputTokens: 2 } });
    expect(request.url).toBe("https://api.x.ai/v1/chat/completions");
    expect(request.body).toEqual({
      model: "grok-4.7",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Hi" },
      ],
      stream: true,
      stream_options: { include_usage: true },
      reasoning_effort: "high",
      response_format: { type: "json_schema", json_schema: { ...SCHEMA, strict: true } },
    });
  });
});

describe("a list of models that can't be trusted is an error, not a shorter list", () => {
  const refused = (adapter: ByokAdapter, ...pages: Response[]) =>
    rejection(list(adapter, ...pages));
  const unreadable = {
    code: "provider_error",
    message: "The provider's list of models couldn't be read.",
    connectionId: "c",
  };

  test("an answer without the list", async () => {
    for (const [adapter, field] of [
      [openai, "data"],
      [anthropic, "data"],
      [xai, "data"],
      [gemini, "models"],
    ] as const) {
      for (const body of [{}, [], { [field]: null }, { [field]: {} }, { object: "list" }])
        expect(await refused(adapter, json(body))).toMatchObject(unreadable);
      // No models at all is an answer.
      expect((await list(adapter, json({ [field]: [] }))).models).toEqual([]);
    }
    const more = { has_more: true, last_id: "a", data: [{ id: "a" }] };
    expect(await refused(anthropic, json(more), json({}))).toMatchObject(unreadable);
  });

  test("pages that go round in circles", async () => {
    const claude = (last_id: string) => json({ has_more: true, last_id, data: [{ id: last_id }] });
    expect(await refused(anthropic, claude("a"), claude("a"))).toMatchObject(unreadable);
    expect(await refused(anthropic, claude("a"), claude("b"), claude("a"))).toMatchObject(
      unreadable,
    );
    const google = () => json({ nextPageToken: "a", models: [] });
    expect(await refused(gemini, google(), google())).toMatchObject(unreadable);
  });

  test("more pages, but no way to get them", async () => {
    for (const last_id of [undefined, null, "", 3])
      expect(
        await refused(anthropic, json({ has_more: true, last_id, data: [{ id: "a" }] })),
      ).toMatchObject(unreadable);
    expect(await refused(gemini, json({ nextPageToken: 3, models: [] }))).toMatchObject(unreadable);
    expect((await list(gemini, json({ nextPageToken: "", models: [] }))).models).toEqual([]);
  });

  test("more pages than Cal reads", async () => {
    const claude = (count: number, last = count) =>
      Array.from({ length: count }, (_, i) =>
        json({ has_more: i + 1 < last, last_id: `m${i}`, data: [{ id: `m${i}` }] }),
      );
    expect((await list(anthropic, ...claude(50))).models).toHaveLength(50);
    expect(await refused(anthropic, ...claude(50, 51))).toMatchObject(unreadable);
    const google = Array.from({ length: 50 }, (_, i) =>
      json({ nextPageToken: `t${i}`, models: [] }),
    );
    expect(await refused(gemini, ...google)).toMatchObject(unreadable);
  });
});

test("xai: a streamed refusal stays one when the stream ends with stop", async () => {
  const refusing = ask(
    xai,
    "grok-4.7",
    { stream: true },
    sse(
      { choices: [{ delta: { refusal: "I can't help with that." } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      "[DONE]",
    ),
  );
  expect(await rejection(refusing)).toMatchObject({
    code: "provider_error",
    message: "The model declined this request.",
  });
});

describe("errors", () => {
  const failure = (
    adapter: ByokAdapter,
    status: number,
    error: unknown,
    headers?: Record<string, string>,
  ) => rejection(ask(adapter, "m", {}, json({ error }, status, headers))).then(toAiErrorInfo);

  test("map to Cal's codes", async () => {
    const codes = await Promise.all([
      failure(openai, 401, { message: "No" }),
      failure(anthropic, 403, { type: "permission_error" }),
      failure(xai, 404, { message: "No such model" }),
      failure(openai, 403, { code: "model_not_found" }),
      failure(anthropic, 429, { type: "rate_limit_error" }),
      failure(openai, 429, { code: "insufficient_quota" }),
      failure(anthropic, 400, { message: "Your credit balance is too low" }),
      failure(gemini, 400, {
        message: "API key not valid. Please pass a valid API key.",
        details: [{ reason: "API_KEY_INVALID" }],
      }),
      failure(xai, 400, { message: "Incorrect API key provided" }),
      failure(openai, 400, { message: "This model does not support that" }),
      failure(gemini, 504, {}),
      failure(anthropic, 529, { type: "overloaded_error" }),
    ]);
    expect(codes.map((each) => each.code)).toEqual([
      "auth_invalid",
      "auth_invalid",
      "model_not_found",
      "model_not_found",
      "rate_limited",
      "quota_exceeded",
      "quota_exceeded",
      "auth_invalid",
      "auth_invalid",
      "model_unsupported",
      "timeout",
      "provider_error",
    ]);
    expect(codes[2]).toMatchObject({ status: 404, connectionId: "c", modelId: "m" });
  });

  test("Gemini's per-minute limit isn't an empty account", async () => {
    const limit = (quotaId: string) =>
      failure(gemini, 429, {
        status: "RESOURCE_EXHAUSTED",
        message: "You exceeded your current quota, please check your plan and billing details.",
        details: [{ violations: [{ quotaId }] }, { retryDelay: "34s" }],
      });
    expect(await limit("GenerateRequestsPerMinutePerProject")).toMatchObject({
      code: "rate_limited",
      retryAfterMs: 34_000,
    });
    expect(await limit("GenerateRequestsPerDayPerProject")).toMatchObject({
      code: "quota_exceeded",
    });
  });

  test("Retry-After is seconds or a date", async () => {
    expect(await failure(openai, 429, {}, { "retry-after": "7" })).toMatchObject({
      retryAfterMs: 7000,
    });
    const now = Date.parse("2026-12-21T10:00:00Z");
    expect(parseRetryAfter("Mon, 21 Dec 2026 10:00:30 GMT", now)).toBe(30_000);
    expect(parseRetryAfter("Mon, 21 Dec 2026 09:00:00 GMT", now)).toBe(0);
    expect(parseRetryAfter("soon")).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("  ")).toBeUndefined();
    expect(parseRetryAfter(" 7 ")).toBe(7000);
  });

  test("a connection lost mid-answer says whose it was", async () => {
    const dropped = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.error(new Error("reset")),
    });
    expect(
      await rejection(ask(openai, "gpt-6-luna", { stream: true }, new Response(dropped))),
    ).toMatchObject({ code: "network", connectionId: "c", modelId: "gpt-6-luna" });
  });

  test("never contain the key, whatever quotes it", async () => {
    const odd = "Zq9-unusual.key.shape";
    for (const adapter of [openai, anthropic, gemini, xai]) {
      const quoted = await rejection(
        adapter.listModels({
          apiKey: odd,
          connectionId: "c",
          fetch: async () => json({ error: { message: `Bad key ${odd}` } }, 401),
        }),
      );
      const thrown = await rejection(
        adapter.listModels({
          apiKey: odd,
          connectionId: "c",
          fetch: async () => {
            throw new TypeError(`Header has invalid value: "${odd}"`);
          },
        }),
      );
      expect(thrown).toMatchObject({ code: "network" });
      for (const error of [quoted, thrown])
        expect(Bun.inspect(error) + JSON.stringify(toAiErrorInfo(error))).not.toContain(odd);
    }
  });

  test("an abort is a cancellation", async () => {
    const abort = new AbortController();
    const listing = rejection(
      openai.listModels({
        apiKey: KEY,
        connectionId: "c",
        signal: abort.signal,
        fetch: (_url, init) =>
          new Promise((_resolve, reject) =>
            init.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
          ),
      }),
    );
    abort.abort();
    expect(await listing).toMatchObject({ code: "cancelled" });
  });

  test("only API key providers have an adapter", () => {
    expect(byokAdapter("gemini")).toBe(gemini);
    expect(byokAdapter("chatgpt")).toBeUndefined();
  });

  test("rejects malformed model list entries and non-boolean Anthropic pagination flags", async () => {
    const badOpenAi = await rejection(
      openai.listModels({
        apiKey: KEY,
        connectionId: "c",
        fetch: async () => json({ data: [null, {}] }),
      }),
    );
    expect(badOpenAi).toMatchObject({ code: "provider_error", connectionId: "c" });

    const badAnthropic = await rejection(
      anthropic.listModels({
        apiKey: KEY,
        connectionId: "c",
        fetch: async () =>
          json({ data: [{ id: "claude-opus-5-6" }], has_more: "true", last_id: "claude-opus-5-6" }),
      }),
    );
    expect(badAnthropic).toMatchObject({ code: "provider_error", connectionId: "c" });
  });
});
