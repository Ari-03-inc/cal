import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";
import { createServer } from "node:http";
import { AiError, type FetchLike, withDeadline } from "@cal/ai";
import { isObject } from "./input";

/*
 * "Sign in with ChatGPT": OAuth for a local app, as OpenAI describes it. The browser does
 * the signing in and comes back to a server that listens only on this Mac, only until the
 * answer arrives. No token, code or claim from here may end up in an error or a log.
 */

const ISSUER = "https://auth.openai.com";
const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
const REVOKE_URL = `${ISSUER}/api/accounts/oauth/revoke`;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const RESOURCE = "https://api.openai.com/v1";
const CALLBACK_PATH = "/auth/callback";

// Whether this build may offer the sign-in. A packaged one is handed out, so it has to be
// built for it: Cal still needs an open-source license and OpenAI's go-ahead.
export const chatGptOAuthAllowed = (packaged: boolean) =>
  !packaged || import.meta.env?.MAIN_VITE_ENABLE_CHATGPT_OAUTH === "1";

// What a copy of Cal that has never signed in is called, until it is given its own id.
const FIRST_CLIENT = "dynamic_agent_client";
// Lets Cal use the account's plan. Without it a sign-in is of no use here.
const PLAN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;

// Time to sign in, second factor and all.
const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;
const TOKEN_TIMEOUT_MS = 30_000;
const REVOKE_TIMEOUT_MS = 5_000;
// Tokens last an hour; one this close to its end is replaced before it is used.
const REFRESH_EARLY_MS = 5 * 60 * 1000;
const CLOCK_SKEW_S = 60;

// What the vault keeps for a ChatGPT connection. Without tokens it is a sign-in that has
// ended, kept so signing in again is the same client and the same account.
export interface ChatGptSecret {
  provider: "chatgpt";
  authKind: "chatgpt_plan";
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  clientId: string;
  scopes: readonly string[];
  // OpenAI's id for the account.
  subject: string;
}

// Whether the account that signed in lets Cal use its plan.
export const allowsPlan = ({ scopes }: Pick<ChatGptSecret, "scopes">) =>
  scopes.includes(PLAN_SCOPE);

// Who signed in, without the tokens, for a sign-in that has ended.
export const withoutTokens = ({
  accessToken: _access,
  refreshToken: _refresh,
  expiresAt: _at,
  ...rest
}: ChatGptSecret): ChatGptSecret => rest;

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
const parse = (json: string): unknown => {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
};

// A saved secret, or undefined when it isn't one (or is another provider's).
export function parseChatGptSecret(json: string | undefined): ChatGptSecret | undefined {
  const saved = json === undefined ? undefined : parse(json);
  if (!isObject(saved) || saved.provider !== "chatgpt" || saved.authKind !== "chatgpt_plan")
    return undefined;
  const clientId = text(saved.clientId);
  const subject = text(saved.subject);
  if (!clientId || !subject) return undefined;
  const accessToken = text(saved.accessToken);
  const refreshToken = text(saved.refreshToken);
  return {
    provider: "chatgpt",
    authKind: "chatgpt_plan",
    ...(accessToken && { accessToken }),
    ...(refreshToken && { refreshToken }),
    ...(typeof saved.expiresAt === "number" && { expiresAt: saved.expiresAt }),
    clientId,
    scopes: Array.isArray(saved.scopes)
      ? saved.scopes.filter((scope) => typeof scope === "string")
      : [],
    subject,
  };
}

const failed = (message: string) => new AiError("auth_invalid", message);
const UNFINISHED = "The ChatGPT sign-in couldn't be finished. Try again.";
const random = () => randomBytes(32).toString("base64url");
const sameText = (a: string, b: string) => {
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.length === right.length && timingSafeEqual(left, right);
};

export interface IdClaims {
  subject: string;
  email?: string;
}

