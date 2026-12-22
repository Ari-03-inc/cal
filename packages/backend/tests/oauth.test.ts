import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { api, internal } from "../convex/_generated/api";
import { matchesRedirectUri } from "../convex/oauth/authorize";
import { ClientError, clientHost, fetchClient } from "../convex/oauth/cimd";
import { oauthConfig, REMOTE_SCOPES } from "../convex/oauth/config";
import { fromBase64Url, loadKeys, sha256, signJwt, timingSafeEqual } from "../convex/oauth/crypto";
import { mintAccessToken, verifyBearer } from "../convex/oauth/verify";
import {
  authorizeParams,
  CLAUDE,
  claudeDocument,
  type Deployment,
  deployment,
  form,
  PKCS8,
  PRIVATE_KEY,
  REDIRECT,
  RESOURCE,
  SITE,
  type User,
  VERIFIER,
} from "./remote";

const realFetch = globalThis.fetch;
let fetched: { url: string; init?: RequestInit }[];
// What the web answers. By default, Claude's document.
let web: (url: string) => Response | Promise<Response>;
beforeEach(() => {
  fetched = [];
  web = () => Response.json(claudeDocument);
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      fetched.push({ url, init });
      return web(url);
    },
    { preconnect: realFetch.preconnect },
  );
});
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.MCP_ALLOWED_CIMD_HOSTS;
  process.env.MCP_JWT_PRIVATE_KEY = PRIVATE_KEY;
});

const config = async () => {
  const found = await oauthConfig();
  if (!found) throw new Error("Not configured");
  return found;
};

describe("discovery", () => {
  const read = async (path: string) => {
    const response = await deployment().t.fetch(path);
    expect(response.status).toBe(200);
    return response.json();
  };

  test("protected resource metadata (RFC 9728)", async () => {
    expect(await read("/.well-known/oauth-protected-resource/mcp")).toMatchObject({
      resource: RESOURCE,
      authorization_servers: [SITE],
      scopes_supported: REMOTE_SCOPES,
      bearer_methods_supported: ["header"],
    });
    expect(REMOTE_SCOPES).toHaveLength(8);
    expect(REMOTE_SCOPES as string[]).not.toContain("meetings:transcripts:read");
  });

  test("authorization server metadata (RFC 8414), beside Better Auth's own", async () => {
    expect(await read("/.well-known/oauth-authorization-server")).toMatchObject({
      issuer: SITE,
      authorization_endpoint: `${SITE}/oauth/authorize`,
      token_endpoint: `${SITE}/oauth/token`,
      revocation_endpoint: `${SITE}/oauth/revoke`,
      jwks_uri: `${SITE}/.well-known/mcp-jwks.json`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
      scopes_supported: REMOTE_SCOPES,
    });
    const { status, headers } = await deployment().t.fetch("/.well-known/openid-configuration");
    expect(status).toBe(302);
    expect(headers.get("Location")).toContain("/api/auth/convex/");
  });

  test("the key set has the public key alone, and it checks our tokens", async () => {
    const { keys } = await read("/.well-known/mcp-jwks.json");
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ kty: "EC", crv: "P-256", alg: "ES256", use: "sig" });
    expect(keys[0]).not.toHaveProperty("d");
    const token = await mintAccessToken(await config(), {
      ownerId: "u",
      clientId: CLAUDE,
      scopes: [],
    });
    const [head = "", body = "", signature = ""] = token.split(".");
    const key = await crypto.subtle.importKey(
      "jwk",
      keys[0],
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const signed = new TextEncoder().encode(`${head}.${body}`);
    const algorithm = { name: "ECDSA", hash: "SHA-256" };
    expect(await crypto.subtle.verify(algorithm, key, fromBase64Url(signature), signed)).toBe(true);
  });

  test("without a key everything is off", async () => {
    delete process.env.MCP_JWT_PRIVATE_KEY;
    const { t } = deployment();
    expect((await t.fetch("/.well-known/oauth-authorization-server")).status).toBe(503);
    expect((await t.fetch("/mcp", { method: "POST" })).status).toBe(503);
  });
});

