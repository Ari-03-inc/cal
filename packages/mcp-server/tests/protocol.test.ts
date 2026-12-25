import { describe, expect, test } from "bun:test";
import {
  handleMcpHttpRequest,
  handleMcpMessage,
  LATEST_PROTOCOL_VERSION,
  LEGACY_PROTOCOL_VERSION,
  type McpHttpContext,
  type ProposalView,
} from "../src";
import {
  ALL_SCOPES,
  ask,
  call,
  local,
  MemoryBackend,
  modern,
  request,
  serverFor,
  task,
  toolNames,
} from "./helpers";

const VERSION = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const all: McpHttpContext = { scopes: ALL_SCOPES };

function post(
  body: unknown,
  headers: Record<string, string> = {},
  context: McpHttpContext = all,
  backend = new MemoryBackend({ tasks: [task("a")] }),
) {
  return handleMcpHttpRequest(
    serverFor(backend),
    new Request("https://cal.test/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    context,
  );
}
// A well-formed 2026-07-28 request, but for `headers`, where undefined leaves one out.
function postModern(
  method: string,
  params: { name?: string; uri?: string } = {},
  headers: Record<string, string | undefined> = {},
  ...rest: [McpHttpContext?, MemoryBackend?]
) {
  const name = params.name ?? params.uri;
  const sent = {
    "Mcp-Protocol-Version": LATEST_PROTOCOL_VERSION,
    "Mcp-Method": method,
    ...(name !== undefined && { "Mcp-Name": name }),
    ...headers,
  };
  const given = Object.entries(sent).filter((each): each is [string, string] => Boolean(each[1]));
  return post(request(method, { ...modern, ...params }), Object.fromEntries(given), ...rest);
}
const errorOf = async (response: Response) =>
  ((await response.json()) as { error: { code: number; data?: Record<string, unknown> } }).error;

const CORE = [
  "get_schedule",
  "list_tasks",
  "list_habits",
  "list_projects_and_areas",
  "propose_schedule",
  "propose_changes",
  "commit_proposal",
  "upsert_task",
  "complete_task",
  "log_habit",
  "pause_habit",
];

describe("messages", () => {
  test("server/discover describes the server in one answer", async () => {
    const result = await ask(new MemoryBackend(), "server/discover", modern);
    expect(result).toMatchObject({
      resultType: "complete",
      supportedVersions: ["2026-07-28", "2025-11-25"],
      protocolVersion: "2026-07-28",
      serverInfo: { name: "cal", version: "1.2.3" },
      capabilities: { tools: {}, resources: {} },
      cacheScope: "private",
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "cal" } },
    });
    expect((result.tools as { name: string }[]).map((tool) => tool.name)).toEqual(CORE);
    expect(result.resources).toHaveLength(3);
    expect(result.resourceTemplates).toHaveLength(2);
  });

  test("initialize agrees on a version, and offers one it has when asked for another", async () => {
    const init = async (protocolVersion: string) =>
      (await ask(new MemoryBackend(), "initialize", { protocolVersion })).protocolVersion;
    expect(await init("2025-11-25")).toBe("2025-11-25");
    // It has no handshake to agree in.
    expect(await init("2026-07-28")).toBe("2025-11-25");
    expect(await init("2099-01-01")).toBe("2025-11-25");
  });

  test("only the newer revision's results carry its fields", async () => {
    const backend = new MemoryBackend();
    expect(await ask(backend, "ping")).toEqual({});
    expect(await ask(backend, "tools/list", modern)).toMatchObject({ resultType: "complete" });
    expect(await ask(backend, "tools/list")).not.toHaveProperty("resultType");
  });

  test("notifications get no answer and do nothing", async () => {
    const backend = new MemoryBackend({ tasks: [task("a")] });
    const server = serverFor(backend);
    const done = { jsonrpc: "2.0", method: "notifications/initialized" };
    expect(await handleMcpMessage(server, done, local)).toBeUndefined();
    const { id: _id, ...write } = request("tools/call", {
      name: "complete_task",
      arguments: { taskUuid: "a" },
    });
    expect(await handleMcpMessage(server, write, local)).toBeUndefined();
    expect(backend.writes).toBe(0);
  });

  test("tools describe themselves", async () => {
    const { tools } = await ask<{ tools: Record<string, unknown>[] }>(
      new MemoryBackend(),
      "tools/list",
    );
    for (const tool of tools) {
      expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      expect(Object.keys(tool.annotations as object).sort()).toEqual([
        "destructiveHint",
        "idempotentHint",
        "openWorldHint",
        "readOnlyHint",
        "title",
      ]);
    }
    const linked = tools.filter((tool) => tool._meta).map((tool) => tool.name);
    expect(linked).toEqual(["propose_schedule", "propose_changes"]);
    expect(tools.find((tool) => tool.name === "propose_schedule")?._meta).toEqual({
      ui: { resourceUri: "ui://cal/schedule-preview" },
    });
  });

  test("bad messages get the right code", async () => {
    const server = serverFor(new MemoryBackend());
    const code = async (message: unknown) => {
      const response = await handleMcpMessage(server, message, local);
      return response && "error" in response ? response.error.code : undefined;
    };
    expect(await code([request("ping")])).toBe(-32600);
    expect(await code({ jsonrpc: "2.0", id: null, method: "ping" })).toBe(-32600);
    expect(await code(request("nope"))).toBe(-32601);
    expect(await code(request("toString"))).toBe(-32601);
    expect(await code(request("tools/call", { name: "nope" }))).toBe(-32602);
    expect(await code(request("tools/list", { cursor: "x" }))).toBe(-32602);
    expect(await code(request("ping", { _meta: { [VERSION]: "2099-01-01" } }))).toBe(-32022);
  });

  test("a failure inside is reported to the host and only named to the caller", async () => {
    const backend = new MemoryBackend();
    backend.snapshot = () => Promise.reject(new Error("secret path /Users/x/cal.db"));
    const seen: unknown[] = [];
    const response = await handleMcpMessage(
      serverFor(backend, (error) => seen.push(error)),
      request("tools/call", { name: "list_tasks" }),
      local,
    );
    expect(response).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32603, message: "Internal error" },
    });
    expect(seen).toHaveLength(1);
  });
});

