import { execFile as nodeExecFile } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  type AiCompletionResult,
  AiError,
  type AiErrorCode,
  type AiRunRequest,
  type CatalogModel,
  type ClaudeIdentity,
  toCatalog,
} from "@cal/ai";
import { isObject } from "./input";

/*
 * Claude through the Claude Code already installed and signed in on this Mac, for personal
 * builds only: Anthropic doesn't allow other apps to offer it, so it is off unless the
 * build turns it on, or in development the launch. Claude Code keeps its own sign-in. Cal asks it who is
 * signed in and never looks at its files or the Keychain.
 */

// A packaged app can be anyone's, so nothing about its launch can turn this on.
export const claudeAgentAllowed = (packaged: boolean) =>
  import.meta.env?.MAIN_VITE_ENABLE_CLAUDE_AGENT === "1" ||
  (!packaged && process.env.CAL_ENABLE_CLAUDE_AGENT === "1");

// What Cal uses of the SDK. Spelled out so tests can stand in for it.
export interface ClaudeQuery extends AsyncIterable<unknown> {
  accountInfo(): Promise<unknown>;
  supportedModels(): Promise<unknown>;
  close(): void;
}
export interface ClaudeQueryOptions {
  pathToClaudeCodeExecutable: string;
  cwd: string;
  env: Record<string, string | undefined>;
  tools: string[];
  allowedTools: string[];
  settingSources: [];
  plugins: [];
  mcpServers: Record<string, never>;
  strictMcpConfig: boolean;
  persistSession: boolean;
  includePartialMessages?: boolean;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  systemPrompt?: string;
  outputFormat?: { type: "json_schema"; schema: Record<string, unknown> };
}
export interface ClaudeUserMessage {
  type: "user";
  message: { role: "user"; content: string };
  parent_tool_use_id: null;
}
export interface ClaudeSdk {
  query(params: {
    prompt: AsyncIterable<ClaudeUserMessage>;
    options: ClaudeQueryOptions;
  }): ClaudeQuery;
}

// Runs a program without a shell and gives back what it printed.
export type RunFile = (
  file: string,
  args: readonly string[],
  options: { env: Record<string, string | undefined>; signal?: AbortSignal },
) => Promise<string>;

const runFile: RunFile = (file, args, options) =>
  new Promise((resolve, reject) => {
    // Signed out, it exits with an error and still prints its answer.
    nodeExecFile(file, [...args], { ...options, timeout: 15_000 }, (error, stdout) =>
      stdout ? resolve(stdout) : error ? reject(error) : resolve(""),
    );
  });

