import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AiError, type AiRunRequest, type AiState } from "@cal/ai";
import { createAiService } from "../src/main/ai";
import {
  chatGptOAuthAllowed,
  createChatGptTokens,
  parseChatGptSecret,
  verifyIdToken,
} from "../src/main/ai/chatgptAuth";
import { createClaudeAgent } from "../src/main/ai/claudeAgent";
import { createAiStore } from "../src/main/ai/store";
import { createVault, type VaultCrypto } from "../src/main/ai/vault";

/*
 * Sign in with ChatGPT against a stand-in for OpenAI that checks what a real one would. The
 * browser is a function that follows the sign-in page back to Cal's own loopback server.
 */

const ISSUER = "https://auth.openai.com";
const CLIENT = "client_issued_1";
const MODEL = "gpt-6.3-astra";
const NOW = Date.UTC(2026, 11, 21, 12);
const HOUR = 60 * 60 * 1000;

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
const jwks = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256" }] };

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
function idToken(claims: object, key: KeyObject = privateKey, header: object = {}) {
  const signed = `${encode({ alg: "RS256", kid: "k1", ...header })}.${encode(claims)}`;
  return `${signed}.${sign("RSA-SHA256", Buffer.from(signed), key).toString("base64url")}`;
}
const goodClaims = {
  iss: ISSUER,
  aud: CLIENT,
  sub: "user-1",
  exp: NOW / 1000 + 3600,
  nonce: "n1",
  email: "sam@example.com",
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const sse = (...events: object[]) =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
const answered = (text: string) =>
  sse(
    { type: "response.output_text.delta", delta: text },
    {
      type: "response.completed",
      response: { status: "completed", output: [], usage: { input_tokens: 9, output_tokens: 2 } },
    },
  );

let dir = "";
let clock = NOW;
// What the stand-in for OpenAI got, and how it answers.
let requests: { url: string; init: RequestInit }[] = [];
let authorizations: URL[] = [];
let scope = "";
let claims: Record<string, unknown> = {};
let callbackQuery: Record<string, string | undefined> = {};
let onExchange = () => {};
let revokeReply: () => Response | Promise<Response>;
let refreshReply: () => Response | Promise<Response>;
let responsesReply: () => Response | Promise<Response>;
let modelsReply: () => Response | Promise<Response>;
let issued = 0;
let browserVisits = true;

const FULL_SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

const flip = (data: Buffer) => Buffer.from(data.map((byte) => byte ^ 0x5a));
const crypto: VaultCrypto = {
  available: () => true,
  encrypt: (text) => flip(Buffer.from(text)),
  decrypt: (data) => flip(data).toString(),
};
const disk = () =>
  readdirSync(dir)
    .map((name) => readFileSync(join(dir, name), "utf8"))
    .join("\n");
const savedState = () => JSON.parse(readFileSync(join(dir, "ai-state.json"), "utf8"));

const form = (init: RequestInit) => Object.fromEntries(new URLSearchParams(String(init.body)));
const bodyOf = ({ init }: { init: RequestInit }) => JSON.parse(String(init.body));
const sentTo = (path: string) => requests.filter(({ url }) => url.endsWith(path));
const tokenOf = ({ init }: { init: RequestInit }) => new Headers(init.headers).get("authorization");

async function openAi(url: string, init: RequestInit): Promise<Response> {
  requests.push({ url, init });
  if (url === `${ISSUER}/.well-known/jwks.json`) return json(jwks);
  if (url === `${ISSUER}/api/accounts/oauth/token`) {
    const fields = form(init);
    if (fields.grant_type === "refresh_token") return refreshReply();
    onExchange();
    const asked = authorizations.at(-1)?.searchParams;
    const challenge = createHash("sha256")
      .update(fields.code_verifier ?? "")
      .digest("base64url");
    if (challenge !== asked?.get("code_challenge")) return json({ error: "invalid_grant" }, 400);
    return json({
      access_token: `access-${++issued}`,
      refresh_token: `refresh-${issued}`,
      expires_in: 3600,
      scope,
      id_token: idToken({
        ...goodClaims,
        aud: fields.client_id,
        exp: clock / 1000 + 3600,
        nonce: asked.get("nonce"),
        ...claims,
      }),
    });
  }
  if (url === `${ISSUER}/api/accounts/oauth/revoke`) return revokeReply();
  if (url === "https://api.openai.com/v1/models") return modelsReply();
  if (url === "https://api.openai.com/v1/responses") return responsesReply();
  throw new Error(`Unexpected request to ${url}`);
}

// The user's browser: signs in and is sent back to Cal.
async function browser(href: string) {
  const url = new URL(href);
  authorizations.push(url);
  if (!browserVisits) return;
  const back = new URL(url.searchParams.get("redirect_uri") ?? "");
  const query = {
    code: "code-1",
    state: url.searchParams.get("state") ?? "",
    client_id: CLIENT,
    ...callbackQuery,
  };
  for (const [name, value] of Object.entries(query))
    if (value !== undefined) back.searchParams.set(name, value);
  const page = await fetch(back);
  expect(page.status).toBe(200);
  expect(page.headers.get("cache-control")).toBe("no-store");
  expect(await page.text()).not.toContain("code-1");
}

const makeService = (over: Partial<Parameters<typeof createAiService>[0]> = {}) =>
  createAiService({
    vault: createVault(join(dir, "ai-vault.json"), crypto),
    store: createAiStore(join(dir, "ai-state.json")),
    onChange: () => undefined,
    fetch: openAi,
    now: () => clock,
    openExternal: browser,
    claude: createClaudeAgent({ enabled: false }),
    chatGptOAuth: true,
    ...over,
  });
const secretOf = (id: string) =>
  parseChatGptSecret(createVault(join(dir, "ai-vault.json"), crypto).get(id));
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
// Signs in, and waits for the model list that comes after.
async function signIn(service: ReturnType<typeof makeService>, id?: string) {
  const connection = await service.connectChatGpt(id);
  while (service.state().refreshing.length > 0) await Bun.sleep(1);
  return connection;
}
// Signed in, with AI on.
async function signedIn() {
  const service = makeService();
  const connection = await signIn(service);
  service.setEnabled(true);
  return { service, connection, model: { connectionId: connection.id, modelId: MODEL } };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cal-chatgpt-"));
  clock = NOW;
  requests = [];
  authorizations = [];
  scope = FULL_SCOPE;
  claims = {};
  callbackQuery = {};
  onExchange = () => {};
  issued = 0;
  browserVisits = true;
  refreshReply = () =>
    json({
      access_token: `access-${++issued}`,
      refresh_token: `refresh-${issued}`,
      expires_in: 3600,
    });
  revokeReply = () => new Response(null);
  responsesReply = () => answered("Hi");
  modelsReply = () =>
    json({
      models: [
        { slug: MODEL, display_name: "Astra 6.3", visibility: "list" },
        { slug: "gpt-hidden", display_name: "Hidden", visibility: "hide" },
        { slug: "gpt-6-mini", display_name: "Mini", visibility: "list" },
      ],
    });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("signing in with ChatGPT", () => {
  test("asks with PKCE, a fresh state and nonce, and comes back to this Mac", async () => {
    const { service } = await signedIn();
    const [first] = authorizations;
    expect(first?.origin + (first?.pathname ?? "")).toBe(`${ISSUER}/api/accounts/authorize`);
    expect(Object.fromEntries(first?.searchParams ?? [])).toEqual({
      response_type: "code",
      client_id: "dynamic_agent_client",
      agent_name_hint: "Cal",
      redirect_uri: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/),
      scope: FULL_SCOPE,
      resource: "https://api.openai.com/v1",
      ext_agent_host_id: expect.stringMatching(/^urn:uuid:[0-9a-f-]{36}$/),
      code_challenge: expect.stringMatching(/^[\w-]{43}$/),
      code_challenge_method: "S256",
      state: expect.stringMatching(/^[\w-]{43}$/),
      nonce: expect.stringMatching(/^[\w-]{43}$/),
    });
    const [exchange] = sentTo("/oauth/token");
    expect(form(exchange?.init ?? {})).toEqual({
      grant_type: "authorization_code",
      client_id: CLIENT,
      code: "code-1",
      code_verifier: expect.stringMatching(/^[\w-]{43}$/),
      redirect_uri: first?.searchParams.get("redirect_uri") ?? "",
      resource: "https://api.openai.com/v1",
    });

    await signIn(service);
    const [, second] = authorizations;
    for (const name of ["state", "nonce", "code_challenge"])
      expect(second?.searchParams.get(name)).not.toBe(first?.searchParams.get(name));
    // The same copy of Cal, though.
    expect(second?.searchParams.get("ext_agent_host_id")).toBe(
      first?.searchParams.get("ext_agent_host_id") ?? "",
    );
  });

  test("keeps the tokens encrypted and shows only the account", async () => {
    const { service, connection } = await signedIn();
    expect(service.state().connections[0]).toMatchObject({
      provider: "chatgpt",
      authKind: "chatgpt_plan",
      accountLabel: "sam@example.com",
      status: "ready",
      modelCount: 2,
    });
    expect(secretOf(connection.id)).toEqual({
      provider: "chatgpt",
      authKind: "chatgpt_plan",
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: NOW + HOUR,
      clientId: CLIENT,
      scopes: FULL_SCOPE.split(" "),
      subject: "user-1",
    });
    for (const secret of ["access-1", "refresh-1", "code-1"]) {
      expect(disk()).not.toContain(secret);
      expect(JSON.stringify(service.state())).not.toContain(secret);
    }
    expect(savedState().chatgpt.hostId).toStartWith("urn:uuid:");
    expect(JSON.stringify(service.state())).not.toContain("urn:uuid:");
  });

  test("saves the issued client before it spends the code, and takes it up again", async () => {
    let seen: unknown;
    onExchange = () => {
      seen = savedState().chatgpt.registration;
      throw new Error("Offline");
    };
    const service = makeService();
    expect(await failure(service.connectChatGpt())).toEqual(coded("network"));
    expect(seen).toEqual({ clientId: CLIENT });
    expect(service.state().connections).toEqual([]);

    onExchange = () => {};
    await signIn(makeService());
    const again = authorizations.at(-1)?.searchParams;
    expect(again?.get("client_id")).toBe(CLIENT);
    expect(again?.has("agent_name_hint")).toBe(false);
    expect(savedState().chatgpt.registration).toBeUndefined();
  });

  test("only a refusal forgets the client and the permission still to ask for", async () => {
    scope = "openid";
    const service = makeService();
    await failure(service.connectChatGpt());
    const registration = { clientId: CLIENT, consent: true };
    expect(savedState().chatgpt.registration).toEqual(registration);

    onExchange = () => {
      throw new Error("Offline");
    };
    expect(await failure(service.connectChatGpt())).toEqual(coded("network"));
    expect(savedState().chatgpt.registration).toEqual(registration);

    browserVisits = false;
    const waiting = failure(service.connectChatGpt());
    while (authorizations.length < 3) await Bun.sleep(1);
    service.cancelConnect();
    expect(await waiting).toEqual(coded("cancelled"));
    expect(savedState().chatgpt.registration).toEqual(registration);

    browserVisits = true;
    callbackQuery = { code: undefined, error: "unauthorized_client" };
    expect(await failure(service.connectChatGpt())).toEqual(coded("auth_invalid"));
    expect(authorizations.at(-1)?.searchParams.get("client_id")).toBe(CLIENT);
    expect(authorizations.at(-1)?.searchParams.get("prompt")).toBe("consent");
    expect(savedState().chatgpt.registration).toBeUndefined();
  });

  test("a request that makes no sense is turned away, and the sign-in goes on", async () => {
    let reply = "";
    const service = makeService({
      openExternal: async (href) => {
        const back = new URL(new URL(href).searchParams.get("redirect_uri") ?? "");
        reply = await new Promise<string>((resolve, reject) => {
          const socket = connect(Number(back.port), back.hostname, () =>
            socket.write(`GET // HTTP/1.1\r\nHost: ${back.host}\r\n\r\n`),
          );
          socket.once("data", (data) => {
            socket.destroy();
            resolve(String(data));
          });
          socket.once("error", reject);
        });
        await browser(href);
      },
    });
    expect((await signIn(service)).status).toBe("ready");
    expect(reply).toStartWith("HTTP/1.1 400");
    expect(reply.toLowerCase()).toContain("connection: close");
  });

  test("an answer that isn't for this sign-in is never exchanged", async () => {
    for (const query of [
      { state: "forged" },
      { state: undefined },
      { iss: "https://evil.example" },
      { client_id: undefined },
      { client_id: "dynamic_agent_client" },
      { code: undefined, error: "access_denied" },
    ]) {
      callbackQuery = query;
      const service = makeService();
      expect(await failure(service.connectChatGpt())).toEqual(coded("auth_invalid"));
      expect(service.state().connections).toEqual([]);
    }
    expect(sentTo("/oauth/token")).toEqual([]);
  });

  test("the server is gone after an answer, a refusal and a cancel", async () => {
    const gone = async () => {
      const uri = authorizations.at(-1)?.searchParams.get("redirect_uri") ?? "";
      expect(await failure(fetch(uri))).toBeInstanceOf(Error);
    };
    await signedIn();
    await gone();
    callbackQuery = { state: "forged" };
    await failure(makeService().connectChatGpt());
    await gone();
    browserVisits = false;
    const service = makeService();
    const waiting = failure(service.connectChatGpt());
    while (authorizations.length < 3) await Bun.sleep(1);
    service.cancelConnect();
    expect(await waiting).toEqual(coded("cancelled"));
    await gone();
  });

  test("a second sign-in takes the place of the first", async () => {
    browserVisits = false;
    const service = makeService();
    const first = failure(service.connectChatGpt());
    while (authorizations.length < 1) await Bun.sleep(1);
    browserVisits = true;
    const connected = await signIn(service);
    expect(await first).toEqual(coded("cancelled"));
    expect(service.state().connections.map(({ id }) => id)).toEqual([connected.id]);
  });

  test("doesn't open the browser when the sign-in couldn't be kept", async () => {
    const service = makeService({
      vault: createVault(join(dir, "ai-vault.json"), { ...crypto, available: () => false }),
    });
    expect(await failure(service.connectChatGpt())).toEqual(coded("vault_unavailable"));
    expect(authorizations).toEqual([]);
  });

  test("without permission to use the plan nothing is connected, and it asks again", async () => {
    scope = "openid profile email offline_access";
    const service = makeService();
    expect(await failure(service.connectChatGpt())).toEqual(coded("auth_invalid"));
    expect(service.state().connections).toEqual([]);
    expect(sentTo("/v1/models")).toEqual([]);
    scope = FULL_SCOPE;
    await signIn(service);
    const again = authorizations.at(-1)?.searchParams;
    expect(again?.get("prompt")).toBe("consent");
    expect(again?.get("client_id")).toBe(CLIENT);
  });

  test("the same account updates its connection; another gets its own", async () => {
    const { service, connection } = await signedIn();
    expect((await signIn(service)).id).toBe(connection.id);
    claims = { sub: "user-2", email: "alex@example.com" };
    expect((await signIn(service)).id).not.toBe(connection.id);
    expect(service.state().connections.map(({ accountLabel }) => accountLabel)).toEqual([
      "sam@example.com",
      "alex@example.com",
    ]);
  });

  test("is connected as soon as it is saved, without waiting for the models", async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const reply = modelsReply;
    modelsReply = async () => {
      await promise;
      return reply();
    };
    const states: AiState[] = [];
    const service = makeService({ onChange: (next) => states.push(next) });
    const { id } = await service.connectChatGpt();
    // The windows hear of the account and its refresh together.
    const loading = { enabled: true, connections: [{ id }], models: [], refreshing: [id] };
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject(loading);
    // The sign-in is over, so there is nothing left to give up on.
    service.cancelConnect();
    expect(service.state()).toMatchObject(loading);
    resolve();
    await Bun.sleep(5);
    expect(states.at(-1)).toMatchObject({ refreshing: [], connections: [{ modelCount: 2 }] });
    expect(states.at(-1)?.models).toHaveLength(2);
  });

  test("stays connected when the first list doesn't come, or can't be saved", async () => {
    const reply = modelsReply;
    modelsReply = () => json({}, 500);
    const service = makeService();
    await signIn(service);
    expect(service.state().connections).toMatchObject([
      { status: "ready", lastError: { code: expect.any(String) } },
    ]);
    await service.clearAllConnections();

    modelsReply = reply;
    const real = createAiStore(join(dir, "ai-state.json"));
    const states: AiState[] = [];
    const unsaving = makeService({
      store: {
        ...real,
        update: (patch) => {
          if (patch.cache) throw new Error("Disk full");
          real.update(patch);
        },
      },
      onChange: (next) => states.push(next),
    });
    await signIn(unsaving);
    expect(states.at(-1)).toMatchObject({ refreshing: [], connections: [{ status: "ready" }] });
  });

  test("reconnecting keeps the account's name when OpenAI leaves it out", async () => {
    const { service, connection } = await signedIn();
    claims = { email: undefined };
    expect((await signIn(service, connection.id)).accountLabel).toBe("sam@example.com");
    expect((await signIn(service)).accountLabel).toBe("sam@example.com");
  });

  test("reconnecting keeps the client and refuses another account", async () => {
    const { service, connection } = await signedIn();
    callbackQuery = { client_id: undefined };
    expect((await signIn(service, connection.id)).id).toBe(connection.id);
    const again = authorizations.at(-1)?.searchParams;
    expect(again?.get("client_id")).toBe(CLIENT);
    expect(again?.get("login_hint")).toBe("sam@example.com");
    const before = secretOf(connection.id);
    claims = { sub: "user-2" };
    expect(await failure(service.connectChatGpt(connection.id))).toEqual(coded("auth_invalid"));
    expect(secretOf(connection.id)).toEqual(before);
  });
});