// Checks that OpenAI made this ID token, for this client and this sign-in.
export async function verifyIdToken(
  token: string,
  expected: { clientId: string; nonce: string },
  { fetch, signal, now }: { fetch: FetchLike; signal?: AbortSignal; now: () => number },
): Promise<IdClaims> {
  const refuse = () => failed("The ChatGPT sign-in couldn't be verified. Try again.");
  const [head, body, signature, ...rest] = token.split(".");
  if (!head || !body || !signature || rest.length > 0) throw refuse();
  const decode = (part: string) => parse(Buffer.from(part, "base64url").toString());
  const header = decode(head);
  const claims = decode(body);
  // The algorithm is fixed: a token doesn't get to choose how it is checked.
  if (!isObject(header) || !isObject(claims) || header.alg !== "RS256") throw refuse();

  const answer = await fetch(JWKS_URL, { redirect: "error", signal }).catch(() => undefined);
  const jwks: unknown = answer?.ok ? await answer.json().catch(() => undefined) : undefined;
  if (!isObject(jwks) || !Array.isArray(jwks.keys)) throw new AiError("network");
  const jwk: unknown = jwks.keys.find(
    (key) =>
      isObject(key) &&
      key.kid === header.kid &&
      key.kty === "RSA" &&
      (key.alg === undefined || key.alg === "RS256") &&
      (key.use === undefined || key.use === "sig"),
  );
  if (!text(header.kid) || !isObject(jwk)) throw refuse();
  let genuine = false;
  try {
    genuine = verify(
      "RSA-SHA256",
      Buffer.from(`${head}.${body}`),
      createPublicKey({ key: jwk, format: "jwk" }),
      Buffer.from(signature, "base64url"),
    );
  } catch {
    // A key that can't be used proves nothing.
  }

  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const subject = text(claims.sub);
  if (
    !genuine ||
    claims.iss !== ISSUER ||
    !audience.includes(expected.clientId) ||
    ((claims.azp !== undefined || audience.length > 1) && claims.azp !== expected.clientId) ||
    typeof claims.exp !== "number" ||
    claims.exp + CLOCK_SKEW_S <= now() / 1000 ||
    (claims.nbf !== undefined &&
      (typeof claims.nbf !== "number" || claims.nbf - CLOCK_SKEW_S > now() / 1000)) ||
    typeof claims.nonce !== "string" ||
    !sameText(claims.nonce, expected.nonce) ||
    !subject
  )
    throw refuse();
  // Shown in Settings as plain text, so nothing that could disturb a line of it.
  const email = text(claims.email)
    ?.replace(/[\p{C}\p{Z}]/gu, "")
    .slice(0, 120);
  return { subject, ...(email?.includes("@") && { email }) };
}

const PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Cal</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui;display:grid;place-items:center;height:90vh;margin:0}</style>
<p>You can close this page and return to Cal.</p></html>`;

// Listens for the browser coming back. Whoever opens it closes it.
async function openCallback(state: string) {
  const { promise, resolve, reject } = Promise.withResolvers<URLSearchParams>();
  // Rejected before anyone waits for it when the browser won't open.
  promise.catch(() => undefined);
  const server = createServer((request, response) => {
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://127.0.0.1");
    } catch {
      // Anything on this Mac can send nonsense here ("GET //"). It isn't the browser.
      response.writeHead(400, { connection: "close" }).end();
      return;
    }
    // Browsers ask for an icon as well.
    if (request.method !== "GET" || url.pathname !== CALLBACK_PATH) {
      response.writeHead(404, { connection: "close" }).end();
      return;
    }
    response
      .writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
        // The address has the code in it.
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        connection: "close",
      })
      .end(PAGE);
    // Not the answer to this sign-in, so nothing in it counts.
    if (sameText(url.searchParams.get("state") ?? "", state)) resolve(url.searchParams);
    else reject(failed("The browser's answer wasn't for this sign-in. Try again."));
  });
  await new Promise<void>((listening, refused) => {
    server.once("error", () =>
      refused(new AiError("provider_error", "Cal couldn't listen for the browser. Try again.")),
    );
    server.listen(0, "127.0.0.1", listening);
  });
  const address = server.address();
  if (typeof address !== "object" || !address) throw new AiError("provider_error");
  return {
    redirectUri: `http://127.0.0.1:${address.port}${CALLBACK_PATH}`,
    answer: promise,
    close: () => {
      server.close();
      // Lets the page that was just sent finish arriving, then drops the rest.
      setTimeout(() => server.closeAllConnections(), 500).unref();
    },
  };
}

