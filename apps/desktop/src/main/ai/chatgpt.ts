import {
  type AiCompletionResult,
  AiError,
  type AiRunRequest,
  type CatalogModel,
  completeWith,
  type Dialect,
  type FetchLike,
  isChatModelId,
  type ListedModel,
  listIn,
  newestFirst,
  readJson,
  responsesReader,
  send,
  toCatalog,
  withoutKey,
} from "@cal/ai";
import type { ChatGptTokens } from "./chatgptAuth";

/*
 * Models and answers on a ChatGPT plan. It is OpenAI's API with a sign-in instead of a key,
 * and it takes fewer settings, so the requests are built here and not by the adapter for
 * API keys. Nothing here falls back to another connection: that would bill someone else.
 */

const API = "https://api.openai.com/v1";
const headers = (accessToken: string) => ({ authorization: `Bearer ${accessToken}` });
const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

const dialect = (accessToken: string): Dialect => ({
  ...responsesReader,
  request: (model, { system, prompt, effort, schema }) => ({
    url: `${API}/responses`,
    headers: headers(accessToken),
    // Only what plans take: `max_output_tokens`, `temperature` and the like are refused.
    body: {
      model,
      input: [
        { role: "developer", content: system },
        { role: "user", content: prompt },
      ],
      store: false,
      stream: true,
      ...(effort && { reasoning: { effort } }),
      ...(schema && { text: { format: { type: "json_schema", strict: true, ...schema } } }),
    },
  }),
});

// The same error in words that fit a plan: nobody here has an API key or credit.
function explained(error: unknown): unknown {
  if (!(error instanceof AiError)) return error;
  const { retryAfterMs, status, connectionId, modelId } = error;
  const as = (code: AiError["code"], message: string) =>
    new AiError(code, message, { retryAfterMs, status, connectionId, modelId });
  if (status === 429 || error.code === "quota_exceeded")
    return as(
      "quota_exceeded",
      "You've reached your ChatGPT plan's usage limit for now. Check your usage in Settings > AI.",
    );
  if (status === 401)
    return as(
      "auth_invalid",
      "ChatGPT didn't accept this sign-in. Reconnect ChatGPT in Settings > AI.",
    );
  // The account may not use its plan here; signing in again won't change that.
  if (status === 403)
    return as("provider_error", "Your ChatGPT account can't be used with Cal right now.");
  return error;
}

// Runs `work` with a token, and once more with a new one if ChatGPT turns the first down.
async function withToken<T>(
  tokens: ChatGptTokens,
  connectionId: string,
  work: (accessToken: string) => Promise<T>,
): Promise<T> {
  const refused = (error: unknown) => error instanceof AiError && error.status === 401;
  // Only the work's own errors are about the plan; getting a token has errors of its own.
  const attempt = (accessToken: string) =>
    work(accessToken).catch((error: unknown) => {
      throw explained(error);
    });
  const first = await tokens.get(connectionId);
  return attempt(first).catch(async (error: unknown) => {
    if (!refused(error)) throw error;
    return attempt(await tokens.get(connectionId, first));
  });
}

interface Call {
  tokens: ChatGptTokens;
  connectionId: string;
  fetch: FetchLike;
  signal?: AbortSignal;
}

export const listChatGptModels = ({ tokens, connectionId, fetch, signal }: Call) =>
  withToken(tokens, connectionId, async (accessToken): Promise<CatalogModel[]> => {
    const context = { apiKey: accessToken, connectionId, fetch, signal };
    const page = await readJson(
      context,
      await send(context, `${API}/models`, { headers: headers(accessToken) }),
    );
    // Plans get a list of their own shape, meant for a menu; the API's usual one isn't.
    const listed: ListedModel[] =
      page.models === undefined
        ? newestFirst(listIn(context, page, "data")).flatMap(({ id }) =>
            typeof id === "string" && isChatModelId(id) ? [{ id }] : [],
          )
        : listIn(context, page, "models", "slug").flatMap((model) =>
            model.visibility === "list" && typeof model.slug === "string"
              ? [
                  {
                    id: model.slug,
                    displayName: text(model.display_name),
                    description: text(model.description),
                  },
                ]
              : [],
          );
    return withoutKey(
      toCatalog({ connectionId, provider: "chatgpt", authKind: "chatgpt_plan" }, listed),
      accessToken,
    );
  });

export const completeWithChatGpt = ({
  tokens,
  model,
  request,
  onDelta,
  ...call
}: Omit<Call, "connectionId"> & {
  model: CatalogModel;
  request: AiRunRequest;
  onDelta?: (text: string) => void;
}): Promise<AiCompletionResult> =>
  withToken(tokens, model.connectionId, (accessToken) =>
    completeWith(dialect(accessToken), {
      ...call,
      apiKey: accessToken,
      // Plans only stream. Whoever didn't ask to hear it as it comes still doesn't.
      model: { ...model, capabilities: { ...model.capabilities, streaming: true } },
      request: { ...request, stream: true },
      onDelta: request.stream ? onDelta : undefined,
    }),
  );