describe("the ID token", () => {
  const check = (token: string) =>
    verifyIdToken(token, { clientId: CLIENT, nonce: "n1" }, { fetch: openAi, now: () => NOW });

  test("a good one says who signed in", async () => {
    expect(await check(idToken(goodClaims))).toEqual({
      subject: "user-1",
      email: "sam@example.com",
    });
    for (const more of [
      { aud: [CLIENT] },
      { aud: [CLIENT, "x"], azp: CLIENT },
      { azp: CLIENT, nbf: NOW / 1000 },
      // Clocks may differ a little.
      { nbf: NOW / 1000 + 30 },
    ])
      expect(await check(idToken({ ...goodClaims, ...more }))).toMatchObject({
        subject: "user-1",
      });
  });

  test("anything wrong with it is refused", async () => {
    const [head = "", , signature = ""] = idToken(goodClaims).split(".");
    const hours = (count: number) => NOW / 1000 + count * 3600;
    for (const [what, token] of Object.entries({
      "another key": idToken(goodClaims, stranger),
      "changed claims": `${head}.${encode({ ...goodClaims, sub: "user-2" })}.${signature}`,
      unsigned: `${encode({ alg: "none", kid: "k1" })}.${encode(goodClaims)}.`,
      "another algorithm": idToken(goodClaims, privateKey, { alg: "HS256" }),
      "an unknown key": idToken(goodClaims, privateKey, { kid: "k2" }),
      issuer: idToken({ ...goodClaims, iss: "https://evil.example" }),
      audience: idToken({ ...goodClaims, aud: "someone-else" }),
      "a shared audience": idToken({ ...goodClaims, aud: [CLIENT, "x"], azp: "x" }),
      "another party": idToken({ ...goodClaims, azp: "x" }),
      "not valid yet": idToken({ ...goodClaims, nbf: hours(1) }),
      "a start that isn't a time": idToken({ ...goodClaims, nbf: "soon" }),
      nonce: idToken({ ...goodClaims, nonce: "n2" }),
      "no nonce": idToken({ ...goodClaims, nonce: undefined }),
      expired: idToken({ ...goodClaims, exp: hours(-1) }),
      "no expiry": idToken({ ...goodClaims, exp: undefined }),
      nonsense: "a.b.c",
    }))
      expect([what, await failure(check(token))]).toEqual([what, coded("auth_invalid")]);
  });

  test("a key for another algorithm isn't used", async () => {
    const checkWith = (alg?: string) =>
      verifyIdToken(
        idToken(goodClaims),
        { clientId: CLIENT, nonce: "n1" },
        { fetch: async () => json({ keys: [{ ...jwks.keys[0], alg }] }), now: () => NOW },
      );
    expect(await checkWith()).toMatchObject({ subject: "user-1" });
    expect(await failure(checkWith("RS512"))).toEqual(coded("auth_invalid"));
  });

  test("a sign-in with a bad one connects nothing", async () => {
    claims = { nonce: "replayed" };
    const service = makeService();
    expect(await failure(service.connectChatGpt())).toEqual(coded("auth_invalid"));
    expect(service.state().connections).toEqual([]);
    expect(readdirSync(dir)).not.toContain("ai-vault.json");
  });
});

