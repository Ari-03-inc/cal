import type { McpScope } from "@cal/intents";
import {
  checkModernParams,
  errorResponse,
  handleMcpMessage,
  isNotification,
  type McpServer,
} from "./dispatch";
import { ErrorCode, McpError, unsupportedVersion } from "./errors";
import {
  declaredVersion,
  isObject,
  isRequestId,
  isSupportedVersion,
  type JsonRpcResponse,
  LATEST_PROTOCOL_VERSION,
  LEGACY_PROTOCOL_VERSION,
  sha256Hex,
} from "./protocol";

/*
 * Streamable HTTP without sessions or streams: one POST, one JSON answer. The caller must
 * already have checked the token; `scopes` is what it allows.
 */

export interface McpHttpContext {
  // Required, so that forgetting it can't open everything up.
  scopes: readonly McpScope[];
  // Names the protected resource metadata in a 403's WWW-Authenticate (RFC 9728).
  resourceMetadataUrl?: string;
  // Web origins that may call, e.g. "https://claude.ai". A request from any other gets a 403,
  // or web pages could reach a server on localhost by DNS rebinding. Native apps and servers
  // send no Origin and aren't affected.
  allowedOrigins?: readonly string[];
}

const MAX_BODY_CHARS = 1024 * 1024;
const MAX_ECHO = 512;
const ENCODED = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/;
const PLAIN = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;

