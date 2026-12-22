import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AiRunRequest } from "@cal/ai";
import { createAiService } from "../src/main/ai";
import {
  type ClaudeQueryOptions,
  type ClaudeSdk,
  claudeAgentAllowed,
  createClaudeAgent,
  type RunFile,
} from "../src/main/ai/claudeAgent";
import { createAiStore } from "../src/main/ai/store";
import { createVault } from "../src/main/ai/vault";

/* The Claude Code adapter with a stand-in for the SDK and the `claude` program. */

interface Started {
  // The questions it was asked.
  asked: string[];
  options: ClaudeQueryOptions;
  cwdFiles: string[];
  closed: number;
}

let dir = "";
let started: Started[] = [];
let programs: { file: string; args: readonly string[]; env: Record<string, string | undefined> }[] =
  [];
let loads = 0;
let status: unknown;
let account: unknown;
const PLAN = {
  email: "sam@example.com",
  organization: "Sam's",
  subscriptionType: "max",
  apiProvider: "firstParty",
};
let messages: (closed: Promise<void>) => AsyncGenerator<unknown>;
let supported: () => Promise<unknown>;
let onClose = () => {};

const sdk: ClaudeSdk = {
  query: ({ prompt, options }) => {
    const run: Started = { asked: [], options, cwdFiles: readdirSync(options.cwd), closed: 0 };
    started.push(run);
    const { promise, resolve } = Promise.withResolvers<void>();
    // Like the real one, it answers once it has been asked something.
    const input = prompt[Symbol.asyncIterator]();
    const first = input.next().then((next) => {
      if (!next.done) run.asked.push(next.value.message.content);
    });
    const said = (async function* () {
      await first;
      yield* messages(promise);
    })();
    return {
      [Symbol.asyncIterator]: () => said,
      accountInfo: async () => account,
      supportedModels: () => supported(),
      close: () => {
        run.closed++;
        resolve();
        onClose();
      },
    };
  },
};
const execFile: RunFile = async (file, args, { env }) => {
  programs.push({ file, args, env });
  return typeof status === "string" ? status : JSON.stringify(status);
};
const PASSED = { PATH: "/bin", HOME: "/Users/sam", LC_ALL: "en_US.UTF-8", XDG_CONFIG_HOME: "/x" };
// Any of these could move the bill, or hand Claude Code something it has no need of.
const KEPT_BACK = {
  ANTHROPIC_API_KEY: "sk-ant-secret",
  ANTHROPIC_BASE_URL: "https://proxy.example",
  CLAUDE_CODE_USE_BEDROCK: "1",
  CLAUDE_CODE_OAUTH_TOKEN: "secret",
  CLAUDE_CONFIG_DIR: "/elsewhere",
  AWS_ACCESS_KEY_ID: "secret",
  AWS_PROFILE: "work",
  GOOGLE_APPLICATION_CREDENTIALS: "/key.json",
  AZURE_API_KEY: "secret",
  OPENAI_API_KEY: "secret",
  GITHUB_TOKEN: "secret",
  XDG_RUNTIME_DIR: "/run",
  MY_PATH: "/x",
};
const agent = (enabled = true) =>
  createClaudeAgent({
    enabled,
    loadSdk: async () => {
      loads++;
      return sdk;
    },
    execFile,
    locate: () => "/opt/claude",
    env: { ...PASSED, ...KEPT_BACK },
  });
const makeService = (enabled = true) =>
  createAiService({
    vault: createVault(join(dir, "ai-vault.json"), {
      available: () => true,
      encrypt: (text) => Buffer.from(text),
      decrypt: (data) => data.toString(),
    }),
    store: createAiStore(join(dir, "ai-state.json")),
    onChange: () => undefined,
    fetch: () => Promise.reject(new Error("Offline")),
    claude: agent(enabled),
  });
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("Expected a rejection");
    },
    (error: unknown) => error,
  );