describe("HTTP", () => {
  test("only POST is served", async () => {
    for (const method of ["GET", "DELETE", "PUT"]) {
      const response = await handleMcpHttpRequest(
        serverFor(new MemoryBackend()),
        new Request("https://cal.test/mcp", { method }),
        all,
      );
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("POST");
    }
  });

  test("the body must be JSON, and of a sensible size", async () => {
    const plain = await post(request("ping"), { "Content-Type": "text/plain" });
    expect([plain.status, (await errorOf(plain)).code]).toEqual([400, -32700]);
    const broken = await post("{");
    expect([broken.status, (await errorOf(broken)).code]).toEqual([400, -32700]);
    expect((await post(`"${"x".repeat(1024 * 1024)}"`)).status).toBe(413);
    const charset = { "Content-Type": "application/json; charset=utf-8" };
    expect((await post(request("ping"), charset)).status).toBe(200);
  });

  test("no session is ever made", async () => {
    for (const protocolVersion of [LEGACY_PROTOCOL_VERSION, "2025-06-18"]) {
      const response = await post(request("initialize", { protocolVersion }));
      expect(response.status).toBe(200);
      expect(response.headers.has("Mcp-Session-Id")).toBe(false);
      expect(response.headers.get("Mcp-Protocol-Version")).toBe(LEGACY_PROTOCOL_VERSION);
    }
  });

  test("versions are taken from the header or the body, which must agree", async () => {
    const legacy = await post(request("tools/list"), { "Mcp-Protocol-Version": "2025-11-25" });
    expect(legacy.headers.get("Mcp-Protocol-Version")).toBe("2025-11-25");
    expect(((await legacy.json()) as { result: object }).result).not.toHaveProperty("resultType");
    const latest = await postModern("tools/list");
    expect(latest.headers.get("Mcp-Protocol-Version")).toBe("2026-07-28");
    expect(await latest.json()).toMatchObject({ result: { resultType: "complete" } });

    const future = await post(request("ping"), { "Mcp-Protocol-Version": "2099-01-01" });
    expect(future.status).toBe(400);
    expect(await errorOf(future)).toMatchObject({
      code: -32022,
      data: { supported: ["2026-07-28", "2025-11-25"], requested: "2099-01-01" },
    });
    const split = await post(request("ping", modern), { "Mcp-Protocol-Version": "2025-11-25" });
    expect([split.status, (await errorOf(split)).code]).toEqual([400, -32020]);
  });

  test("Mcp-Method and Mcp-Name are checked and echoed", async () => {
    const body = request("tools/call", { name: "list_tasks", arguments: {} });
    const good = await post(body, { "Mcp-Method": "tools/call", "Mcp-Name": "list_tasks" });
    expect(good.status).toBe(200);
    expect(good.headers.get("Mcp-Method")).toBe("tools/call");
    expect(good.headers.get("Mcp-Name")).toBe("list_tasks");
    const wrong: Record<string, string>[] = [
      { "Mcp-Method": "tools/list" },
      { "Mcp-Name": "commit_proposal" },
      { "Mcp-Name": "=?base64?!!?=" },
    ];
    for (const headers of wrong) {
      const bad = await post(body, headers);
      expect([bad.status, (await errorOf(bad)).code]).toEqual([400, -32020]);
    }
    // A name about nothing in the body.
    expect((await post(request("tools/list"), { "Mcp-Name": "list_tasks" })).status).toBe(400);
  });

  test("names that don't fit in a header travel encoded", async () => {
    const encoded = "=?base64?Y2FsOi8vdMO2ZGF5?=";
    const body = request("resources/read", { uri: "cal://töday" });
    const response = await post(body, { "Mcp-Name": encoded });
    expect((await errorOf(response)).code).toBe(-32002);
    expect(response.headers.get("Mcp-Name")).toBe(encoded);
  });

  test("a name that only looks encoded is encoded, so it reads back the same", async () => {
    for (const uri of ["=?base64?!!?=", "=?base64?plain", "=?base64?YQ==?="]) {
      const body = request("resources/read", { uri });
      const echoed = (await post(body)).headers.get("Mcp-Name") ?? "";
      expect(echoed).toBe(`=?base64?${btoa(uri)}?=`);
      expect((await errorOf(await post(body, { "Mcp-Name": echoed }))).code).toBe(-32002);
    }
  });

  test("lists have an ETag that ignores the request's id", async () => {
    for (const method of ["tools/list", "server/discover"]) {
      const send = (
        headers: Record<string, string> = {},
        ...rest: [McpHttpContext?, MemoryBackend?]
      ) => postModern(method, {}, headers, ...rest);
      const first = await send();
      const etag = first.headers.get("ETag") ?? "";
      expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
      const again = await post(
        { ...request(method, modern), id: "other" },
        {
          "Mcp-Protocol-Version": LATEST_PROTOCOL_VERSION,
          "Mcp-Method": method,
          "If-None-Match": etag,
        },
      );
      expect(again.status).toBe(304);
      expect(await again.text()).toBe("");
      expect(again.headers.get("ETag")).toBe(etag);
      expect((await send({ "If-None-Match": '"old"' })).status).toBe(200);
      const backend = new MemoryBackend();
      backend.manageCalendarEvent = async () => ({ eventId: "e" });
      expect((await send({ "If-None-Match": etag }, all, backend)).status).toBe(200);
    }
  });

  test("notifications are accepted with an empty 202", async () => {
    const response = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(response.status).toBe(202);
    expect(await response.text()).toBe("");
  });

  test("a notification's version is checked and answered like a request's", async () => {
    const note = (version?: string) => ({
      jsonrpc: "2.0",
      method: "notifications/initialized",
      ...(version && { params: { _meta: { [VERSION]: version } } }),
    });
    const bad = await post(note("2099-01-01"));
    expect([bad.status, (await errorOf(bad)).code]).toEqual([400, -32022]);
    const answered = async (...args: Parameters<typeof post>) => {
      const response = await post(...args);
      expect(response.status).toBe(202);
      return response.headers.get("Mcp-Protocol-Version");
    };
    expect(await answered(note())).toBe(LEGACY_PROTOCOL_VERSION);
    expect(await answered(note(LATEST_PROTOCOL_VERSION))).toBe(LATEST_PROTOCOL_VERSION);
    for (const version of [LATEST_PROTOCOL_VERSION, LEGACY_PROTOCOL_VERSION])
      expect(await answered(note(), { "Mcp-Protocol-Version": version })).toBe(version);
  });

  test("an unknown method is a 404 only in the newer revision", async () => {
    expect((await postModern("nope")).status).toBe(404);
    expect((await post(request("nope"))).status).toBe(200);
  });

  test("a missing scope is a 403 that asks for it", async () => {
    const context: McpHttpContext = {
      scopes: ["tasks:read"],
      resourceMetadataUrl: "https://cal.test/.well-known/oauth-protected-resource/mcp",
    };
    const call = (name: string) => request("tools/call", { name, arguments: {} });
    expect((await post(call("list_tasks"), {}, context)).status).toBe(200);
    const denied = await post(call("propose_schedule"), {}, context);
    expect(denied.status).toBe(403);
    expect(denied.headers.get("WWW-Authenticate")).toBe(
      'Bearer error="insufficient_scope", scope="proposals:create schedule:read tasks:read", resource_metadata="https://cal.test/.well-known/oauth-protected-resource/mcp"',
    );
    expect((await errorOf(denied)).data).toEqual({
      error: "insufficient_scope",
      requiredScopes: ["proposals:create", "schedule:read", "tasks:read"],
      missingScopes: ["proposals:create", "schedule:read"],
    });
    const today = request("resources/read", { uri: "cal://today" });
    expect((await post(today, {}, context)).status).toBe(403);
  });

  test("a commit's 403 asks for its own scope along with the missing ones", async () => {
    const backend = new MemoryBackend({ tasks: [task("a")] });
    const { proposalId } = await call<ProposalView>(backend, "propose_changes", {
      intents: [{ kind: "complete_task", taskUuid: "a" }],
    });
    const body = request("tools/call", { name: "commit_proposal", arguments: { proposalId } });
    const denied = await post(body, {}, { scopes: ["proposals:create"] }, backend);
    expect(denied.status).toBe(403);
    expect(denied.headers.get("WWW-Authenticate")).toBe(
      'Bearer error="insufficient_scope", scope="proposals:create tasks:write"',
    );
    // A small write never needs it, so its 403 doesn't ask for it.
    const write = request("tools/call", {
      name: "upsert_task",
      arguments: { naturalText: "Call Sam tomorrow 3pm" },
    });
    const refused = await post(write, {}, { scopes: ["tasks:write"] }, backend);
    expect(refused.status).toBe(403);
    expect(refused.headers.get("WWW-Authenticate")).not.toContain("proposals:create");
  });

  test("only allowed origins may call", async () => {
    const context = {
      scopes: ALL_SCOPES,
      allowedOrigins: ["https://claude.ai"],
    };
    const from = (Origin: string) => post(request("ping"), { Origin }, context);
    expect((await from("https://claude.ai")).status).toBe(200);
    expect((await from("https://evil.test")).status).toBe(403);
    expect((await post(request("ping"), {}, context)).status).toBe(200);
  });

  test("no web page may call unless its origin was allowed", async () => {
    for (const context of [all, { ...all, allowedOrigins: [] }]) {
      for (const Origin of ["https://claude.ai", "http://localhost:3000", "null"]) {
        const denied = await post(request("ping"), { Origin }, context);
        expect([denied.status, (await errorOf(denied)).code]).toEqual([403, -32600]);
      }
      expect((await post(request("ping"), {}, context)).status).toBe(200);
    }
  });

  test("nothing is allowed over HTTP but the scopes given", async () => {
    const backend = new MemoryBackend({ tasks: [task("a", { title: "Secret" })] });
    const body = request("tools/call", { name: "list_tasks", arguments: {} });
    // What a careless host, unchecked by types, might pass.
    const careless: unknown[] = [
      {},
      { scopes: undefined },
      { scopes: [] },
      { scopes: "tasks:read" },
      { trustedLocal: true },
      { scopes: [], trustedLocal: true },
    ];
    for (const context of careless) {
      const denied = await post(body, {}, context as McpHttpContext, backend);
      expect(denied.status).toBe(403);
      expect(await denied.text()).not.toContain("Secret");
    }
    // Nor over any other transport that doesn't say it is trusted.
    const response = await handleMcpMessage(serverFor(backend), body, { scopes: [] });
    expect(response).toMatchObject({ error: { code: -32010 } });
  });

  describe("2026-07-28", () => {
    const list = { name: "list_tasks" };
    const refused = async (sent: Promise<Response>) => {
      const response = await sent;
      return [response.status, (await errorOf(response)).code];
    };

    test("needs its headers, and needs them right", async () => {
      expect((await postModern("tools/call", list)).status).toBe(200);
      const wrong = [
        { "Mcp-Protocol-Version": undefined },
        { "Mcp-Method": undefined },
        { "Mcp-Method": "tools/list" },
        { "Mcp-Name": undefined },
        { "Mcp-Name": "commit_proposal" },
      ];
      for (const headers of wrong)
        expect(await refused(postModern("tools/call", list, headers))).toEqual([400, -32020]);
      const uri = { uri: "cal://today" };
      expect((await postModern("resources/read", uri)).status).toBe(200);
      expect(await refused(postModern("resources/read", uri, { "Mcp-Name": undefined }))).toEqual([
        400, -32020,
      ]);
      // A list is about nothing by name.
      expect((await postModern("tools/list")).status).toBe(200);
      expect(await refused(post(request("server/discover")))).toEqual([400, -32020]);
      // server/discover is 2026-07-28 only: legacy version is rejected on HTTP and JSON-RPC.
      expect(
        await refused(
          post(request("server/discover"), {
            "Mcp-Protocol-Version": "2025-11-25",
            "Mcp-Method": "server/discover",
          }),
        ),
      ).toEqual([400, -32022]);
      expect(
        await handleMcpMessage(serverFor(new MemoryBackend()), request("server/discover"), {
          ...local,
          protocolVersion: "2025-11-25",
        }),
      ).toMatchObject({ error: { code: -32022 } });
    });

    test("needs its metadata", async () => {
      const headers = {
        "Mcp-Protocol-Version": LATEST_PROTOCOL_VERSION,
        "Mcp-Method": "tools/list",
      };
      const version = { [VERSION]: LATEST_PROTOCOL_VERSION };
      for (const params of [
        undefined,
        {},
        { _meta: null },
        { _meta: {} },
        { _meta: version },
        { _meta: { ...version, [CAPABILITIES]: "all" } },
        { _meta: { [CAPABILITIES]: {} } },
      ]) {
        const body = { jsonrpc: "2.0", id: 1, method: "tools/list", params };
        expect(await refused(post(body, headers))).toEqual([400, -32602]);
      }
      const server = serverFor(new MemoryBackend());
      for (const message of [request("tools/list", { _meta: version }), request("server/discover")])
        expect(await handleMcpMessage(server, message, local)).toMatchObject({
          error: { code: -32602 },
        });
    });

    test("has no handshake or ping, which 2025-11-25 keeps", async () => {
      for (const method of ["initialize", "ping"]) {
        expect(await refused(postModern(method))).toEqual([404, -32601]);
        expect((await post(request(method))).status).toBe(200);
      }
      // The older revision never had these headers or metadata.
      const body = request("tools/call", { name: "list_tasks", arguments: {} });
      expect((await post(body, { "Mcp-Protocol-Version": "2025-11-25" })).status).toBe(200);
    });
  });
});

test("the source uses web standards only", async () => {
  const allowed = /^(\.\/|zod$|@cal\/(domain|intents|scheduler|theme)$)/;
  let files = 0;
  for await (const file of new Bun.Glob("**/*.ts").scan(`${import.meta.dir}/../src`)) {
    files++;
    const source = await Bun.file(`${import.meta.dir}/../src/${file}`).text();
    const imports = [...source.matchAll(/(?:from|import|require\()\s*\(?["']([^"']+)["']/g)];
    for (const [, name = ""] of imports) expect(name).toMatch(allowed);
    expect(source).not.toMatch(/\b(Bun|process|Buffer|__dirname|require)\b[.(]/);
  }
  expect(files).toBeGreaterThan(10);
  // Nor anything it brings along.
  const built = await Bun.build({
    entrypoints: [`${import.meta.dir}/../src/index.ts`],
    target: "browser",
    packages: "bundle",
  });
  expect(built.success).toBe(true);
  expect(await built.outputs[0]?.text()).not.toMatch(/from\s*["'](node:|electron|expo)/);
});

test("core tools are all that is offered by default", async () => {
  expect(await toolNames(new MemoryBackend())).toEqual(CORE);
});