describe("a ChatGPT plan's models", () => {
  test("are the listed ones, in ChatGPT's order", async () => {
    const { service } = await signedIn();
    expect(
      service.state().models.map(({ modelId, displayName }) => [modelId, displayName]),
    ).toEqual([
      [MODEL, "Astra 6.3"],
      ["gpt-6-mini", "Mini"],
    ]);
    expect(sentTo("/v1/models").map(tokenOf)).toEqual(["Bearer access-1"]);
  });

  test("can also come as the API's own list", async () => {
    modelsReply = () => json({ data: [{ id: "gpt-6-mini" }, { id: "whisper-1" }, { id: MODEL }] });
    const { service } = await signedIn();
    expect(service.state().models.map(({ modelId }) => modelId)).toEqual(["gpt-6-mini", MODEL]);
  });

  test("come newest first when the API says when they were made", async () => {
    modelsReply = () =>
      json({
        data: [
          { id: "gpt-6-mini", created: 1 },
          { id: MODEL, created: 3 },
          { id: "gpt-6", created: 2 },
        ],
      });
    const { service } = await signedIn();
    expect(service.state().models.map(({ modelId }) => modelId)).toEqual([
      MODEL,
      "gpt-6",
      "gpt-6-mini",
    ]);
  });

  test("never quote the token", async () => {
    modelsReply = () =>
      json({
        models: [
          { slug: MODEL, display_name: "For access-1", visibility: "list" },
          { slug: "gpt-access-1", visibility: "list" },
        ],
      });
    const { service } = await signedIn();
    expect(service.state().models).toHaveLength(1);
    expect(JSON.stringify(service.state())).not.toContain("access-1");
  });

  test("a list that can't be read isn't an empty one", async () => {
    const { service, connection } = await signedIn();
    for (const body of [{}, { models: null }, { models: [{ visibility: "list" }] }, { data: {} }]) {
      modelsReply = () => json(body);
      const { models, connections } = await service.refreshModels(connection.id, { force: true });
      expect(models).toHaveLength(2);
      expect(connections[0]).toMatchObject({
        status: "ready",
        lastError: { code: "provider_error" },
      });
    }
  });
});

