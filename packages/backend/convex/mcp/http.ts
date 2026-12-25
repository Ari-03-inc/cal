import { createMcpServer, handleMcpHttpRequest } from "@cal/mcp-server";
import type { ActionCtx } from "../_generated/server";
import { type OAuthConfig, resourceMetadataUrl } from "../oauth/config";
import { verifyBearer } from "../oauth/verify";
import { remoteBackend } from "./backend";

// Web pages that may call. Claude and ChatGPT call from their servers, which send no Origin.
const ALLOWED_ORIGINS = ["https://claude.ai", "https://chatgpt.com"];
const VERSION = "0.1.0";

/** Answers one POST to `/mcp`. The token alone says whose records it is about. */
export async function handleMcp(
  ctx: ActionCtx,
  request: Request,
  config: OAuthConfig,
): Promise<Response> {
  const metadata = resourceMetadataUrl(config.siteUrl);
  const grant = await verifyBearer(config, request.headers.get("Authorization"));
  if (!grant)
    return Response.json(
      { error: "unauthorized" },
      {
        status: 401,
        headers: {
          "WWW-Authenticate": `Bearer resource_metadata="${metadata}"`,
          "Cache-Control": "no-store",
        },
      },
    );
  const { ownerId, scopes } = grant;
  const server = createMcpServer({
    backend: remoteBackend(ctx, ownerId, scopes),
    version: VERSION,
    onError: (error) => console.error("Remote MCP:", error),
  });
  return handleMcpHttpRequest(server, request, {
    scopes,
    resourceMetadataUrl: metadata,
    allowedOrigins: ALLOWED_ORIGINS,
  });
}
