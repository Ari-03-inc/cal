import { internal } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";
import { type OAuthConfig, readScopes } from "./config";
import { randomToken, sha256 } from "./crypto";
import type { GrantResult } from "./store";
import { ACCESS_TOKEN_SECONDS, mintAccessToken } from "./verify";

/*
 * The token endpoint (RFC 6749) and revocation (RFC 7009). Clients are public, so what proves
 * a request is the code with its PKCE verifier, or the refresh token itself.
 */

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };
const reply = (body: object, status = 200) => Response.json(body, { status, headers: NO_STORE });
const refuse = (error: string, description?: string) =>
  reply({ error, ...(description && { error_description: description }) }, 400);

// The form's fields, or undefined when it isn't one or names a field twice.
async function readForm(request: Request) {
  const type = request.headers.get("Content-Type") ?? "";
  if (!/^application\/x-www-form-urlencoded\s*(;|$)/i.test(type)) return undefined;
  const entries = [...new URLSearchParams(await request.text())];
  const form = new Map(entries);
  return form.size === entries.length ? form : undefined;
}

export async function handleToken(
  ctx: Pick<ActionCtx, "runMutation">,
  request: Request,
  config: OAuthConfig,
): Promise<Response> {
  const form = await readForm(request);
  if (!form) return refuse("invalid_request", "Send each field once, as a form");
  const grantType = form.get("grant_type");
  const clientId = form.get("client_id");
  const resource = form.get("resource");
  if (!grantType || !clientId) return refuse("invalid_request", "grant_type and client_id needed");
  if (resource !== config.resource)
    return refuse("invalid_target", `resource must be ${config.resource}`);

  const refreshToken = randomToken();
  const refreshHash = await sha256(refreshToken);
  let result: GrantResult;
  if (grantType === "authorization_code") {
    const code = form.get("code");
    const redirectUri = form.get("redirect_uri");
    const verifier = form.get("code_verifier");
    if (!code || !redirectUri || !verifier)
      return refuse("invalid_request", "code, redirect_uri and code_verifier needed");
    if (!/^[\w.~-]{43,128}$/.test(verifier)) return refuse("invalid_grant");
    result = await ctx.runMutation(internal.oauth.store.useCode, {
      codeHash: await sha256(code),
      clientId,
      redirectUri,
      resource,
      codeChallenge: await sha256(verifier),
      refreshHash,
    });
  } else if (grantType === "refresh_token") {
    const token = form.get("refresh_token");
    if (!token) return refuse("invalid_request", "refresh_token needed");
    const scope = form.get("scope");
    const scopes = scope ? readScopes(scope) : undefined;
    if (scope && !scopes) return refuse("invalid_scope");
    result = await ctx.runMutation(internal.oauth.store.rotateToken, {
      tokenHash: await sha256(token),
      clientId,
      resource,
      scopes,
      refreshHash,
    });
  } else return refuse("unsupported_grant_type");

  if (!result.ok) return refuse(result.error);
  const { ownerId, scopes } = result;
  return reply({
    access_token: await mintAccessToken(config, { ownerId, clientId, scopes }),
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_SECONDS,
    refresh_token: refreshToken,
    scope: scopes.join(" "),
  });
}

export async function handleRevoke(
  ctx: Pick<ActionCtx, "runMutation">,
  request: Request,
): Promise<Response> {
  const form = await readForm(request);
  const token = form?.get("token");
  if (!form || !token) return refuse("invalid_request", "token needed");
  // Access tokens are checked without looking anything up, so they only run out.
  if (token.includes(".")) return refuse("unsupported_token_type");
  await ctx.runMutation(internal.oauth.store.revokeToken, {
    tokenHash: await sha256(token),
    clientId: form.get("client_id"),
  });
  // The same whether or not there was such a token.
  return new Response(null, { status: 200, headers: NO_STORE });
}