describe("asking on a ChatGPT plan", () => {
  test("sends only what plans take", async () => {
    const { service, model } = await signedIn();
    const result = await service
      .run(ask({ model, effort: "high", schema: { name: "answer", schema: { type: "object" } } }))
      .catch(() => undefined);
    expect(result).toBeUndefined();
    const [sent] = sentTo("/v1/responses");
    expect(sent && tokenOf(sent)).toBe("Bearer access-1");
    // The whole body, so nothing a plan refuses can slip in.
    expect(sent && bodyOf(sent)).toEqual({
      model: MODEL,
      input: [
        { role: "developer", content: "Be brief." },
        { role: "user", content: "Hello" },
      ],
      store: false,
      stream: true,
      reasoning: { effort: "high" },
      text: {
        format: { type: "json_schema", strict: true, name: "answer", schema: { type: "object" } },
      },
    });
  });

  test("always streams, but only passes text on to whoever asked to hear it", async () => {
    const { service, model } = await signedIn();
    const heard: string[] = [];
    const listen = (event: { kind: string }) => heard.push(event.kind);
    expect(await service.run(ask({ model }), listen)).toEqual({
      text: "Hi",
      model,
      usage: { inputTokens: 9, outputTokens: 2 },
    });
    expect(heard).toEqual(["done"]);
    await service.run(ask({ model, stream: true }), listen);
    expect(heard).toEqual(["done", "delta", "done"]);
  });

  test("an answer that breaks off isn't an answer", async () => {
    const { service, model } = await signedIn();
    responsesReply = () => sse({ type: "response.output_text.delta", delta: "Hal" });
    expect(await failure(service.run(ask({ model })))).toEqual(coded("network"));
  });

  test("a used-up plan is an error, never another connection's bill", async () => {
    const { service, connection, model } = await signedIn();
    await service
      .connectApiKey({ provider: "openai", apiKey: "sk-proj-abcdefghijklmnop72F9" })
      .catch(() => undefined);
    modelsReply = () => json({ data: [{ id: MODEL }] });
    await service.connectApiKey({ provider: "openai", apiKey: "sk-proj-abcdefghijklmnop72F9" });
    expect(service.state().connections).toHaveLength(2);
    service.setDefaultModel("fast", model);
    const limits: (() => Response)[] = [
      () => json({ detail: "Limit reached" }, 429, { "retry-after": "60" }),
      () => json({ error: { code: "subscription_sharing_usage_limit_exceeded" } }, 429),
      () =>
        sse({
          type: "response.failed",
          response: { error: { code: "subscription_sharing_usage_limit_exceeded" } },
        }),
    ];
    for (const limit of limits) {
      responsesReply = limit;
      requests = [];
      expect(await failure(service.run(ask()))).toMatchObject({
        code: "quota_exceeded",
        message: expect.stringContaining("Settings > AI"),
      });
      expect(sentTo("/v1/responses").map(tokenOf)).toEqual(["Bearer access-1"]);
    }
    const own = (state: AiState) => state.connections.find(({ id }) => id === connection.id);
    expect(own(service.state())?.status).toBe("ready");

    // Nor once the sign-in has ended.
    responsesReply = () => json({ detail: "Unauthorized" }, 401);
    refreshReply = () => json({ error: "invalid_grant" }, 400);
    requests = [];
    expect(await failure(service.run(ask()))).toEqual(coded("auth_invalid"));
    expect(own(service.state())?.status).toBe("expired");
    expect(await failure(service.run(ask()))).toEqual(coded("auth_invalid"));
    expect(requests.some((sent) => tokenOf(sent)?.includes("sk-proj"))).toBe(false);
  });
});