interface TokenReply {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  expiresAt?: number;
  // Unset when the answer doesn't say.
  scopes?: string[];
}

// OAuth's own names for "sign in again". Anything else may pass, or is Cal's own fault.
const ENDED =
  /^(invalid_grant|invalid_refresh_token|token_expired|refresh_token_(expired|invalidated|reused)|invalid_client|unauthorized_client|access_denied)$/;
// Those that say OpenAI doesn't know the client, as opposed to the code or the user.
const CLIENT_GONE = /^(invalid_client|unauthorized_client)$/;

class SignInEnded extends Error {
  constructor(readonly reason: string) {
    super("The sign-in has ended");
  }
}

async function requestTokens(
  fields: Record<string, string>,
  { fetch, signal, now }: { fetch: FetchLike; signal: AbortSignal; now: () => number },
): Promise<TokenReply> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ ...fields, resource: RESOURCE }).toString(),
    redirect: "error",
    signal,
  }).catch(() => {
    throw new AiError(signal.aborted ? "cancelled" : "network");
  });
  const body: unknown = await response.json().catch(() => undefined);
  const reply = isObject(body) ? body : {};
  if (!response.ok) {
    const { status } = response;
    const error = isObject(reply.error) ? reply.error.code : (reply.error ?? reply.code);
    if (status === 429) throw new AiError("rate_limited", undefined, { status });
    if (status >= 500 || error === "server_error" || error === "temporarily_unavailable")
      throw new AiError("network", undefined, { status });
    if (typeof error === "string" && ENDED.test(error)) throw new SignInEnded(error);
    // A request OpenAI couldn't make sense of says nothing about the sign-in.
    throw new AiError("provider_error", "ChatGPT turned the sign-in request down. Try again.", {
      status,
    });
  }
  const accessToken = text(reply.access_token);
  if (!accessToken) throw new AiError("provider_error", "ChatGPT's answer couldn't be read.");
  const refreshToken = text(reply.refresh_token);
  const idToken = text(reply.id_token);
  return {
    accessToken,
    ...(refreshToken && { refreshToken }),
    ...(idToken && { idToken }),
    ...(typeof reply.expires_in === "number" && { expiresAt: now() + reply.expires_in * 1000 }),
    ...(typeof reply.scope === "string" && { scopes: reply.scope.split(" ").filter(Boolean) }),
  };
}

// Asks OpenAI to end a sign-in (revoking its refresh token, or its access token when no
// refresh token was issued). Resolves with whether OpenAI confirmed it; never rejects.
export const revokeChatGpt = (
  {
    refreshToken,
    accessToken,
    clientId,
  }: Pick<ChatGptSecret, "refreshToken" | "accessToken" | "clientId">,
  fetch: FetchLike,
): Promise<boolean> => {
  const token = refreshToken || accessToken;
  if (!token) return Promise.resolve(true);
  const hint = refreshToken ? "refresh_token" : "access_token";
  return withDeadline(REVOKE_TIMEOUT_MS, undefined, async (signal) => {
    const { ok } = await fetch(REVOKE_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        token,
        token_type_hint: hint,
        client_id: clientId,
      }).toString(),
      redirect: "error",
      signal,
    });
    return ok;
  }).catch(() => false);
};

export interface SignInOptions {
  // This copy of Cal, the same for every sign-in.
  hostId: string;
  // The client OpenAI registered earlier; left out the first time.
  clientId?: string;
  // Asks for permission again, after it wasn't given.
  consent?: boolean;
  // The account signing in again.
  loginHint?: string;
  // Keeps the client OpenAI registered. Runs before the code is spent, so a sign-in that
  // breaks off there can be taken up again.
  saveClient: (clientId: string) => void;
  // Drops that client: OpenAI doesn't know it any more, so the next sign-in starts afresh.
  forgetClient: () => void;
  openExternal: (url: string) => Promise<void>;
  fetch: FetchLike;
  signal: AbortSignal;
  now: () => number;
}