const coded = (code: string) => expect.objectContaining({ code });
const ask = (over: Partial<AiRunRequest> = {}): AiRunRequest => ({
  requestId: "r1",
  role: "fast",
  system: "Be brief.",
  prompt: "Hello",
  ...over,
});
const success = (over: object = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  result: "Hi",
  usage: { input_tokens: 5, output_tokens: 1 },
  ...over,
});
const ISOLATED: Partial<ClaudeQueryOptions> = {
  tools: [],
  allowedTools: [],
  settingSources: [],
  plugins: [],
  mcpServers: {},
  strictMcpConfig: true,
  persistSession: false,
};
async function connected() {
  const service = makeService();
  const connection = await service.connectClaudeAgent();
  service.setEnabled(true);
  started = [];
  return { service, connection, model: { connectionId: connection.id, modelId: "opus" } };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cal-claude-test-"));
  started = [];
  programs = [];
  loads = 0;
  account = PLAN;
  onClose = () => {};
  status = {
    loggedIn: true,
    authMethod: "claude.ai",
    email: "sam@example.com",
    subscriptionType: "max",
  };
  messages = async function* () {
    yield success();
  };
  supported = async () => [
    {
      value: "opus",
      resolvedModel: "claude-opus-5-6",
      displayName: "Opus",
      description: "Most capable",
      supportsEffort: true,
      supportedEffortLevels: ["low", "high", "max"],
    },
    { value: "haiku", displayName: "Haiku", description: "Fastest" },
  ];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the switch for Claude Code", () => {
  test("a packaged app has to be built with it; only in development can a launch ask", () => {
    const names = ["CAL_ENABLE_CLAUDE_AGENT", "MAIN_VITE_ENABLE_CLAUDE_AGENT"] as const;
    const [launch, build] = names;
    const before = names.map((name) => process.env[name]);
    const allowed = () => ({
      development: claudeAgentAllowed(false),
      packaged: claudeAgentAllowed(true),
    });
    try {
      for (const name of names) delete process.env[name];
      expect(allowed()).toEqual({ development: false, packaged: false });
      expect(createClaudeAgent().enabled).toBe(false);
      process.env[launch] = "true";
      expect(allowed()).toEqual({ development: false, packaged: false });
      process.env[launch] = "1";
      expect(allowed()).toEqual({ development: true, packaged: false });
      delete process.env[launch];
      process.env[build] = "1";
      expect(allowed()).toEqual({ development: true, packaged: true });
    } finally {
      for (const [at, name] of names.entries()) {
        const value = before[at];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("off, it connects, lists and runs nothing, whatever was connected before", async () => {
    const { connection, model } = await connected();
    loads = 0;
    programs = [];
    const service = makeService(false);
    expect(service.state()).toMatchObject({
      claudeAgentEnabled: false,
      connections: [],
      models: [],
    });
    expect(await failure(service.connectClaudeAgent())).toEqual(coded("disabled"));
    expect(await failure(service.run(ask({ model })))).toEqual(coded("disabled"));
    expect(await failure(service.refreshModels(connection.id, { force: true }))).toEqual(
      coded("disabled"),
    );
    // Refreshing everything passes it over.
    await service.refreshModels(undefined, { force: true });
    expect([loads, programs, started]).toEqual([0, [], []]);
    // The adapter itself refuses too.
    expect(await failure(agent(false).account())).toEqual(coded("disabled"));
    expect(await failure(agent(false).listModels("a", undefined))).toEqual(coded("disabled"));
    // Turned on again, the connection is back.
    expect(makeService().state().connections).toHaveLength(1);
  });
});

describe("connecting Claude Code", () => {
  test("asks the program who is signed in, and never with an API key around", async () => {
    const connection = await makeService().connectClaudeAgent();
    expect(programs).toEqual([{ file: "/opt/claude", args: ["auth", "status"], env: PASSED }]);
    expect(connection).toMatchObject({
      provider: "claude_agent",
      authKind: "claude_agent",
      accountLabel: "sam@example.com",
      modelCount: 2,
      status: "ready",
    });
    expect(started[0]?.options.env).toEqual(PASSED);
    // Claude Code keeps its own sign-in, so there is no secret to store.
    expect(existsSync(join(dir, "ai-vault.json"))).toBe(false);
  });

  test("lists models without asking one anything", async () => {
    const service = makeService();
    const { id } = await service.connectClaudeAgent();
    const [run, ...others] = started;
    expect(others).toEqual([]);
    expect(run?.options).toMatchObject(ISOLATED);
    // Its question never comes: the input ends without a message.
    await Bun.sleep(1);
    expect(run?.asked).toEqual([]);
    expect(run?.closed).toBeGreaterThan(0);
    expect(service.state().models).toEqual([
      expect.objectContaining({
        connectionId: id,
        modelId: "opus",
        resolvedModelId: "claude-opus-5-6",
        displayName: "Opus",
        description: "Most capable",
        capabilities: expect.objectContaining({ effortLevels: ["low", "high", "max"] }),
      }),
      expect.objectContaining({
        modelId: "haiku",
        capabilities: expect.objectContaining({ effortLevels: [] }),
      }),
    ]);
  });

  test("closes it when listing fails, and connects nothing", async () => {
    supported = () => Promise.reject(new Error("token sk-ant-oat01-secret"));
    const service = makeService();
    const error = await failure(service.connectClaudeAgent());
    expect(error).toEqual(coded("provider_error"));
    expect(String(error)).not.toContain("secret");
    expect(started[0]?.closed).toBeGreaterThan(0);
    expect(service.state().connections).toEqual([]);
  });

  test("needs a Claude plan, signed in", async () => {
    for (const [answer, code] of [
      [{ loggedIn: false }, "auth_invalid"],
      [{ loggedIn: true, authMethod: "api_key" }, "auth_invalid"],
      ["not json", "provider_error"],
    ] as const) {
      status = answer;
      expect(await failure(makeService().connectClaudeAgent())).toEqual(coded(code));
    }
    expect(started).toEqual([]);
  });

  test("a refresh gets as long as connecting does", async () => {
    const { service, connection } = await connected();
    const timers = spyOn(globalThis, "setTimeout");
    try {
      await service.refreshModels(connection.id, { force: true });
      const delays = timers.mock.calls.map(([, delay]) => delay);
      expect(delays).toContain(60_000);
      expect(delays).not.toContain(15_000);
    } finally {
      timers.mockRestore();
    }
  });

  test("connecting again updates the one connection", async () => {
    const { service, connection } = await connected();
    expect((await service.connectClaudeAgent()).id).toBe(connection.id);
    expect(service.state().connections).toHaveLength(1);
  });
});

describe("asking Claude Code", () => {
  test("gives it no tools, no settings and an empty folder that goes away", async () => {
    const { service, model } = await connected();
    expect(await service.run(ask({ model, effort: "high" }))).toEqual({
      text: "Hi",
      model,
      usage: { inputTokens: 5, outputTokens: 1 },
    });
    const [run] = started;
    expect(run?.asked).toEqual(["Hello"]);
    const options: unknown = run?.options;
    expect(options).toEqual({
      ...ISOLATED,
      pathToClaudeCodeExecutable: "/opt/claude",
      cwd: expect.any(String),
      env: PASSED,
      includePartialMessages: true,
      model: "opus",
      effort: "high",
      systemPrompt: "Be brief.",
    });
    expect(run?.cwdFiles).toEqual([]);
    expect(existsSync(run?.options.cwd ?? "")).toBe(false);
    expect(run?.closed).toBeGreaterThan(0);
  });

  test("asks for JSON with the schema and gives back the object", async () => {
    const { service, model } = await connected();
    messages = async function* () {
      yield success({ structured_output: { ok: true } });
    };
    const schema = { type: "object" };
    const result = await service.run(ask({ model, schema: { name: "answer", schema } }));
    expect(result).toMatchObject({ json: { ok: true }, text: '{"ok":true}' });
    expect(started[0]?.options.outputFormat).toEqual({ type: "json_schema", schema });
    messages = async function* () {
      yield success();
    };
    expect(await failure(service.run(ask({ model, schema: { name: "answer", schema } })))).toEqual(
      coded("invalid_output"),
    );
  });

  test("streams text to whoever asked for it", async () => {
    const { service, model } = await connected();
    messages = async function* () {
      yield {
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } },
      };
      yield success();
    };
    const heard: string[] = [];
    await service.run(ask({ model }), ({ kind }) => heard.push(kind));
    await service.run(ask({ model, stream: true }), ({ kind }) => heard.push(kind));
    expect(heard).toEqual(["done", "delta", "done"]);
  });

  test("cancelling closes it at once", async () => {
    const { service, model } = await connected();
    // biome-ignore lint/correctness/useYield: it never gets to say anything.
    messages = async function* (closed) {
      await closed;
    };
    const run = failure(service.run(ask({ model })));
    while (started.length === 0) await Bun.sleep(1);
    expect(started[0]?.closed).toBe(0);
    service.cancel("r1");
    expect(started[0]?.closed).toBeGreaterThan(0);
    expect(await run).toEqual(coded("cancelled"));
    await Bun.sleep(5);
    expect(existsSync(started[0]?.options.cwd ?? "")).toBe(false);
  });

  test("a close that fails changes nothing: not the answer, the error or the cleanup", async () => {
    const { service, model } = await connected();
    onClose = () => {
      throw new Error("token sk-ant-oat01-secret");
    };
    expect((await service.run(ask({ model }))).text).toBe("Hi");
    // biome-ignore lint/correctness/useYield: it fails before it says anything.
    messages = async function* () {
      throw new Error("exit code 1");
    };
    const error = await failure(service.run(ask({ model })));
    expect(error).toEqual(coded("provider_error"));
    expect(String(error)).toContain("Claude Code stopped before it answered.");
    // biome-ignore lint/correctness/useYield: it never gets to say anything.
    messages = async function* (closed) {
      await closed;
    };
    const run = failure(service.run(ask({ model })));
    while (started.length < 3) await Bun.sleep(1);
    service.cancel("r1");
    expect(await run).toEqual(coded("cancelled"));
    await Bun.sleep(5);
    expect(started.map(({ closed }) => closed)).toEqual([1, 1, 1]);
    expect(started.map(({ options }) => existsSync(options.cwd))).toEqual([false, false, false]);
  });

  test("closes it after a failure, and says what kind it was", async () => {
    const { service, model } = await connected();
    const cases: [string, () => AsyncGenerator<unknown>][] = [
      [
        "quota_exceeded",
        async function* () {
          yield { type: "assistant", error: "rate_limit" };
          yield success({ is_error: true });
        },
      ],
      [
        "provider_error",
        // biome-ignore lint/correctness/useYield: it fails before it says anything.
        async function* () {
          throw new Error("exit code 1");
        },
      ],
      ["network", async function* () {}],
      [
        "auth_invalid",
        async function* () {
          yield { type: "assistant", error: "authentication_failed" };
          yield { type: "result", subtype: "error_during_execution" };
        },
      ],
    ];
    for (const [code, said] of cases) {
      messages = said;
      started = [];
      expect(await failure(service.run(ask({ model })))).toEqual(coded(code));
      expect(started[0]?.closed).toBeGreaterThan(0);
    }
    expect(service.state().connections[0]?.status).toBe("expired");
  });
});

describe("whose plan Claude Code runs on", () => {
  // What it may report instead of the plan that was connected.
  const OTHERS: [string, unknown][] = [
    ["an API key", { ...PLAN, apiKeySource: "ANTHROPIC_API_KEY" }],
    ["a key helper", { ...PLAN, tokenSource: "apiKeyHelper" }],
    ["a token set by hand", { ...PLAN, tokenSource: "CLAUDE_CODE_OAUTH_TOKEN" }],
    ["Bedrock", { apiProvider: "bedrock" }],
    ["Vertex, with a plan as well", { ...PLAN, apiProvider: "vertex" }],
    ["Foundry", { ...PLAN, apiProvider: "foundry" }],
    ["a gateway", { ...PLAN, apiProvider: "gateway" }],
    ["no plan", { ...PLAN, subscriptionType: undefined }],
    ["nobody in particular", { ...PLAN, email: undefined }],
    ["no provider", { ...PLAN, apiProvider: undefined }],
    ["nothing", undefined],
  ];

  test("is kept with the connection, past a restart", async () => {
    const { connection } = await connected();
    expect(connection.claude).toEqual(PLAN);
    expect(makeService().state().connections[0]?.claude).toEqual(PLAN);
  });

  test.each(OTHERS)("connecting refuses %s", async (_what, reported) => {
    account = reported;
    const service = makeService();
    expect(await failure(service.connectClaudeAgent())).toEqual(coded("auth_invalid"));
    expect(service.state().connections).toEqual([]);
    expect(started.map(({ asked, closed }) => [asked, closed])).toEqual([[[], 1]]);
  });

  test.each([
    ...OTHERS,
    ["another person", { ...PLAN, email: "alex@example.com" }],
    ["another organization", { ...PLAN, organization: "Work" }],
    ["another plan", { ...PLAN, subscriptionType: "team" }],
  ] satisfies [string, unknown][])(
    "the question never leaves Cal for %s",
    async (_what, reported) => {
      const { service, model } = await connected();
      account = reported;
      expect(await failure(service.run(ask({ model })))).toEqual(coded("auth_invalid"));
      await Bun.sleep(1);
      expect(started.map(({ asked, closed }) => [asked, closed])).toEqual([[[], 1]]);
      expect(service.state().connections[0]?.status).toBe("expired");
    },
  );

  test("the question waits until Claude Code has said whose plan it is", async () => {
    const { service, model } = await connected();
    const { promise, resolve } = Promise.withResolvers<unknown>();
    account = promise;
    const run = service.run(ask({ model }));
    while (started.length === 0) await Bun.sleep(1);
    await Bun.sleep(5);
    expect(started[0]?.asked).toEqual([]);
    resolve(PLAN);
    expect((await run).text).toBe("Hi");
    expect(started[0]?.asked).toEqual(["Hello"]);
  });

  test("a refresh notices a switch, and reconnecting takes the new account", async () => {
    const { service, connection, model } = await connected();
    account = { ...PLAN, email: "alex@example.com" };
    await service.refreshModels(connection.id, { force: true });
    expect(service.state().connections[0]?.status).toBe("expired");
    expect(await service.connectClaudeAgent()).toMatchObject({
      id: connection.id,
      accountLabel: "alex@example.com",
      status: "ready",
    });
    expect((await service.run(ask({ model }))).text).toBe("Hi");
  });
});