describe("a ChatGPT sign-in's tokens", () => {
  test("requests at once share one refresh, and its new tokens are kept", async () => {
    const { service, connection, model } = await signedIn();
    clock = NOW + HOUR - 60_000;
    requests = [];
    const { promise, resolve } = Promise.withResolvers<void>();
    const reply = refreshReply;
    refreshReply = async () => {
      await promise;
      return reply();
    };
    const runs = ["a", "b", "c"].map((requestId) => service.run(ask({ requestId, model })));
    await Bun.sleep(5);
    resolve();
    await Promise.all(runs);
    const [refresh, ...others] = sentTo("/oauth/token");
    expect(others).toEqual([]);
    expect(form(refresh?.init ?? {})).toEqual({
      grant_type: "refresh_token",
      client_id: CLIENT,
      refresh_token: "refresh-1",
      resource: "https://api.openai.com/v1",
    });
    expect(sentTo("/v1/responses").map(tokenOf)).toEqual(Array(3).fill("Bearer access-2"));
    expect(secretOf(connection.id)).toMatchObject({
      accessToken: "access-2",
      refreshToken: "refresh-2",
      expiresAt: clock + HOUR,
      scopes: FULL_SCOPE.split(" "),
    });
  });

  test("a refused token is replaced once, then the sign-in has expired", async () => {
    const { service, model } = await signedIn();
    let refusals = 1;
    responsesReply = () => (refusals-- > 0 ? json({}, 401) : answered("Hi"));
    expect((await service.run(ask({ model }))).text).toBe("Hi");
    expect(sentTo("/v1/responses").map(tokenOf)).toEqual(["Bearer access-1", "Bearer access-2"]);
    refusals = 9;
    requests = [];
    expect(await failure(service.run(ask({ model })))).toEqual(coded("auth_invalid"));
    expect(sentTo("/v1/responses")).toHaveLength(2);
    expect(service.state().connections[0]?.status).toBe("expired");
  });

  test("too many token requests isn't a used-up plan", async () => {
    const { service, connection, model } = await signedIn();
    responsesReply = () => json({}, 401);
    refreshReply = () => json({}, 429);
    expect(await failure(service.run(ask({ model })))).toEqual(coded("rate_limited"));
    expect(service.state().connections[0]?.status).toBe("ready");
    expect(secretOf(connection.id)?.refreshToken).toBe("refresh-1");
  });

  test("an expired one is named as the problem, past a connection this build hides", async () => {
    const { service, connection, model } = await signedIn();
    const store = createAiStore(join(dir, "ai-state.json"));
    store.update({
      connections: [
        ...store.get().connections,
        {
          id: "claude-1",
          provider: "claude_agent",
          authKind: "claude_agent",
          label: "Claude Code",
          status: "ready",
          modelCount: 0,
          createdAt: NOW,
        },
      ],
    });
    // The one that can be seen is the only one, so its lost list is fetched again.
    store.update({ cache: { ...store.get().cache, models: {} } });
    requests = [];
    const seeing = makeService();
    expect(await failure(seeing.run(ask()))).toEqual(coded("model_not_found"));
    await Bun.sleep(5);
    expect(sentTo("/v1/models")).toHaveLength(1);
    expect((await seeing.run(ask())).model).toEqual(model);

    clock = NOW + 24 * HOUR;
    refreshReply = () => json({ error: "invalid_grant" }, 400);
    await failure(seeing.run(ask({ model })));
    requests = [];
    let changes = 0;
    const later = makeService({ onChange: () => changes++ });
    expect(later.state().connections).toMatchObject([{ id: connection.id, status: "expired" }]);
    expect(await failure(later.run(ask()))).toMatchObject({
      code: "auth_invalid",
      connectionId: connection.id,
    });
    const onClaude = { connectionId: "claude-1", modelId: "opus" };
    expect(await failure(later.run(ask({ model: onClaude })))).toEqual(coded("disabled"));
    await Bun.sleep(5);
    // Neither is worth a refresh.
    expect([requests, changes]).toEqual([[], 0]);
    service.dispose();
  });

  test("an ended sign-in drops its tokens but remembers whose it was", async () => {
    const { service, connection, model } = await signedIn();
    clock = NOW + 2 * HOUR;
    refreshReply = () => json({ error: "refresh_token_reused" }, 400);
    expect(await failure(service.run(ask({ model })))).toEqual(coded("auth_invalid"));
    expect(service.state().connections[0]?.status).toBe("expired");
    const left = secretOf(connection.id);
    expect(left).toMatchObject({ clientId: CLIENT, subject: "user-1" });
    expect(left?.accessToken ?? left?.refreshToken).toBeUndefined();

    expect(await signIn(service, connection.id)).toMatchObject({
      id: connection.id,
      status: "ready",
    });
    expect((await service.run(ask({ model }))).text).toBe("Hi");
  });

  test("being offline doesn't end a sign-in", async () => {
    const { service, connection, model } = await signedIn();
    clock = NOW + 2 * HOUR;
    for (const reply of [
      () => Promise.reject(new Error("Offline")),
      () => json({ error: "server_error" }, 503),
    ]) {
      refreshReply = reply;
      expect(await failure(service.run(ask({ model })))).toEqual(coded("network"));
      expect(service.state().connections[0]?.status).toBe("ready");
      expect(secretOf(connection.id)?.refreshToken).toBe("refresh-1");
    }
  });

  test("a refresh that ends after disconnecting brings nothing back", async () => {
    const { service, connection, model } = await signedIn();
    clock = NOW + 2 * HOUR;
    const { promise, resolve } = Promise.withResolvers<Response>();
    refreshReply = () => promise;
    const run = failure(service.run(ask({ model })));
    await Bun.sleep(5);
    await service.disconnect(connection.id);
    resolve(json({ access_token: "access-9", refresh_token: "refresh-9", expires_in: 3600 }));
    expect(await run).toEqual(coded("cancelled"));
    await Bun.sleep(5);
    expect(secretOf(connection.id)).toBeUndefined();
    expect(service.state().connections).toEqual([]);
  });
});