export interface SignedIn {
  secret: ChatGptSecret;
  email?: string;
}

export async function signInWithChatGpt(options: SignInOptions): Promise<SignedIn> {
  const { hostId, clientId: registered, consent, loginHint, saveClient, forgetClient } = options;
  const { openExternal, fetch, signal, now } = options;
  const [verifier, state, nonce] = [random(), random(), random()];
  const callback = await openCallback(state);
  const { redirectUri } = callback;
  let answer: URLSearchParams;
  try {
    const url = new URL(AUTHORIZE_URL);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: registered ?? FIRST_CLIENT,
      ...(!registered && { agent_name_hint: "Cal" }),
      redirect_uri: redirectUri,
      scope: SCOPES,
      resource: RESOURCE,
      ext_agent_host_id: hostId,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state,
      nonce,
      ...(consent && { prompt: "consent" }),
      ...(loginHint && { login_hint: loginHint }),
    }).toString();
    answer = await withDeadline(SIGN_IN_TIMEOUT_MS, signal, async () => {
      await openExternal(url.href).catch(() => {
        throw new AiError("provider_error", "Cal couldn't open your browser.");
      });
      return callback.answer;
    }).catch((error: unknown) => {
      if (error instanceof AiError && error.code === "timeout")
        throw new AiError("timeout", "The ChatGPT sign-in took too long. Try again.");
      throw error;
    });
  } finally {
    callback.close();
  }

  const issuer = answer.get("iss");
  if (issuer !== null && issuer !== ISSUER) throw failed(UNFINISHED);
  if (CLIENT_GONE.test(answer.get("error") ?? "")) forgetClient();
  if (answer.get("error") === "access_denied")
    throw failed("The ChatGPT sign-in was turned down, so nothing was connected.");
  const code = answer.get("code");
  const given = answer.get("client_id") || undefined;
  const clientId = registered ?? given;
  // A known client stays who it is, and a new one has to be told its id.
  if (answer.has("error") || !code || !clientId || clientId === FIRST_CLIENT)
    throw failed(UNFINISHED);
  if (given && given !== clientId) throw failed(UNFINISHED);
  if (given) saveClient(given);

  return withDeadline(TOKEN_TIMEOUT_MS, signal, async (inner) => {
    const tokens = await requestTokens(
      {
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
      },
      { fetch, signal: inner, now },
    ).catch((error: unknown) => {
      if (!(error instanceof SignInEnded)) throw error;
      if (CLIENT_GONE.test(error.reason)) forgetClient();
      throw failed(UNFINISHED);
    });
    if (!tokens.idToken) throw failed(UNFINISHED);
    const { subject, email } = await verifyIdToken(
      tokens.idToken,
      { clientId, nonce },
      { fetch, signal: inner, now },
    );
    const { accessToken, refreshToken, expiresAt, scopes = [] } = tokens;
    return {
      secret: {
        provider: "chatgpt",
        authKind: "chatgpt_plan",
        accessToken,
        ...(refreshToken && { refreshToken }),
        ...(expiresAt !== undefined && { expiresAt }),
        clientId,
        scopes,
        subject,
      },
      ...(email && { email }),
    };
  });
}

// Failures of a refresh that say nothing about the sign-in ("network" includes HTTP 5xx).
const TRANSIENT: readonly string[] = ["network", "timeout", "rate_limited"];

/**
 * Hands out access tokens, replacing one that is about to end. Every request that needs a
 * new one shares a single refresh: OpenAI takes each refresh token once, and a second use
 * would end the sign-in.
 */