describe("keys and tokens", () => {
  test("a PKCS #8 key is the same key as its JWK", async () => {
    const [jwk, pem, oneLine] = await Promise.all([
      loadKeys(PRIVATE_KEY),
      loadKeys(PKCS8),
      loadKeys(PKCS8.replaceAll("\n", "\\n")),
    ]);
    expect(pem.kid).toBe(jwk.kid);
    expect(oneLine.kid).toBe(jwk.kid);
  });

  test("timingSafeEqual", () => {
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("abc", "abd")).toBe(false);
    expect(timingSafeEqual("abc", "abcd")).toBe(false);
    expect(timingSafeEqual("abcd", "abc")).toBe(false);
  });

  const now = Math.floor(Date.now() / 1000);
  const good = {
    iss: SITE,
    aud: RESOURCE,
    sub: "user",
    client_id: CLAUDE,
    scope: "tasks:read habits:read",
    exp: now + 60,
  };
  const check = async (claims: object) => {
    const settings = await config();
    return verifyBearer(settings, `Bearer ${await signJwt(settings.keys, claims)}`);
  };

  test("a good token gives its user and scopes", async () => {
    expect(await check(good)).toEqual({
      ownerId: "user" as never,
      clientId: CLAUDE,
      scopes: ["tasks:read", "habits:read"],
    });
  });

  test("one scope that isn't offered makes the whole token no good", async () => {
    const settings = await config();
    const { t } = deployment();
    for (const other of ["meetings:transcripts:read", "admin", "Tasks:read", "constructor"]) {
      const claims = { ...good, scope: `tasks:read ${other}` };
      expect(await check(claims)).toBeUndefined();
      const token = await signJwt(settings.keys, claims);
      const headers = { Authorization: `Bearer ${token}` };
      expect((await t.fetch("/mcp", { method: "POST", headers })).status).toBe(401);
    }
  });

  test.each([
    ["audience", { aud: SITE }],
    ["audience list", { aud: [RESOURCE] }],
    ["issuer", { iss: "https://other.convex.site" }],
    ["expiry", { exp: now - 1 }],
    ["missing expiry", { exp: undefined }],
    ["not-before", { nbf: now + 60 }],
    ["subject", { sub: undefined }],
  ])("refuses a wrong %s", async (_what, over) => {
    expect(await check({ ...good, ...over })).toBeUndefined();
  });

  test("refuses another key, a changed body, and alg none", async () => {
    const settings = await config();
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);
    const other = await loadKeys(
      JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey)),
    );
    const forged = await signJwt({ ...other, kid: settings.keys.kid }, good);
    const token = await signJwt(settings.keys, good);
    const [head, , signature] = token.split(".");
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    for (const bad of [
      forged,
      `${head}.${part({ ...good, sub: "victim" })}.${signature}`,
      `${part({ alg: "none", typ: "at+jwt", kid: settings.keys.kid })}.${part(good)}.`,
      "",
    ])
      expect(await verifyBearer(settings, `Bearer ${bad}`)).toBeUndefined();
    expect(await verifyBearer(settings, token)).toBeUndefined();
    expect(await verifyBearer(settings, null)).toBeUndefined();
  });
});

describe("client metadata documents", () => {
  test.each([
    "http://claude.ai/client",
    "https://claude.ai:8443/client",
    "https://claude.ai:443/client",
    "https://user:pw@claude.ai/client",
    "https://claude.ai@evil.com/client",
    "https://claude.ai/client#x",
    "https://claude.ai",
    "https://claude.ai/",
    "https://claude.ai/a/../client",
    "https://claude.ai/./client",
    "https://claude.ai/%2e%2e/client",
    "https://CLAUDE.ai/client",
    "https://claude.ai./client",
    "https://claude.ai\\@evil.com/client",
    "https://127.0.0.1/client",
    "https://169.254.169.254/latest",
    "https://2130706433/client",
    "https://[::1]/client",
    "https://localhost/client",
    "https://app.localhost/client",
    "https://intranet/client",
    "https://evil.com/client",
    "https://sub.claude.ai/client",
    "https://claude.ai.evil.com/client",
    "not a url",
    "",
  ])("never fetches %p", async (clientId) => {
    // Allowed by name, those that aren't host names are refused all the same.
    process.env.MCP_ALLOWED_CIMD_HOSTS =
      "claude.ai,127.0.0.1,169.254.169.254,2130706433,localhost,app.localhost,intranet";
    await expect(fetchClient(clientId)).rejects.toThrow(ClientError);
    expect(fetched).toEqual([]);
  });

  test("the hosts are Claude's and ChatGPT's unless others are set", () => {
    expect(clientHost(CLAUDE)).toBe("claude.ai");
    expect(clientHost("https://chatgpt.com/oauth/client.json")).toBe("chatgpt.com");
    process.env.MCP_ALLOWED_CIMD_HOSTS = "example.com, Other.dev";
    expect(clientHost("https://other.dev/client")).toBe("other.dev");
    expect(() => clientHost(CLAUDE)).toThrow(ClientError);
  });

  test("asks without credentials and without following redirects", async () => {
    expect(await fetchClient(CLAUDE)).toEqual({
      clientId: CLAUDE,
      host: "claude.ai",
      name: "Claude",
      redirectUris: [REDIRECT],
    });
    expect(fetched[0]?.init).toMatchObject({ redirect: "manual", credentials: "omit" });
  });

  const oversized = () => {
    const bytes = new TextEncoder().encode(
      JSON.stringify({ ...claudeDocument, padding: "x".repeat(6_000) }),
    );
    let sent = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(bytes.slice(sent, sent + 1_000));
        sent += 1_000;
        if (sent >= bytes.length) controller.close();
      },
    });
  };
  const json = { "Content-Type": "application/json" };
  test.each<[string, () => Response]>([
    ["a redirect", () => new Response(null, { status: 302, headers: { Location: CLAUDE } })],
    ["a missing page", () => Response.json(claudeDocument, { status: 404 })],
    ["another success status", () => Response.json(claudeDocument, { status: 201 })],
    ["HTML", () => new Response("{}", { headers: { "Content-Type": "text/html" } })],
    ["broken JSON", () => new Response("{", { headers: json })],
    [
      "over 5 KiB, whatever Content-Length says",
      () => new Response(oversized(), { headers: { ...json, "Content-Length": "100" } }),
    ],
    ["another client", () => Response.json({ ...claudeDocument, client_id: `${CLAUDE}/` })],
    ["no redirect addresses", () => Response.json({ client_id: CLAUDE })],
    ["a list", () => Response.json([claudeDocument])],
  ])("refuses %s", async (_what, answer) => {
    web = answer;
    await expect(fetchClient(CLAUDE)).rejects.toThrow(ClientError);
  });

  test("gives up on a slow answer, and on a slow body", async () => {
    web = () => new Promise(() => undefined);
    await expect(fetchClient(CLAUDE, { timeoutMs: 10 })).rejects.toThrow("took too long");
    web = () => new Response(new ReadableStream({ start: () => undefined }), { headers: json });
    await expect(fetchClient(CLAUDE, { timeoutMs: 10 })).rejects.toThrow("took too long");
  });
});

