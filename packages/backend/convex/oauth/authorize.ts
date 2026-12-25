import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { ClientError, clientHost, fetchClient, type OAuthClient } from "./cimd";
import { isRemoteScope, type OAuthConfig, readScopes, SCOPES } from "./config";
import { randomToken, sha256, signFields, timingSafeEqual } from "./crypto";
import { escapeHtml, page } from "./page";

/*
 * The authorization endpoint: who is asking, who is signed in, and whether they agree. Better
 * Auth's session only says who the user is. Consent is asked for every time.
 *
 * Nothing goes back to `redirect_uri` until the client's own document has been seen to list
 * it, so this can't be used to send people elsewhere.
 */

export interface SessionUser {
  userId: Id<"users">;
  email: string;
}
export interface SignIn {
  user(headers: Headers): Promise<SessionUser | null>;
  // Sends the browser to sign in, and from there to `returnTo`, a path on this site.
  start(returnTo: string): Promise<Response>;
}

export const AUTHORIZE_PATH = "/oauth/authorize";
const CONSENT_TTL_MS = 10 * 60_000;
// The prefix keeps other hosts, paths and plain HTTP from setting it.
const COOKIE = "__Host-cal-consent";
const cookie = (value: string, maxAge: number) =>
  `${COOKIE}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Lax`;

const FIELDS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "scope",
  "state",
  "resource",
  "code_challenge",
  "code_challenge_method",
] as const;
type Params = Record<(typeof FIELDS)[number], string>;
const MAX_FIELD = 2_000;

const problem = (message: string, status = 400) =>
  page({
    title: "Can't connect",
    body: `<h1>Can't connect to Cal</h1><p>${escapeHtml(message)}</p>`,
    status,
  });

// The request's parameters, or what is wrong with their form.
function readParams(source: URLSearchParams): Params | string {
  const params: Partial<Params> = {};
  for (const field of FIELDS) {
    const values = source.getAll(field);
    if (values.length > 1) return `The request has more than one ${field}.`;
    if ((values[0]?.length ?? 0) > MAX_FIELD) return `The request's ${field} is too long.`;
    params[field] = values[0] ?? "";
  }
  return params as Params;
}

// What is wrong with a request apart from its client, in OAuth's terms.
function errorOf(params: Params, { resource }: OAuthConfig): [code: string, why: string] | null {
  if (params.response_type !== "code")
    return ["unsupported_response_type", "response_type must be code"];
  if (params.code_challenge_method !== "S256" || !/^[\w-]{43}$/.test(params.code_challenge))
    return ["invalid_request", "PKCE with S256 is required"];
  if (params.resource !== resource) return ["invalid_target", `resource must be ${resource}`];
  if (!readScopes(params.scope)) return ["invalid_scope", "A scope isn't offered here"];
  return null;
}

// Where an app may be sent: the web, or a program on this computer.
function isRedirectUri(uri: string) {
  if (!URL.canParse(uri) || uri.includes("#")) return false;
  const { protocol, hostname, username, password } = new URL(uri);
  if (username || password) return false;
  return (
    protocol === "https:" ||
    (protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname))
  );
}

// A program on this computer, split around its port: "http://127.0.0.1", "3118", "/callback".
const LOOPBACK = /^(http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])):([1-9]\d{0,4})(\/.*)$/;

/**
 * Whether a client that lists `registeredUris` may be answered at `requestedUri`: only at one
 * of them exactly, except that a program on this computer picks its port as it starts. So a
 * loopback address listed without a port is good for any (RFC 8252, section 7.3). Texts are
 * compared, never parsed addresses, which would take ":80", "/a/../b" or a bare "?" for
 * something other than what is listed.
 */
export function matchesRedirectUri(registeredUris: string[], requestedUri: string) {
  if (!isRedirectUri(requestedUri)) return false;
  if (registeredUris.includes(requestedUri)) return true;
  const [, origin, port, rest] = LOOPBACK.exec(requestedUri) ?? [];
  if (origin === undefined || port === undefined || port === "80" || Number(port) > 65535)
    return false;
  return registeredUris.includes(`${origin}${rest}`);
}

function redirectTo(
  { redirect_uri, state }: Params,
  { siteUrl }: OAuthConfig,
  answer: Record<string, string>,
) {
  const url = new URL(redirect_uri);
  // `iss` says which server answered (RFC 9207).
  for (const [name, value] of Object.entries({ ...answer, ...(state && { state }), iss: siteUrl }))
    url.searchParams.set(name, value);
  return new Response(null, {
    status: 302,
    headers: {
      Location: url.href,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Set-Cookie": cookie("", 0),
    },
  });
}

async function clientFor(
  ctx: Pick<ActionCtx, "runMutation">,
  ownerId: Id<"users">,
  clientId: string,
): Promise<OAuthClient> {
  const store = internal.oauth.store;
  const { client, mayFetch }: { client: OAuthClient | null; mayFetch: boolean } =
    await ctx.runMutation(store.takeClient, { ownerId, clientId });
  if (client) return client;
  if (!mayFetch) throw new ClientError("Too many tries. Wait ten minutes, then connect again.");
  const fetched = await fetchClient(clientId);
  await ctx.runMutation(store.saveClient, fetched);
  return fetched;
}