// Apps opened from the Dock don't get the shell's PATH, so the usual places are tried too.
function findClaude(): string | undefined {
  const home = homedir();
  const folders = [
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean),
    join(home, ".local/bin"),
    join(home, ".claude/local"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  return folders
    .map((folder) => join(folder, "claude"))
    .find((file) => {
      try {
        accessSync(file, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
}

// All that Claude Code gets of Cal's environment: what a program needs to run and to find its
// own sign-in. Everything else stays out, so no API key or cloud account can be billed instead
// of the plan this connection says it uses.
const PASSED_ON =
  /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|LANG|LC_\w+|TERM|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|XDG_(CONFIG|CACHE|DATA)_HOME)$/;
const planOnly = (env: Record<string, string | undefined>) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => PASSED_ON.test(name)));

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

const NOT_A_PLAN = "Claude Code isn't signed in with a Claude plan.";
// Who Claude Code says it bills. Throws unless that is plainly a Claude subscription: not an
// API key, a cloud provider or a gateway, nor an answer that leaves it open.
function subscription(info: unknown): ClaudeIdentity {
  const account = isObject(info) ? info : {};
  const [email, organization] = [text(account.email), text(account.organization)];
  const [tokenSource, keySource] = [text(account.tokenSource), text(account.apiKeySource)];
  const subscriptionType = text(account.subscriptionType);
  const apiProvider = text(account.apiProvider);
  if (
    apiProvider !== "firstParty" ||
    !subscriptionType ||
    !email ||
    // Left out for a claude.ai sign-in, or named as one. Others are keys and tokens set by hand.
    (tokenSource !== undefined && tokenSource !== "claude.ai") ||
    (keySource !== undefined && keySource !== "none" && keySource !== "oauth")
  )
    throw new AiError("auth_invalid", NOT_A_PLAN);
  return {
    email,
    ...(organization && { organization }),
    subscriptionType,
    ...(tokenSource && { tokenSource }),
    apiProvider,
  };
}

// Throws unless `info` is the very account and plan that was connected.
function sameSubscription(info: unknown, connected: ClaudeIdentity | undefined) {
  const current = subscription(info);
  const same =
    connected !== undefined &&
    current.email === connected.email &&
    current.organization === connected.organization &&
    current.subscriptionType === connected.subscriptionType &&
    current.tokenSource === connected.tokenSource &&
    current.apiProvider === connected.apiProvider;
  if (!same)
    throw new AiError(
      "auth_invalid",
      "Claude Code's account or plan has changed. Reconnect Claude Code in Settings > AI.",
    );
}

// Input for a query that holds its question back until `ask` is called. `end` finishes it,
// asked or not.
function heldBack() {
  const { promise: answer, resolve } = Promise.withResolvers<string | undefined>();
  const { promise: over, resolve: finish } = Promise.withResolvers<void>();
  const input: AsyncIterable<ClaudeUserMessage> = {
    async *[Symbol.asyncIterator]() {
      const content = await answer;
      if (content === undefined) return;
      yield { type: "user", message: { role: "user", content }, parent_tool_use_id: null };
      // Closing the input early could cut the answer short.
      await over;
    },
  };
  return {
    input,
    ask: (prompt: string) => resolve(prompt),
    end: () => {
      resolve(undefined);
      finish();
    },
  };
}
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

const ERRORS: Record<string, AiErrorCode> = {
  authentication_failed: "auth_invalid",
  oauth_org_not_allowed: "auth_invalid",
  account_on_hold: "auth_invalid",
  verification_required: "auth_invalid",
  billing_error: "quota_exceeded",
  rate_limit: "quota_exceeded",
  overloaded: "rate_limited",
  model_not_found: "model_not_found",
  max_output_tokens: "invalid_output",
};
const MESSAGES: Partial<Record<AiErrorCode, string>> = {
  auth_invalid:
    "Claude Code isn't signed in. Run `claude` in Terminal and sign in, then reconnect.",
  quota_exceeded: "You've reached your Claude plan's usage limit for now.",
};

export interface ClaudeAccount {
  email?: string;
  plan?: string;
}

export function createClaudeAgent({
  // Off unless the caller has checked `claudeAgentAllowed`.
  enabled = false,
  // Loaded only when used: builds without it never touch the SDK.
  loadSdk = async () => await import("@anthropic-ai/claude-agent-sdk"),
  execFile = runFile,
  locate = findClaude,
  env = process.env,
}: {
  enabled?: boolean;
  loadSdk?: () => Promise<ClaudeSdk>;
  execFile?: RunFile;
  locate?: () => string | undefined;
  env?: Record<string, string | undefined>;
} = {}) {
  const requireEnabled = () => {
    if (!enabled) throw new AiError("disabled", "This version of Cal can't use Claude Code.");
  };
  const program = () => {
    const file = locate();
    if (!file)
      throw new AiError("provider_error", "Claude Code isn't installed on this Mac. Install it.");
    return file;
  };

  // Runs one query with nothing of the user's within its reach: no tools, no settings, an
  // empty folder. It is always closed, and at once when `signal` aborts. It starts without a
  // question; `work` gets `ask` to put one, once it knows who would pay.
  async function isolated<T>(
    extra: Partial<ClaudeQueryOptions>,
    signal: AbortSignal | undefined,
    work: (query: ClaudeQuery, ask: (prompt: string) => void) => Promise<T>,
  ): Promise<T> {
    const { query } = await loadSdk().catch(() => {
      throw new AiError("provider_error", "Cal couldn't start Claude Code.");
    });
    const pathToClaudeCodeExecutable = program();
    if (signal?.aborted) throw new AiError("cancelled");
    const cwd = mkdtempSync(join(tmpdir(), "cal-claude-"));
    const { input, ask, end } = heldBack();
    let run: ClaudeQuery | undefined;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      end();
      try {
        run?.close();
      } catch {
        // The folder still has to go, and the SDK's own error may quote Claude Code.
      }
    };
    try {
      run = query({
        prompt: input,
        options: {
          pathToClaudeCodeExecutable,
          cwd,
          env: planOnly(env),
          tools: [],
          allowedTools: [],
          settingSources: [],
          plugins: [],
          mcpServers: {},
          strictMcpConfig: true,
          persistSession: false,
          ...extra,
        },
      });
      signal?.addEventListener("abort", close, { once: true });
      return await work(run, ask);
    } catch (error) {
      if (signal?.aborted) throw new AiError("cancelled");
      // What the SDK throws can quote what Claude Code printed.
      throw error instanceof AiError
        ? error
        : new AiError("provider_error", "Claude Code stopped before it answered.");
    } finally {
      signal?.removeEventListener("abort", close);
      close();
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  // The account and models Claude Code has. It is never asked a question, so nothing is billed.
  // `check` sees the account first.
  const discover = (
    connectionId: string,
    signal: AbortSignal | undefined,
    check: (info: unknown) => void,
  ) =>
    isolated({}, signal, async (run) => {
      const [info, listed] = await Promise.all([run.accountInfo(), run.supportedModels()]);
      check(info);
      if (!Array.isArray(listed) || !listed.every((model) => isObject(model) && text(model.value)))
        throw new AiError("provider_error", "Claude Code's list of models couldn't be read.", {
          connectionId,
        });
      const models: CatalogModel[] = toCatalog(
        { connectionId, provider: "claude_agent", authKind: "claude_agent" },
        listed.map((model) => ({
          id: model.value,
          resolvedModelId: text(model.resolvedModel),
          displayName: text(model.displayName),
          description: text(model.description),
          reported: {
            streaming: true,
            structuredOutputs: true,
            effortLevels:
              model.supportsEffort === true && Array.isArray(model.supportedEffortLevels)
                ? model.supportedEffortLevels.filter((level: unknown) => typeof level === "string")
                : [],
          },
        })),
      );
      return { identity: subscription(info), models };
    });

  return {
    enabled,

    // Who is signed in, as `claude auth status` tells it. Throws unless it is a Claude plan.
    async account(signal?: AbortSignal): Promise<ClaudeAccount> {
      requireEnabled();
      const printed = await execFile(program(), ["auth", "status"], {
        env: planOnly(env),
        signal,
      }).catch(() => "");
      if (signal?.aborted) throw new AiError("cancelled");
      let status: unknown;
      try {
        status = JSON.parse(printed);
      } catch {
        // Not an answer.
      }
      if (!isObject(status))
        throw new AiError("provider_error", "Claude Code didn't say who is signed in. Update it.");
      if (status.loggedIn !== true) throw new AiError("auth_invalid", MESSAGES.auth_invalid);
      if (status.authMethod !== "claude.ai" || !text(status.subscriptionType))
        throw new AiError("auth_invalid", NOT_A_PLAN);
      return { email: text(status.email), plan: text(status.subscriptionType) };
    },

    // For a new connection: the account Claude Code bills, which must be a Claude plan, and
    // its models.
    async discover(connectionId: string, signal?: AbortSignal) {
      requireEnabled();
      return discover(connectionId, signal, subscription);
    },

    // The models Claude Code offers, as long as it is still signed in as `identity`.
    async listModels(
      connectionId: string,
      identity: ClaudeIdentity | undefined,
      signal?: AbortSignal,
    ): Promise<CatalogModel[]> {
      requireEnabled();
      const check = (info: unknown) => sameSubscription(info, identity);
      return (await discover(connectionId, signal, check)).models;
    },

    async complete({
      model,
      identity,
      request,
      signal,
      onDelta,
    }: {
      model: CatalogModel;
      // The account the connection was made with.
      identity: ClaudeIdentity | undefined;
      request: AiRunRequest;
      signal?: AbortSignal;
      onDelta?: (text: string) => void;
    }): Promise<AiCompletionResult> {
      requireEnabled();
      const { connectionId, modelId } = model;
      const fail = (code: AiErrorCode, message = MESSAGES[code]) =>
        new AiError(code, message, { connectionId, modelId });
      const { system, prompt, schema } = request;
      const effort = EFFORTS.find((level) => level === request.effort);
      const extra: Partial<ClaudeQueryOptions> = {
        model: modelId,
        systemPrompt: system,
        includePartialMessages: true,
        ...(effort && { effort }),
        ...(schema && { outputFormat: { type: "json_schema", schema: schema.schema } }),
      };
      return isolated(extra, signal, async (run, ask) => {
        // The question leaves Cal only once it is certain whose plan it runs on: Claude Code
        // may have been signed in to something else since it was connected.
        sameSubscription(await run.accountInfo(), identity);
        if (signal?.aborted) throw fail("cancelled");
        ask(prompt);
        let problem: AiErrorCode | undefined;
        for await (const message of run) {
          if (signal?.aborted) throw fail("cancelled");
          if (!isObject(message)) continue;
          if (message.type === "stream_event") {
            const event = isObject(message.event) ? message.event : {};
            const delta = isObject(event.delta) ? event.delta : {};
            const said = delta.type === "text_delta" ? text(delta.text) : undefined;
            if (said && request.stream) onDelta?.(said);
          } else if (message.type === "assistant" && typeof message.error === "string")
            problem = ERRORS[message.error] ?? "provider_error";
          else if (
            message.type === "rate_limit_event" &&
            isObject(message.rate_limit_info) &&
            message.rate_limit_info.status === "rejected"
          )
            problem = "quota_exceeded";
          else if (message.type === "result") {
            if (message.subtype === "error_max_structured_output_retries")
              throw fail("invalid_output");
            if (message.subtype !== "success" || message.is_error === true)
              throw fail(problem ?? "provider_error");
            const json = message.structured_output;
            if (schema && !isObject(json)) throw fail("invalid_output");
            const usage = isObject(message.usage) ? message.usage : {};
            const { input_tokens: inputTokens, output_tokens: outputTokens } = usage;
            return {
              text: schema ? JSON.stringify(json) : (text(message.result) ?? ""),
              ...(schema && { json }),
              model: { connectionId, modelId },
              usage: {
                ...(typeof inputTokens === "number" && { inputTokens }),
                ...(typeof outputTokens === "number" && { outputTokens }),
              },
            };
          }
        }
        throw fail(
          problem ?? "network",
          problem ? undefined : "The answer stopped before it was finished.",
        );
      });
    },
  };
}

export type ClaudeAgent = ReturnType<typeof createClaudeAgent>;
