import type { McpScope } from "@cal/intents";
import type { Id } from "../_generated/dataModel";
import { isRemoteScope, type OAuthConfig } from "./config";
import { signJwt, verifyJwt } from "./crypto";

export const ACCESS_TOKEN_SECONDS = 15 * 60;

export interface Grant {
  ownerId: Id<"users">;
  clientId: string;
  scopes: McpScope[];
}

const seconds = () => Math.floor(Date.now() / 1000);

export const mintAccessToken = (
  { keys, siteUrl, resource }: OAuthConfig,
  { ownerId, clientId, scopes }: { ownerId: string; clientId: string; scopes: readonly string[] },
) => {
  const iat = seconds();
  return signJwt(keys, {
    iss: siteUrl,
    sub: ownerId,
    aud: resource,
    client_id: clientId,
    scope: scopes.join(" "),
    jti: crypto.randomUUID(),
    iat,
    exp: iat + ACCESS_TOKEN_SECONDS,
  });
};

/** What an `Authorization` header allows; undefined unless it is a good token for `/mcp`. */
export async function verifyBearer(
  { keys, siteUrl, resource }: OAuthConfig,
  authorization: string | null,
): Promise<Grant | undefined> {
  const token = /^Bearer +([\w.-]+)$/i.exec(authorization ?? "")?.[1];
  const claims = token ? await verifyJwt(keys, token) : undefined;
  if (!claims) return undefined;
  const { iss, aud, exp, nbf, sub, client_id: clientId, scope } = claims;
  const now = seconds();
  if (iss !== siteUrl || aud !== resource) return undefined;
  if (typeof exp !== "number" || exp <= now) return undefined;
  if (nbf !== undefined && (typeof nbf !== "number" || nbf > now)) return undefined;
  if (typeof sub !== "string" || typeof clientId !== "string" || typeof scope !== "string")
    return undefined;
  // A scope not offered here, such as transcripts, makes the whole token suspect.
  const scopes = scope.split(" ").filter(Boolean);
  if (!scopes.every(isRemoteScope)) return undefined;
  return {
    // Only this server signs tokens, and it puts a user's id here.
    ownerId: sub as Id<"users">,
    clientId,
    scopes,
  };
}