describe("a sign-in OpenAI has ended", () => {
  // A vault that stops taking writes once `full` is set.
  async function withFailingVault() {
    let full = false;
    const real = createVault(join(dir, "ai-vault.json"), crypto);
    const vault = {
      ...real,
      set: (id: string, secret: string) => {
        if (full) throw new AiError("vault_unavailable");
        real.set(id, secret);
      },
    };
    const service = makeService({ vault });
    const { id } = await signIn(service);
    service.setEnabled(true);
    // Due for a refresh, and good for four more minutes.
    clock = NOW + HOUR - 4 * 60_000;
    requests = [];
    return {
      service,
      id,
      model: { connectionId: id, modelId: MODEL },
      fill: () => {
        full = true;
      },
    };
  }

  test.each([
    [
      "the plan's scope is withdrawn",
      () => json({ access_token: "access-9", refresh_token: "refresh-9", scope: "openid" }),
    ],
    ["the grant is invalid", () => json({ error: "invalid_grant" }, 400)],
    ["the client is unauthorized", () => json({ error: "unauthorized_client" }, 401)],
  ])(
    "never uses the old token when %s, though the vault can't be written",
    async (_when, reply) => {
      const { service, id, model, fill } = await withFailingVault();
      refreshReply = reply;
      fill();
      expect(await failure(service.run(ask({ model })))).toEqual(coded("auth_invalid"));
      expect(service.state().connections[0]?.status).toBe("expired");
      // The vault still has the token, unexpired. It stays unused, here and after a restart.
      expect(secretOf(id)?.accessToken).toBe("access-1");
      await service.refreshModels(id, { force: true });
      await makeService().refreshModels(id, { force: true });
      expect(sentTo("/v1/responses")).toEqual([]);
      expect(sentTo("/v1/models")).toEqual([]);

      // Signing in again brings tokens of its own.
      await signIn(makeService(), id);
      expect(sentTo("/v1/models").map(tokenOf)).toEqual(["Bearer access-2"]);
    },
  );

  test("the token is dead in memory before the vault hears of it", async () => {
    const secret = {
      provider: "chatgpt",
      authKind: "chatgpt_plan",
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: NOW + HOUR,
      clientId: CLIENT,
      scopes: FULL_SCOPE.split(" "),
      subject: "user-1",
    } as const;
    const tokens = createChatGptTokens({
      read: () => secret,
      save: () => {
        throw new AiError("vault_unavailable");
      },
      fetch: openAi,
      now: () => clock,
    });
    refreshReply = () => json({ error: "invalid_grant" }, 400);
    expect(await tokens.get("c")).toBe("access-1");
    // Refused by the API, then by the refresh.
    expect(await failure(tokens.get("c", "access-1"))).toEqual(coded("auth_invalid"));
    // Nothing else says it ended, and by its expiry it is good for an hour.
    expect(await failure(tokens.get("c"))).toEqual(coded("auth_invalid"));
    expect(sentTo("/oauth/token")).toHaveLength(1);
  });

  test("an ended sign-in stays ended after a restart, though its token looks good", async () => {
    const { service, id, model, fill } = await withFailingVault();
    clock = NOW;
    responsesReply = () => json({}, 401);
    refreshReply = () => json({ error: "invalid_grant" }, 400);
    fill();
    expect(await failure(service.run(ask({ model })))).toEqual(coded("auth_invalid"));
    expect(secretOf(id)?.accessToken).toBe("access-1");
    requests = [];
    const later = makeService();
    await later.refreshModels(id, { force: true });
    expect(later.state().connections[0]?.status).toBe("expired");
    expect(requests).toEqual([]);
  });

  test("a token that couldn't be saved doesn't bring the old one back", async () => {
    const { service, model, fill } = await withFailingVault();
    fill();
    expect(await failure(service.run(ask({ model })))).toEqual(coded("vault_unavailable"));
    expect(sentTo("/v1/responses")).toEqual([]);
  });

  test("the old token carries on only through failures that pass", async () => {
    const { service, model } = await withFailingVault();
    for (const reply of [
      () => Promise.reject(new Error("Offline")),
      () => json({ error: "temporarily_unavailable" }, 400),
      () => json({}, 429),
      () => json({ error: "invalid_grant" }, 503),
    ]) {
      refreshReply = reply;
      expect((await service.run(ask({ model }))).text).toBe("Hi");
    }
    expect(new Set(sentTo("/v1/responses").map(tokenOf))).toEqual(new Set(["Bearer access-1"]));
    // Cal's own mistake: the sign-in stays, but the token isn't vouched for.
    for (const reply of [() => json({ error: "invalid_request" }, 400), () => json({}, 401)]) {
      refreshReply = reply;
      expect(await failure(service.run(ask({ model })))).toEqual(coded("provider_error"));
      expect(service.state().connections[0]?.status).toBe("ready");
    }
  });
});