// Ties a consent form to one user, one request and one browser, for ten minutes.
const signConsent = (
  { keys }: OAuthConfig,
  user: SessionUser,
  params: Params,
  nonce: string,
  expires: string,
) =>
  signFields(keys, [
    user.userId,
    params.client_id,
    params.redirect_uri,
    params.scope,
    params.code_challenge,
    params.resource,
    params.state,
    nonce,
    expires,
  ]);

const nonceIn = (cookies: string | null) =>
  cookies
    ?.split(";")
    .map((each) => each.trim())
    .find((each) => each.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);

// Whether a sent form is one this server gave this user, for this request, in this browser.
async function isConsentForm(
  config: OAuthConfig,
  user: SessionUser,
  params: Params,
  source: URLSearchParams,
  cookies: string | null,
) {
  const nonce = nonceIn(cookies);
  const expires = source.get("consent_expires") ?? "";
  const token = source.get("consent_token") ?? "";
  return (
    !!nonce &&
    timingSafeEqual(token, await signConsent(config, user, params, nonce, expires)) &&
    Number(expires) > Date.now()
  );
}

async function consentPage(
  config: OAuthConfig,
  user: SessionUser,
  client: OAuthClient,
  params: Params,
) {
  const nonce = randomToken();
  const expires = String(Date.now() + CONSENT_TTL_MS);
  const token = await signConsent(config, user, params, nonce, expires);
  const hidden = Object.entries({ ...params, consent_expires: expires, consent_token: token })
    .map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`)
    .join("");
  const scopes = (readScopes(params.scope) ?? [])
    .filter(isRemoteScope)
    .map((scope) => `<li>${escapeHtml(SCOPES[scope])}</li>`)
    .join("");
  const host = escapeHtml(client.host);
  const response = page({
    title: "Connect to Cal",
    body: `<h1><strong>${host}</strong> wants to use your Cal account</h1>
<p>It calls itself "${escapeHtml(client.name)}". You are signed in as ${escapeHtml(user.email)}.</p>
<h2>It will be able to</h2>
<ul>${scopes}</ul>
<p>What it reads goes to that service. Meeting transcripts are never shared here, and of the calendars on your Mac only the times you're busy, if you turn that on in Cal.</p>
<p>You will go to ${escapeHtml(new URL(params.redirect_uri).host)} next.</p>
<form method="post" action="${AUTHORIZE_PATH}">${hidden}
<button name="decision" value="deny">Cancel</button>
<button name="decision" value="approve" class="primary">Allow</button></form>`,
  });
  response.headers.append("Set-Cookie", cookie(nonce, CONSENT_TTL_MS / 1000));
  return response;
}

export async function handleAuthorize(
  ctx: Pick<ActionCtx, "runMutation">,
  request: Request,
  config: OAuthConfig,
  signIn: SignIn,
): Promise<Response> {
  const isPost = request.method === "POST";
  const source = isPost
    ? new URLSearchParams(await request.text())
    : new URL(request.url).searchParams;
  const params = readParams(source);
  if (typeof params === "string") return problem(params);
  const error = errorOf(params, config);
  try {
    // Before anything is fetched, and before anyone is asked to sign in for it.
    clientHost(params.client_id);
    if (!isRedirectUri(params.redirect_uri))
      return problem("The app gave an address that Cal can't send you back to.");

    const user = await signIn.user(request.headers);
    if (!user) {
      if (error) return problem(`The app's request is wrong: ${error[1]}.`);
      if (isPost) return problem("You are signed out. Connect again from the app.", 401);
      // Made of the checked parameters alone. "*" isn't in what Better Auth takes for a path.
      const query = new URLSearchParams(params).toString().replaceAll("*", "%2A");
      return await signIn.start(`${AUTHORIZE_PATH}?${query}`);
    }

    // Before the client is fetched, so another site's form can't use up the user's fetches.
    const cookies = request.headers.get("Cookie");
    if (isPost && !(await isConsentForm(config, user, params, source, cookies)))
      return problem("This page is out of date. Connect again from the app.", 403);

    const client = await clientFor(ctx, user.userId, params.client_id);
    if (!matchesRedirectUri(client.redirectUris, params.redirect_uri))
      return problem("The app gave an address that isn't one of its own.");
    if (error) return redirectTo(params, config, { error: error[0], error_description: error[1] });
    if (!isPost) return await consentPage(config, user, client, params);

    if (source.get("decision") !== "approve")
      return redirectTo(params, config, { error: "access_denied" });

    const code = randomToken();
    await ctx.runMutation(internal.oauth.store.saveCode, {
      codeHash: await sha256(code),
      ownerId: user.userId,
      clientId: client.clientId,
      clientName: client.name,
      clientHost: client.host,
      redirectUri: params.redirect_uri,
      resource: params.resource,
      scopes: readScopes(params.scope) ?? [],
      codeChallenge: params.code_challenge,
    });
    return redirectTo(params, config, { code });
  } catch (failure) {
    if (failure instanceof ClientError) return problem(failure.message);
    throw failure;
  }
}