export function createChatGptTokens({
  read,
  save,
  onExpired,
  fetch,
  now,
}: {
  read: (connectionId: string) => ChatGptSecret | undefined;
  save: (connectionId: string, secret: ChatGptSecret) => void;
  // Persists terminal expiry as soon as invalidation happens, even if the vault write fails
  // or the caller already cancelled its request.
  onExpired?: (connectionId: string, error: AiError) => void;
  fetch: FetchLike;
  now: () => number;
}) {
  // Tokens of sign-ins that have ended. Kept here first, so they are never used again even if
  // the vault can't be written and still has them.
  const revoked = new Set<string>();
  const running = new Map<string, { promise: Promise<string>; abort: AbortController }>();
  const expired = (connectionId: string) =>
    new AiError(
      "auth_invalid",
      "Your ChatGPT sign-in has expired. Reconnect ChatGPT in Settings > AI.",
      { connectionId },
    );

  async function refresh(id: string, secret: ChatGptSecret, signal: AbortSignal) {
    const end = (scopes = secret.scopes) => {
      for (const token of [secret.accessToken, secret.refreshToken]) if (token) revoked.add(token);
      const error = expired(id);
      try {
        onExpired?.(id, error);
      } catch {
        // Store write failures shouldn't block vault cleanup or hide the expiry error.
      }
      try {
        save(id, { ...withoutTokens(secret), scopes });
      } catch {
        // `revoked` and persisted expired status stand in for the vault write.
      }
      return error;
    };
    const { refreshToken, clientId } = secret;
    if (!refreshToken) throw end();
    let reply: TokenReply;
    try {
      reply = await withDeadline(TOKEN_TIMEOUT_MS, signal, (inner) =>
        requestTokens(
          { grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken },
          { fetch, signal: inner, now },
        ),
      );
    } catch (error) {
      if (error instanceof SignInEnded && !signal.aborted) throw end();
      throw error;
    }
    // Disconnected meanwhile: writing this back would bring the secret back too.
    if (signal.aborted) throw new AiError("cancelled", undefined, { connectionId: id });
    const { accessToken, expiresAt, scopes = secret.scopes } = reply;
    if (!allowsPlan({ scopes })) throw end(scopes);
    save(id, {
      ...withoutTokens(secret),
      accessToken,
      // The old one is spent once there is a new one.
      refreshToken: reply.refreshToken ?? refreshToken,
      ...(expiresAt !== undefined && { expiresAt }),
      scopes,
    });
    return accessToken;
  }

  return {
    // `rejected` is a token the API just turned down, whatever its expiry says.
    async get(connectionId: string, rejected?: string): Promise<string> {
      const under = running.get(connectionId);
      if (under) return under.promise;
      const secret = read(connectionId);
      const { accessToken = "", refreshToken = "" } = secret ?? {};
      if (!secret || !allowsPlan(secret) || revoked.has(accessToken) || revoked.has(refreshToken))
        throw expired(connectionId);
      const { expiresAt = Number.POSITIVE_INFINITY } = secret;
      const usable = accessToken !== "" && accessToken !== rejected;
      if (usable && expiresAt - now() > REFRESH_EARLY_MS) return accessToken;
      if (usable && !refreshToken && expiresAt > now()) return accessToken;

      const abort = new AbortController();
      const promise = refresh(connectionId, secret, abort.signal)
        .catch((error: unknown) => {
          // Offline, say. The old token is still good for a few minutes. After any other
          // failure it isn't used: the sign-in may have ended.
          const passing = error instanceof AiError && TRANSIENT.includes(error.code);
          if (usable && expiresAt > now() && passing && !abort.signal.aborted) return accessToken;
          throw error;
        })
        .finally(() => {
          if (running.get(connectionId)?.abort === abort) running.delete(connectionId);
        });
      running.set(connectionId, { promise, abort });
      return promise;
    },
    // Stops a refresh under way, for a connection that is going away or signing in again.
    forget(connectionId?: string) {
      for (const [id, { abort }] of running)
        if (connectionId === undefined || id === connectionId) {
          abort.abort();
          running.delete(id);
        }
    },
  };
}

export type ChatGptTokens = ReturnType<typeof createChatGptTokens>;