// The hidden fields of a consent page, as the browser would send them.
const fieldsOf = (html: string) =>
  Object.fromEntries(
    [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map(
      ([, name = "", value = ""]) => [name, value.replaceAll("&amp;", "&")],
    ),
  );

async function openConsent({ t }: Deployment, user: User, over: Record<string, string> = {}) {
  const query = new URLSearchParams(await authorizeParams(over));
  const response = await t.fetch(`/oauth/authorize?${query}`, { headers: { Cookie: user.cookie } });
  const html = await response.text();
  const [nonce = ""] = (response.headers.get("Set-Cookie") ?? "").split(";");
  return { response, html, fields: fieldsOf(html), nonce };
}

const decide = ({ t }: Deployment, fields: Record<string, string>, cookie: string) =>
  t.fetch("/oauth/authorize", form(fields, { Cookie: cookie }));

async function getCode(d: Deployment, user: User, over: Record<string, string> = {}) {
  const { fields, nonce } = await openConsent(d, user, over);
  const answer = await decide(d, { ...fields, decision: "approve" }, `${user.cookie}; ${nonce}`);
  const url = new URL(answer.headers.get("Location") ?? "about:blank");
  return { answer, url, code: url.searchParams.get("code") ?? "" };
}

const tokenRequest = async ({ t }: Deployment, fields: Record<string, string>) => {
  const response = await t.fetch(
    "/oauth/token",
    form({ client_id: CLAUDE, resource: RESOURCE, ...fields }),
  );
  const body: Record<string, string> = await response.json();
  return { status: response.status, headers: response.headers, body };
};
const trade = (d: Deployment, code: string, over: Record<string, string> = {}) =>
  tokenRequest(d, {
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT,
    code_verifier: VERIFIER,
    ...over,
  });
const refresh = (d: Deployment, token: string | undefined, over: Record<string, string> = {}) =>
  tokenRequest(d, { grant_type: "refresh_token", refresh_token: token ?? "", ...over });

describe("consent", () => {
  test("someone signed out goes to Google first, and back to the same request", async () => {
    const { t } = deployment();
    const params = await authorizeParams();
    const response = await t.fetch(`/oauth/authorize?${new URLSearchParams(params)}`);
    expect(response.status).toBe(302);
    const google = new URL(response.headers.get("Location") ?? "");
    expect(google.origin).toBe("https://accounts.google.com");
    expect(response.headers.getSetCookie().join()).toContain("state");
    expect(fetched).toEqual([]);

    // What Better Auth will come back to, as it stored it.
    const stored = await t.run(async (ctx) => {
      const { components } = await import("../convex/_generated/api");
      return ctx.runQuery(components.betterAuth.adapter.findMany, {
        model: "verification",
        paginationOpts: { cursor: null, numItems: 10 },
      });
    });
    const returnTo = JSON.parse(stored.page[0].value).callbackURL;
    expect(returnTo).toStartWith("/oauth/authorize?");
    expect(Object.fromEntries(new URL(returnTo, SITE).searchParams)).toEqual(params);
  });

  test("shows the verified host, escapes what the client says, and can't be framed", async () => {
    web = () =>
      Response.json({ ...claudeDocument, client_name: '<img src=x onerror="alert(1)">\u202e' });
    const d = deployment();
    const user = await d.signUp("ana");
    const { response, html } = await openConsent(d, user);
    expect(response.status).toBe(200);
    expect(html).toContain("<strong>claude.ai</strong> wants to use your Cal account");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("\u202e");
    expect(html).toContain(user.email);
    expect(html).toContain("See your to-dos");
    expect(html).not.toContain("Log and pause your habits");
    expect(response.headers.get("Content-Security-Policy")).toStartWith(
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    );
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const cookie = response.headers.get("Set-Cookie") ?? "";
    for (const part of ["HttpOnly", "Secure", "SameSite=Lax"]) expect(cookie).toContain(part);
  });

  test("approving gives a code and the state; denying gives neither access nor a code", async () => {
    const d = deployment();
    const user = await d.signUp("ana");
    const { url, answer } = await getCode(d, user);
    expect(answer.status).toBe(302);
    expect(`${url.origin}${url.pathname}`).toBe(REDIRECT);
    expect(url.searchParams.get("state")).toBe("st&te");
    expect(url.searchParams.get("iss")).toBe(SITE);

    const { fields, nonce } = await openConsent(d, user);
    const denied = await decide(d, { ...fields, decision: "deny" }, `${user.cookie}; ${nonce}`);
    const back = new URL(denied.headers.get("Location") ?? "").searchParams;
    expect(back.get("error")).toBe("access_denied");
    expect(back.get("state")).toBe("st&te");
    expect(back.has("code")).toBe(false);

    // Kept as a hash alone.
    const codes = await d.t.run((ctx) => ctx.db.query("oauth_codes").collect());
    expect(codes.map((row) => row.code_hash)).toEqual([
      await sha256(url.searchParams.get("code") ?? ""),
    ]);
  });

  test("a form without its cookie, for another user or with other terms is refused", async () => {
    const d = deployment();
    const [user, other] = [await d.signUp("ana"), await d.signUp("ben")];
    const { fields, nonce } = await openConsent(d, user);
    const approve = { ...fields, decision: "approve" };
    const all = `${user.cookie}; ${nonce}`;
    for (const [sent, cookie] of [
      [approve, user.cookie],
      [approve, `${user.cookie}; __Host-cal-consent=other`],
      [approve, `${other.cookie}; ${nonce}`],
      [{ ...approve, scope: "tasks:read tasks:write schedule:write" }, all],
      [{ ...approve, code_challenge: await sha256("mine") }, all],
      [{ ...approve, consent_token: "" }, all],
      [{ ...approve, consent_expires: "99999999999999" }, all],
    ] as const) {
      const answer = await decide(d, sent, cookie);
      expect(answer.status).toBe(403);
      expect(answer.headers.has("Location")).toBe(false);
    }
    expect((await decide(d, approve, nonce)).status).toBe(401);
    expect(await d.t.run((ctx) => ctx.db.query("oauth_codes").collect())).toEqual([]);
  });

  test("never sends anyone to an address the client doesn't list", async () => {
    const d = deployment();
    const user = await d.signUp("ana");
    for (const redirect_uri of [
      "https://evil.com/callback",
      `${REDIRECT}/`,
      `${REDIRECT}?x=1`,
      "http://claude.ai/api/mcp/auth_callback",
      "javascript:alert(1)",
      "",
    ]) {
      const { response } = await openConsent(d, user, { redirect_uri });
      expect(response.status).toBe(400);
      expect(response.headers.has("Location")).toBe(false);
    }
    const { response } = await openConsent(d, user, { client_id: "https://evil.com/client" });
    expect(response.status).toBe(400);
    expect(fetched.map(({ url }) => url)).not.toContain("https://evil.com/client");
  });

  test("a form that isn't ours is refused before anything is fetched or counted", async () => {
    const d = deployment();
    const user = await d.signUp("ana");
    const { fields, nonce } = await openConsent(d, user);
    // As if the client had never been fetched.
    await d.t.run(async (ctx) => {
      for (const table of ["oauth_clients", "oauth_fetch_limits"] as const)
        for (const row of await ctx.db.query(table).collect()) await ctx.db.delete(row._id);
    });
    fetched = [];
    const all = `${user.cookie}; ${nonce}`;
    const approve = { ...fields, decision: "approve" };
    const realNow = Date.now;
    const refused = async (sent: Record<string, string>, cookie: string) => {
      expect((await decide(d, sent, cookie)).status).toBe(403);
      expect(fetched).toEqual([]);
      expect(await d.t.run((ctx) => ctx.db.query("oauth_fetch_limits").collect())).toEqual([]);
    };
    await refused(approve, user.cookie);
    await refused({ ...approve, consent_token: "" }, all);
    await refused({ ...approve, client_id: `${CLAUDE}-other` }, all);
    try {
      Date.now = () => realNow() + 11 * 60_000;
      await refused(approve, all);
    } finally {
      Date.now = realNow;
    }
    // The real form still works, and is what fetches.
    expect((await decide(d, approve, all)).status).toBe(302);
    expect(fetched).toHaveLength(1);
  });

  test.each([
    ["no PKCE", { code_challenge: "" }, "invalid_request"],
    ["plain PKCE", { code_challenge_method: "plain" }, "invalid_request"],
    ["no PKCE method", { code_challenge_method: "" }, "invalid_request"],
    ["another resource", { resource: SITE }, "invalid_target"],
    ["no resource", { resource: "" }, "invalid_target"],
    ["the implicit flow", { response_type: "token" }, "unsupported_response_type"],
    ["transcripts", { scope: "tasks:read meetings:transcripts:read" }, "invalid_scope"],
    ["an unknown scope", { scope: "admin" }, "invalid_scope"],
  ])("refuses %s", async (_what, over, error) => {
    const d = deployment();
    const { response } = await openConsent(d, await d.signUp("ana"), over);
    const back = new URL(response.headers.get("Location") ?? "about:blank").searchParams;
    expect(back.get("error")).toBe(error);
    expect(back.get("state")).toBe("st&te");
    // Signed out, it doesn't get as far as signing in.
    const query = new URLSearchParams(await authorizeParams(over));
    expect((await d.t.fetch(`/oauth/authorize?${query}`)).status).toBe(400);
  });

  test("a client's document is cached, and each user can only have so many fetched", async () => {
    const d = deployment();
    const user = await d.signUp("ana");
    await openConsent(d, user);
    await openConsent(d, user);
    expect(fetched).toHaveLength(1);

    web = (url) => Response.json({ ...claudeDocument, client_id: `${url}-not` });
    for (let i = 0; i < 25; i++) await openConsent(d, user, { client_id: `${CLAUDE}-${i}` });
    expect(fetched).toHaveLength(20);
    const { html } = await openConsent(d, user, { client_id: `${CLAUDE}-x` });
    expect(html).toContain("Too many tries");
  });
});

describe("redirect addresses", () => {
  const HOSTS = ["127.0.0.1", "localhost", "[::1]"];

  test.each(HOSTS)("http://%s without a port is good for any port", (host) => {
    const listed = [REDIRECT, `http://${host}/callback`];
    for (const port of ["", ":1", ":3118", ":65535"])
      expect(matchesRedirectUri(listed, `http://${host}${port}/callback`)).toBe(true);
    for (const other of [
      ...HOSTS.filter((each) => each !== host).map((each) => `http://${each}:3118/callback`),
      `http://${host}:3118/`,
      `http://${host}:3118/callback/`,
      `http://${host}:3118/other`,
      `http://${host}:3118/callback?x=1`,
      `http://${host}:3118/callback#x`,
      `http://${host}:3118/callback#`,
      `http://user:pw@${host}:3118/callback`,
      `https://${host}:3118/callback`,
      `http://${host}.evil.com:3118/callback`,
      `http://${host}@evil.com:3118/callback`,
    ])
      expect(matchesRedirectUri(listed, other)).toBe(false);
  });

  test("only the port may differ, and only from one listed without any", () => {
    // ":80" is a port like any other, though a parsed address leaves it out.
    const explicit = ["http://127.0.0.1:80/cb"];
    expect(matchesRedirectUri(explicit, "http://127.0.0.1:80/cb")).toBe(true);
    for (const other of ["http://127.0.0.1:3118/cb", "http://127.0.0.1/cb"])
      expect(matchesRedirectUri(explicit, other)).toBe(false);

    const listed = ["http://127.0.0.1/cb"];
    for (const other of [
      "http://127.0.0.1:3118/a/../cb",
      "http://127.0.0.1:3118/./cb",
      "http://127.0.0.1:3118/a/%2e%2e/cb",
      "http://127.0.0.1/a/../cb",
      "http://127.0.0.1:3118\\cb",
      "http://127.0.0.1:3118/cb?",
      "http://127.0.0.1/cb?",
      "http://127.1:3118/cb",
      "HTTP://127.0.0.1:3118/cb",
      "http://127.0.0.1:/cb",
      "http://127.0.0.1:03118/cb",
      "http://127.0.0.1:65536/cb",
      " http://127.0.0.1:3118/cb",
    ])
      expect(matchesRedirectUri(listed, other)).toBe(false);
    // Nor the other way round.
    for (const uri of ["http://127.0.0.1/a/../cb", "http://127.0.0.1/cb?"])
      expect(matchesRedirectUri([uri], "http://127.0.0.1:3118/cb")).toBe(false);
    expect(matchesRedirectUri(["http://127.0.0.1"], "http://127.0.0.1:3118/")).toBe(false);
  });

  test("a listed port or query has to be the same", () => {
    const listed = ["http://127.0.0.1:3118/callback?app=1"];
    expect(matchesRedirectUri(listed, "http://127.0.0.1:3118/callback?app=1")).toBe(true);
    for (const other of [
      "http://127.0.0.1:3119/callback?app=1",
      "http://127.0.0.1/callback?app=1",
      "http://127.0.0.1:3118/callback",
      "http://127.0.0.1:3118/callback?app=2",
      "http://localhost:3118/callback?app=1",
    ])
      expect(matchesRedirectUri(listed, other)).toBe(false);
  });

  test("on the web, only the very text that is listed will do", () => {
    expect(matchesRedirectUri([REDIRECT], REDIRECT)).toBe(true);
    for (const other of [
      REDIRECT.replace("claude.ai", "claude.ai:8443"),
      REDIRECT.replace("claude.ai", "claude.ai:443"),
      REDIRECT.replace("claude.ai", "CLAUDE.ai"),
      REDIRECT.replace("https:", "http:"),
      `${REDIRECT}?`,
    ])
      expect(matchesRedirectUri([REDIRECT], other)).toBe(false);
    // Listing plain HTTP elsewhere doesn't allow it.
    expect(matchesRedirectUri(["http://evil.com/x"], "http://evil.com/x")).toBe(false);
  });

  test("the code goes to the port asked for, and is traded for that one alone", async () => {
    web = () => Response.json({ ...claudeDocument, redirect_uris: ["http://127.0.0.1/callback"] });
    const d = deployment();
    const user = await d.signUp("ana");
    const redirect_uri = "http://127.0.0.1:49152/callback";
    const { url, code } = await getCode(d, user, { redirect_uri });
    expect(`${url.origin}${url.pathname}`).toBe(redirect_uri);
    for (const other of ["http://127.0.0.1:49153/callback", "http://127.0.0.1/callback"])
      expect(await trade(d, code, { redirect_uri: other })).toMatchObject({
        status: 400,
        body: { error: "invalid_grant" },
      });
    expect((await trade(d, code, { redirect_uri })).status).toBe(200);

    const { response } = await openConsent(d, user, {
      redirect_uri: "http://127.0.0.1:49152/other",
    });
    expect(response.status).toBe(400);
    expect(response.headers.has("Location")).toBe(false);
  });
});

describe("tokens", () => {
  test("a code gives an access token for /mcp and a refresh token", async () => {
    const d = deployment();
    const user = await d.signUp("ana");
    const { code } = await getCode(d, user);
    const { status, headers, body } = await trade(d, code);
    expect(status).toBe(200);
    expect(headers.get("Cache-Control")).toBe("no-store");
    expect(body).toMatchObject({
      token_type: "Bearer",
      expires_in: 900,
      scope: "tasks:read tasks:write",
    });
    expect(await verifyBearer(await config(), `Bearer ${body.access_token}`)).toEqual({
      ownerId: user.userId,
      clientId: CLAUDE,
      scopes: ["tasks:read", "tasks:write"],
    });
    const claims = JSON.parse(
      new TextDecoder().decode(fromBase64Url(body.access_token?.split(".")[1] ?? "")),
    );
    expect(claims).toMatchObject({ iss: SITE, aud: RESOURCE, sub: user.userId, client_id: CLAUDE });
    expect(claims.exp - claims.iat).toBe(900);
    expect(claims.jti).toBeString();
    const [row] = await d.t.run((ctx) => ctx.db.query("oauth_refresh_tokens").collect());
    expect(row).toMatchObject({
      token_hash: await sha256(body.refresh_token ?? ""),
      client_name: "Claude",
      client_host: "claude.ai",
    });
  });

  test("a code used twice revokes everything it gave", async () => {
    const d = deployment();
    const { code } = await getCode(d, await d.signUp("ana"));
    const first = await trade(d, code);
    const next = await refresh(d, first.body.refresh_token);
    expect(next.status).toBe(200);
    expect(await trade(d, code)).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    expect((await refresh(d, next.body.refresh_token)).body.error).toBe("invalid_grant");
  });

  test.each<[string, Record<string, string>, string]>([
    ["verifier", { code_verifier: "w".repeat(64) }, "invalid_grant"],
    ["short verifier", { code_verifier: "v" }, "invalid_grant"],
    ["missing verifier", { code_verifier: "" }, "invalid_request"],
    ["redirect address", { redirect_uri: `${REDIRECT}/` }, "invalid_grant"],
    ["client", { client_id: "https://chatgpt.com/oauth/client.json" }, "invalid_grant"],
    ["resource", { resource: SITE }, "invalid_target"],
    ["grant type", { grant_type: "password" }, "unsupported_grant_type"],
  ])("a code with the wrong %s gives nothing, and is still good", async (_what, over, error) => {
    const d = deployment();
    const { code } = await getCode(d, await d.signUp("ana"));
    expect(await trade(d, code, over)).toMatchObject({ status: 400, body: { error } });
    expect((await trade(d, code)).status).toBe(200);
  });

  test("an old code gives nothing", async () => {
    const d = deployment();
    const { code } = await getCode(d, await d.signUp("ana"));
    await d.t.run(async (ctx) => {
      const row = await ctx.db.query("oauth_codes").first();
      if (row) await ctx.db.patch(row._id, { expires_at: Date.now() - 1 });
    });
    expect((await trade(d, code)).body.error).toBe("invalid_grant");
  });

  test("refresh tokens rotate, and one used again ends the whole family", async () => {
    const d = deployment();
    const user = await d.signUp("ana");
    const first = await trade(d, (await getCode(d, user)).code);
    const other = await trade(d, (await getCode(d, user)).code);
    const second = await refresh(d, first.body.refresh_token);
    expect(second.status).toBe(200);
    expect(second.body.refresh_token).not.toBe(first.body.refresh_token);
    expect((await refresh(d, first.body.refresh_token)).body.error).toBe("invalid_grant");
    expect((await refresh(d, second.body.refresh_token)).body.error).toBe("invalid_grant");
    // Another grant of the same user goes on.
    expect((await refresh(d, other.body.refresh_token)).status).toBe(200);
  });

  test("ending a family is one write, and no token of it works after", async () => {
    const d = deployment();
    const tokens = [(await trade(d, (await getCode(d, await d.signUp("ana"))).code)).body];
    for (let i = 0; i < 4; i++) {
      const { status, body } = await refresh(d, tokens.at(-1)?.refresh_token);
      expect(status).toBe(200);
      tokens.push(body);
    }
    const read = (table: "oauth_families" | "oauth_refresh_tokens") =>
      d.t.run((ctx) => ctx.db.query(table).collect());
    const before = await read("oauth_refresh_tokens");
    expect(before).toHaveLength(5);
    const [family, ...others] = await read("oauth_families");
    expect(others).toEqual([]);
    expect(family).toMatchObject({
      client_name: "Claude",
      client_host: "claude.ai",
      scopes: ["tasks:read", "tasks:write"],
      last_used_at: Math.max(...before.map(({ created_at }) => created_at)),
    });
    expect(family).not.toHaveProperty("revoked_at");

    await d.t.fetch("/oauth/revoke", form({ token: tokens[2]?.refresh_token ?? "" }));
    const [ended] = await read("oauth_families");
    expect(ended).toEqual({ ...family, revoked_at: expect.any(Number) } as never);
    // The tokens themselves weren't touched.
    expect(await read("oauth_refresh_tokens")).toEqual(before);
    for (const { refresh_token } of tokens)
      expect((await refresh(d, refresh_token)).body.error).toBe("invalid_grant");
    expect(await read("oauth_refresh_tokens")).toEqual(before);
  });

  test("a refresh can ask for less, never for more", async () => {
    const d = deployment();
    const { body } = await trade(d, (await getCode(d, await d.signUp("ana"))).code);
    const more = await refresh(d, body.refresh_token, { scope: "tasks:read habits:read" });
    expect(more.body.error).toBe("invalid_scope");
    const never = await refresh(d, body.refresh_token, { scope: "meetings:transcripts:read" });
    expect(never.body.error).toBe("invalid_scope");
    const less = await refresh(d, body.refresh_token, { scope: "tasks:read" });
    expect(less.body.scope).toBe("tasks:read");
    // The grant itself stays as it was.
    const full = await refresh(d, less.body.refresh_token);
    expect(full.body.scope).toBe("tasks:read tasks:write");
  });

  test("a refresh token is no good to another client, or for another resource", async () => {
    const d = deployment();
    const { body } = await trade(d, (await getCode(d, await d.signUp("ana"))).code);
    const chatgpt = { client_id: "https://chatgpt.com/oauth/client.json" };
    expect((await refresh(d, body.refresh_token, chatgpt)).body.error).toBe("invalid_grant");
    const elsewhere = await refresh(d, body.refresh_token, { resource: SITE });
    expect(elsewhere.body.error).toBe("invalid_target");
    expect((await refresh(d, body.refresh_token)).status).toBe(200);
  });

  test("a field sent twice, or a JSON body, is refused", async () => {
    const { t } = deployment();
    const twice = form({ grant_type: "refresh_token" });
    twice.body += "&grant_type=authorization_code";
    expect((await t.fetch("/oauth/token", twice)).status).toBe(400);
    const json = { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" };
    expect((await t.fetch("/oauth/token", json)).status).toBe(400);
  });

  test("/oauth/revoke ends the family, and says nothing of unknown tokens", async () => {
    const d = deployment();
    const revoke = (fields: Record<string, string>) => d.t.fetch("/oauth/revoke", form(fields));
    const { body } = await trade(d, (await getCode(d, await d.signUp("ana"))).code);
    const { refresh_token = "" } = body;
    expect((await revoke({ token: "unknown", client_id: CLAUDE })).status).toBe(200);
    // Another client's request changes nothing.
    await revoke({ token: refresh_token, client_id: "https://chatgpt.com/oauth/client.json" });
    const next = await refresh(d, refresh_token);
    expect(next.status).toBe(200);
    // Even by an older token of the family.
    expect((await revoke({ token: refresh_token, client_id: CLAUDE })).status).toBe(200);
    expect((await refresh(d, next.body.refresh_token)).body.error).toBe("invalid_grant");
    expect((await revoke({})).status).toBe(400);
  });

  test("are listed for their own user, without any secret, and only while they work", async () => {
    const d = deployment();
    const [ana, ben] = [await d.signUp("ana"), await d.signUp("ben")];
    const list = (who: User) => who.client.query(api.mcp.listOAuthGrants, {});
    const { body } = await trade(d, (await getCode(d, ana)).code);
    await trade(d, (await getCode(d, ana)).code);
    const [family] = await d.t.run((ctx) => ctx.db.query("oauth_families").collect());
    const grants = await list(ana);
    expect(grants).toHaveLength(2);
    const { scopes, created_at, last_used_at, family_id } = family ?? {};
    expect(grants.find(({ familyId }) => familyId === family_id)).toEqual({
      familyId: family_id ?? "",
      clientId: CLAUDE,
      clientName: "Claude",
      clientHost: "claude.ai",
      scopes: scopes ?? [],
      createdAt: created_at ?? 0,
      lastUsedAt: last_used_at ?? 0,
    });
    const told = JSON.stringify(grants);
    for (const secret of [await sha256(body.refresh_token ?? ""), family?._id, ana.userId])
      expect(told).not.toContain(secret as string);
    expect(await list(ben)).toEqual([]);
    await expect(d.t.query(api.mcp.listOAuthGrants, {})).rejects.toThrow("NOT_AUTHENTICATED");

    // One not used for as long as a refresh token lasts is over, cleaned up yet or not.
    await d.t.run(async (ctx) => {
      if (family) await ctx.db.patch(family._id, { last_used_at: Date.now() - 31 * 86_400_000 });
    });
    expect(await list(ana)).toHaveLength(1);
  });

  test("one ended by its own user is over at once, and nobody else can end it", async () => {
    const d = deployment();
    const [ana, ben] = [await d.signUp("ana"), await d.signUp("ben")];
    const { body } = await trade(d, (await getCode(d, ana)).code);
    const other = await trade(d, (await getCode(d, ana)).code);
    const bens = await trade(d, (await getCode(d, ben)).code);
    const [family] = await d.t.run((ctx) => ctx.db.query("oauth_families").collect());
    const args = { familyId: family?.family_id ?? "" };
    const revoke = api.mcp.revokeOAuthGrant;
    await expect(d.t.mutation(revoke, args)).rejects.toThrow("NOT_AUTHENTICATED");
    expect(await ben.client.mutation(revoke, args)).toEqual({ revoked: false });
    expect(await ana.client.mutation(revoke, { familyId: "x" })).toEqual({ revoked: false });
    // The token of an account that is just signing in ends nothing of the one before.
    const moved = { ...args, accountId: ben.userId };
    await expect(ana.client.mutation(revoke, moved)).rejects.toThrow("ACCOUNT_CHANGED");
    const next = await refresh(d, body.refresh_token);
    expect(next.status).toBe(200);

    expect(await ana.client.mutation(revoke, args)).toEqual({ revoked: true });
    expect(await ana.client.mutation(revoke, args)).toEqual({ revoked: true });
    expect((await refresh(d, next.body.refresh_token)).body.error).toBe("invalid_grant");
    expect(await ana.client.query(api.mcp.listOAuthGrants, {})).toHaveLength(1);

    const all = api.mcp.revokeAllOAuthGrants;
    await expect(d.t.mutation(all, {})).rejects.toThrow("NOT_AUTHENTICATED");
    expect(await ana.client.mutation(all, {})).toEqual({ revoked: 1 });
    expect(await ana.client.query(api.mcp.listOAuthGrants, {})).toEqual([]);
    expect((await refresh(d, other.body.refresh_token)).body.error).toBe("invalid_grant");
    expect((await refresh(d, bens.body.refresh_token)).status).toBe(200);
  });

  test("the hourly cleanup keeps what may still matter", async () => {
    const d = deployment();
    const user = await d.signUp("ana");
    const kept = await trade(d, (await getCode(d, user)).code);
    await refresh(d, kept.body.refresh_token);
    const ended = await trade(d, (await getCode(d, user)).code);
    await d.t.fetch("/oauth/revoke", form({ token: ended.body.refresh_token ?? "" }));
    await getCode(d, user);
    await d.t.run(async (ctx) => {
      const code = await ctx.db.query("oauth_codes").first();
      if (code) await ctx.db.patch(code._id, { expires_at: Date.now() - 1 });
    });
    const clean = () => d.t.mutation(internal.oauth.store.prune, {});
    const left = () =>
      d.t.run(async (ctx) => ({
        tokens: await ctx.db.query("oauth_refresh_tokens").collect(),
        families: await ctx.db.query("oauth_families").collect(),
      }));
    expect(await clean()).toBe(1);
    // The traded one stays, to notice it being used again, and so does the ended grant.
    const { tokens, families } = await left();
    expect(tokens.map((row) => row.rotated_at !== undefined)).toEqual([true, false, false]);
    expect(families.map((row) => row.revoked_at !== undefined)).toEqual([false, true]);

    // A month later no token of theirs would work any more.
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 31 * 24 * 60 * 60_000;
      await clean();
    } finally {
      Date.now = realNow;
    }
    expect(await left()).toEqual({ tokens: [], families: [] });
  });

  test("a portless loopback registration rejects explicit :80 and out-of-range ports", () => {
    expect(matchesRedirectUri(["http://127.0.0.1/cb"], "http://127.0.0.1:80/cb")).toBe(false);
    expect(matchesRedirectUri(["http://localhost/cb"], "http://localhost:80/cb")).toBe(false);
    expect(matchesRedirectUri(["http://127.0.0.1/cb"], "http://127.0.0.1:70000/cb")).toBe(false);
    expect(matchesRedirectUri(["http://127.0.0.1/cb"], "http://127.0.0.1:54321/cb")).toBe(true);
  });
});