// A header value, decoded if it was sent as `=?base64?…?=`; undefined if that is broken.
function readHeader(value: string) {
  if (!value.startsWith("=?base64?")) return value;
  try {
    const binary = atob(ENCODED.exec(value)?.[1] ?? "!");
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

// Anything that starts like an encoded value is encoded too, or it would be read as one.
function writeHeader(value: string) {
  if (PLAIN.test(value) && !value.startsWith("=?base64?")) return value;
  const binary = String.fromCharCode(...new TextEncoder().encode(value));
  return `=?base64?${btoa(binary)}?=`;
}

// What the routing headers must say: the method, and the tool or resource it is about.
function routeOf(message: unknown) {
  if (!isObject(message) || typeof message.method !== "string") return {};
  const { method, params } = message;
  const source = isObject(params)
    ? { "tools/call": params.name, "prompts/get": params.name, "resources/read": params.uri }[
        method
      ]
    : undefined;
  return { method, name: typeof source === "string" ? source : undefined };
}

const mismatch = (header: string) =>
  new McpError(ErrorCode.headerMismatch, `Header mismatch: ${header} doesn't match the body`);
const missing = (header: string) =>
  new McpError(ErrorCode.headerMismatch, `Header mismatch: ${header} is required`);

// Whether `header`, an If-None-Match, covers `etag`.
const matches = (header: string | null, etag: string) =>
  header?.split(",").some((each) => ["*", etag].includes(each.trim().replace(/^W\//, ""))) ?? false;

function statusOf(response: JsonRpcResponse, isLatest: boolean) {
  if (!("error" in response)) return 200;
  switch (response.error.code) {
    case ErrorCode.insufficientScope:
      return 403;
    case ErrorCode.parse:
    case ErrorCode.invalidRequest:
    case ErrorCode.headerMismatch:
    case ErrorCode.unsupportedVersion:
      return 400;
    // Clients of the older revision read a 404 as a lost session.
    case ErrorCode.methodNotFound:
      return isLatest ? 404 : 200;
    default:
      return 200;
  }
}

function challenge(response: JsonRpcResponse, { resourceMetadataUrl }: McpHttpContext) {
  const required = "error" in response ? response.error.data?.requiredScopes : undefined;
  if (!Array.isArray(required)) return undefined;
  return [
    'Bearer error="insufficient_scope"',
    `scope="${required.join(" ")}"`,
    ...(resourceMetadataUrl ? [`resource_metadata="${resourceMetadataUrl}"`] : []),
  ].join(", ");
}

/** Answers one HTTP request to the MCP endpoint. Never throws. */
export async function handleMcpHttpRequest(
  server: McpServer,
  request: Request,
  context: McpHttpContext,
): Promise<Response> {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Mcp-Protocol-Version": LATEST_PROTOCOL_VERSION,
  });
  const reply = (status: number, body?: unknown) => {
    if (body === undefined) return new Response(null, { status, headers });
    headers.set("Content-Type", "application/json");
    return new Response(JSON.stringify(body), { status, headers });
  };
  const refuse = (status: number, error: McpError, id: string | number | null = null) =>
    reply(status, errorResponse(id, error));

  const origin = request.headers.get("Origin");
  if (origin !== null && !context.allowedOrigins?.includes(origin))
    return refuse(403, new McpError(ErrorCode.invalidRequest, "Origin not allowed"));
  if (request.method !== "POST") {
    headers.set("Allow", "POST");
    return refuse(405, new McpError(ErrorCode.invalidRequest, "Use POST"));
  }
  if (!/^application\/json\s*(;|$)/i.test(request.headers.get("Content-Type") ?? ""))
    return refuse(400, new McpError(ErrorCode.parse, "Content-Type must be application/json"));

  let message: unknown;
  try {
    const tooLong = () =>
      refuse(413, new McpError(ErrorCode.invalidRequest, "The request is too large"));
    if (Number(request.headers.get("Content-Length")) > MAX_BODY_CHARS) return tooLong();
    const body = await request.text();
    if (body.length > MAX_BODY_CHARS) return tooLong();
    message = JSON.parse(body);
  } catch {
    return refuse(400, new McpError(ErrorCode.parse, "The body isn't valid JSON"));
  }
  const id = isObject(message) && isRequestId(message.id) ? message.id : null;
  const route = routeOf(message);

  // Proxies route on the headers and we act on the body, so they must not disagree.
  for (const [header, value] of [
    ["Mcp-Method", route.method],
    ["Mcp-Name", route.name],
  ] as const) {
    const given = request.headers.get(header);
    const read = given !== null && header === "Mcp-Name" ? readHeader(given) : given;
    if (given !== null && read !== value) return refuse(400, mismatch(header), id);
    if (value !== undefined && value !== "" && value.length <= MAX_ECHO)
      headers.set(header, writeHeader(value));
  }
  const inHeader = request.headers.get("Mcp-Protocol-Version");
  const inBody = declaredVersion(message);
  if (inHeader !== null && !isSupportedVersion(inHeader))
    return refuse(400, unsupportedVersion(inHeader), id);
  if (inHeader !== null && inBody !== undefined && inBody !== inHeader)
    return refuse(400, mismatch("Mcp-Protocol-Version"), id);
  if (inBody !== undefined && !isSupportedVersion(inBody))
    return refuse(400, unsupportedVersion(inBody), id);
  if (route.method === "server/discover") {
    if (inHeader !== null && inHeader !== LATEST_PROTOCOL_VERSION)
      return refuse(400, unsupportedVersion(inHeader), id);
    if (inBody !== undefined && inBody !== LATEST_PROTOCOL_VERSION)
      return refuse(400, unsupportedVersion(inBody), id);
  }
  const version =
    inBody ??
    inHeader ??
    // Only the newer revision has it.
    (route.method === "server/discover" ? LATEST_PROTOCOL_VERSION : LEGACY_PROTOCOL_VERSION);
  headers.set("Mcp-Protocol-Version", version);

  // The revision doesn't say what headers a notification needs.
  if (isNotification(message)) return reply(202);

  if (version === LATEST_PROTOCOL_VERSION && route.method !== undefined) {
    const required = [
      ["Mcp-Protocol-Version", version],
      ["Mcp-Method", route.method],
      ["Mcp-Name", route.name],
    ] as const;
    for (const [header, value] of required)
      if (value !== undefined && !request.headers.has(header))
        return refuse(400, missing(header), id);
    try {
      checkModernParams(isObject(message) ? message.params : undefined);
    } catch (error) {
      if (error instanceof McpError) return refuse(400, error, id);
      throw error;
    }
  }

  const response = await handleMcpMessage(server, message, {
    // Only these: nothing else a caller puts in `context` may widen what is allowed.
    scopes: Array.isArray(context.scopes) ? context.scopes : [],
    protocolVersion: version,
  });
  // Only a notification has no answer.
  if (!response) return reply(202);

  const bearer = challenge(response, context);
  if (bearer) headers.set("WWW-Authenticate", bearer);

  if (
    "result" in response &&
    (route.method === "tools/list" || route.method === "server/discover")
  ) {
    // Of the result alone: the rest of the body is the request's own id.
    const etag = `"${await sha256Hex(JSON.stringify(response.result))}"`;
    headers.set("ETag", etag);
    headers.set("Cache-Control", "private, no-cache");
    if (matches(request.headers.get("If-None-Match"), etag)) return reply(304);
  }
  return reply(statusOf(response, version === LATEST_PROTOCOL_VERSION), response);
}