describe("which ChatGPT connection a sign-in is for", () => {
  test("two workspaces of one person are two connections", async () => {
    const { service, connection } = await signedIn();
    callbackQuery = { client_id: "client_issued_2" };
    const other = await signIn(service);
    expect(other.id).not.toBe(connection.id);
    expect([connection.id, other.id].map((id) => secretOf(id))).toMatchObject([
      { clientId: CLIENT, subject: "user-1", accessToken: "access-1" },
      { clientId: "client_issued_2", subject: "user-1", accessToken: "access-2" },
    ]);
    // Each is found again by both.
    expect((await signIn(service)).id).toBe(other.id);
    callbackQuery = {};
    expect((await signIn(service)).id).toBe(connection.id);
  });

  test("one whose identity can't be read is never overwritten, same email or not", async () => {
    const { service, connection } = await signedIn();
    const vault = createVault(join(dir, "ai-vault.json"), crypto);
    vault.set(connection.id, "damaged");
    requests = [];
    authorizations = [];
    expect(await failure(service.connectChatGpt(connection.id))).toEqual(coded("auth_invalid"));
    expect(authorizations).toEqual([]);
    expect(vault.get(connection.id)).toBe("damaged");

    const added = await signIn(service);
    expect(added).toMatchObject({ accountLabel: "sam@example.com" });
    expect(added.id).not.toBe(connection.id);
    expect(vault.get(connection.id)).toBe("damaged");
  });
});

describe("an unfinished registration", () => {
  const registration = { clientId: CLIENT };
  // Answers the code exchange with `reply` once a client was issued.
  async function exchange(reply: Response) {
    const service = makeService({
      fetch: async (url, init) => (url.endsWith("/oauth/token") ? reply : openAi(url, init)),
    });
    return failure(service.connectChatGpt());
  }

  test("is dropped only when OpenAI doesn't know the client", async () => {
    for (const [body, status, code] of [
      [{ error: "invalid_request" }, 400, "provider_error"],
      [{ error: "server_error" }, 500, "network"],
      [{ error: "temporarily_unavailable" }, 400, "network"],
      [{}, 429, "rate_limited"],
      // The code was no good, which says nothing about the client.
      [{ error: "invalid_grant" }, 400, "auth_invalid"],
      [{ error: "access_denied" }, 400, "auth_invalid"],
    ] as const) {
      expect(await exchange(json(body, status))).toEqual(coded(code));
      expect(savedState().chatgpt.registration).toEqual(registration);
    }
    for (const error of ["invalid_client", "unauthorized_client"]) {
      expect(await exchange(json({ error }, 401))).toEqual(coded("auth_invalid"));
      expect(savedState().chatgpt.registration).toBeUndefined();
    }
  });
});

