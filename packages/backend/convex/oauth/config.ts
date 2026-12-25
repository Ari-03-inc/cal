import type { McpScope } from "@cal/intents";
import { loadKeys, type OAuthKeys } from "./crypto";

/*
 * What the OAuth server for Remote MCP is called, what it grants, and the documents that say
 * so (RFC 9728, RFC 8414).
 */

type RemoteScope = Exclude<McpScope, "meetings:transcripts:read">;

// Every scope a remote client can have, in the words of the consent page. Transcripts never
// leave the Mac, so there is no scope for them here.
export const SCOPES: Record<RemoteScope, string> = {
  "tasks:read": "See your to-dos, projects and areas",
  "habits:read": "See your habits and how they're going",
  "schedule:read":
    "See the time blocks on your Cal schedule, and when you're busy if you share that",
  "proposals:create": "Suggest changes and plans for you to review",
  "tasks:write": "Add, edit, complete and delete your to-dos, projects and areas",
  "habits:write": "Log and pause your habits",
  "schedule:write": "Add, move and remove your time blocks",
  "meetings:read": "Read the meeting summaries you chose to sync",
};

export const isRemoteScope = (scope: string): scope is RemoteScope => Object.hasOwn(SCOPES, scope);
export const REMOTE_SCOPES = Object.keys(SCOPES).filter(isRemoteScope);

/** The scopes in `text`; all of them when it names none, undefined when one isn't offered. */
export function readScopes(text: string): RemoteScope[] | undefined {
  const named = [...new Set(text.split(" ").filter(Boolean))];
  if (named.length === 0) return REMOTE_SCOPES;
  return named.every(isRemoteScope) ? named : undefined;
}

export interface OAuthConfig {
  // This deployment's origin, which is also the token issuer.
  siteUrl: string;
  // The one thing tokens are for: the MCP endpoint (RFC 8707).
  resource: string;
  keys: OAuthKeys;
}

export const resourceOf = (siteUrl: string) => `${siteUrl}/mcp`;
export const resourceMetadataUrl = (siteUrl: string) =>
  `${siteUrl}/.well-known/oauth-protected-resource/mcp`;

/** Undefined on a deployment without a key, where Remote MCP is off. */
export async function oauthConfig(): Promise<OAuthConfig | undefined> {
  const { CONVEX_SITE_URL: siteUrl, MCP_JWT_PRIVATE_KEY: key } = process.env;
  if (!siteUrl || !key) return undefined;
  return { siteUrl, resource: resourceOf(siteUrl), keys: await loadKeys(key) };
}

export const protectedResource = ({ siteUrl, resource }: OAuthConfig) => ({
  resource,
  authorization_servers: [siteUrl],
  scopes_supported: REMOTE_SCOPES,
  bearer_methods_supported: ["header"],
  resource_name: "Cal",
});

export const authorizationServer = ({ siteUrl }: OAuthConfig) => ({
  issuer: siteUrl,
  authorization_endpoint: `${siteUrl}/oauth/authorize`,
  token_endpoint: `${siteUrl}/oauth/token`,
  revocation_endpoint: `${siteUrl}/oauth/revoke`,
  jwks_uri: `${siteUrl}/.well-known/mcp-jwks.json`,
  response_types_supported: ["code"],
  response_modes_supported: ["query"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
  // Clients are public: PKCE and the redirect URI stand in for a secret.
  token_endpoint_auth_methods_supported: ["none"],
  revocation_endpoint_auth_methods_supported: ["none"],
  authorization_response_iss_parameter_supported: true,
  client_id_metadata_document_supported: true,
  scopes_supported: REMOTE_SCOPES,
});

export const jwks = ({ keys: { publicJwk, kid } }: OAuthConfig) => ({
  keys: [{ ...publicJwk, kid, alg: "ES256", use: "sig" }],
});