describe("removing a ChatGPT connection", () => {
  test("ends the sign-in at OpenAI too", async () => {
    const { service, connection } = await signedIn();
    const state = await service.disconnect(connection.id);
    const sent = sentTo("/oauth/revoke");
    expect(sent.map(({ init }) => [init.method, form(init)])).toEqual([
      ["POST", { token: "refresh-1", token_type_hint: "refresh_token", client_id: CLIENT }],
    ]);
    expect(state).not.toHaveProperty("notice");
    expect([state.connections, secretOf(connection.id)]).toEqual([[], undefined]);
  });

  test("removes it here at once, and says so when OpenAI can't be reached", async () => {
    for (const reply of [
      () => Promise.reject(new Error("Offline refresh-1")),
      () => json({ error: "server_error" }, 503),
    ]) {
      const { service, connection } = await signedIn();
      revokeReply = reply;
      const { notice, connections } = await service.disconnect(connection.id);
      expect(notice).toContain("couldn't confirm");
      expect(notice).not.toContain("refresh-1");
      expect([connections, secretOf(connection.id)]).toEqual([[], undefined]);
      // Said once, to whoever removed it.
      expect(service.state()).not.toHaveProperty("notice");
      service.dispose();
    }

    const { service, connection } = await signedIn();
    const { promise, resolve } = Promise.withResolvers<Response>();
    revokeReply = () => promise;
    const removing = service.disconnect(connection.id);
    // Not waiting for the answer.
    expect([service.state().connections, secretOf(connection.id)]).toEqual([[], undefined]);
    resolve(new Response(null));
    expect(await removing).not.toHaveProperty("notice");
  });

  test("removing every connection ends each sign-in", async () => {
    const { service } = await signedIn();
    claims = { sub: "user-2" };
    await signIn(service);
    const state = await service.clearAllConnections();
    expect(sentTo("/oauth/revoke").map(({ init }) => form(init).token)).toEqual([
      "refresh-1",
      "refresh-2",
    ]);
    expect(state).not.toHaveProperty("notice");
    expect(state.connections).toEqual([]);
    expect(readdirSync(dir)).not.toContain("ai-vault.json");

    await signIn(service);
    revokeReply = () => Promise.reject(new Error("Offline"));
    expect((await service.clearAllConnections()).notice).toContain("couldn't confirm");
    expect(readdirSync(dir)).not.toContain("ai-vault.json");
  });

  test("a sign-in that has ended has nothing left to revoke", async () => {
    const { service, connection, model } = await signedIn();
    clock = NOW + 2 * HOUR;
    refreshReply = () => json({ error: "invalid_grant" }, 400);
    await failure(service.run(ask({ model })));
    expect(await service.disconnect(connection.id)).not.toHaveProperty("notice");
    expect(sentTo("/oauth/revoke")).toEqual([]);
  });
});

describe("turning AI on", () => {
  test("the first sign-in does; signing in again doesn't", async () => {
    const service = makeService();
    const { id } = await signIn(service);
    expect(service.state().enabled).toBe(true);
    expect(savedState().preferences.enabled).toBe(true);
    service.setEnabled(false);
    await signIn(service, id);
    await signIn(service);
    expect(service.state()).toMatchObject({ enabled: false, connections: [{ id }] });
  });

  test("not when AI was turned off while signing in", async () => {
    const service = makeService();
    onExchange = () => service.setEnabled(false);
    await signIn(service);
    expect(service.state()).toMatchObject({ enabled: false, connections: [{ status: "ready" }] });
    expect(savedState().preferences.enabled).toBe(false);
  });

  test("nor for a second account, though the first is gone by the time it connects", async () => {
    const { service, connection } = await signedIn();
    service.setEnabled(false);
    claims = { sub: "user-2" };
    let removing: Promise<unknown> | undefined;
    onExchange = () => {
      removing = service.disconnect(connection.id);
    };
    const added = await signIn(service);
    await removing;
    expect(service.state()).toMatchObject({ enabled: false, connections: [{ id: added.id }] });
  });

  test("so does the first account this build can show", async () => {
    const { service } = await signedIn();
    service.setEnabled(false);
    const other = makeService({ chatGptOAuth: false });
    modelsReply = () => json({ data: [{ id: MODEL }] });
    await other.connectApiKey({ provider: "openai", apiKey: "sk-proj-abcdefghijklmnop72F9" });
    expect(other.state().connections).toHaveLength(1);
    expect(other.state().enabled).toBe(true);
  });
});

describe("the switch for Sign in with ChatGPT", () => {
  test("a packaged app has to be built with it", () => {
    const name = "MAIN_VITE_ENABLE_CHATGPT_OAUTH";
    const before = process.env[name];
    try {
      delete process.env[name];
      expect([chatGptOAuthAllowed(false), chatGptOAuthAllowed(true)]).toEqual([true, false]);
      process.env[name] = "1";
      expect(chatGptOAuthAllowed(true)).toBe(true);
    } finally {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    }
  });

  test("off, nobody signs in and an earlier connection isn't used", async () => {
    const { model } = await signedIn();
    requests = [];
    authorizations = [];
    const service = makeService({ chatGptOAuth: false });
    expect(service.state()).toMatchObject({
      chatGptOAuthEnabled: false,
      connections: [],
      models: [],
    });
    expect(await failure(service.connectChatGpt())).toEqual(coded("disabled"));
    expect(await failure(service.run(ask({ model })))).toEqual(coded("disabled"));
    await service.refreshModels(undefined, { force: true });
    expect([requests, authorizations]).toEqual([[], []]);
    expect(makeService().state()).toMatchObject({ chatGptOAuthEnabled: true });
  });
});
