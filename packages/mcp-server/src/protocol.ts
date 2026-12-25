/*
 * Names and shapes of the protocol. Revision 2026-07-28 is stateless: each request says
 * which version it speaks in `_meta`. 2025-11-25 agreed on one in an `initialize` handshake.
 */

export const LATEST_PROTOCOL_VERSION = "2026-07-28";
export const LEGACY_PROTOCOL_VERSION = "2025-11-25";
export const SUPPORTED_PROTOCOL_VERSIONS = [
  LATEST_PROTOCOL_VERSION,
  LEGACY_PROTOCOL_VERSION,
] as const;

export type ProtocolVersion = (typeof SUPPORTED_PROTOCOL_VERSIONS)[number];

export const isSupportedVersion = (version: unknown): version is ProtocolVersion =>
  SUPPORTED_PROTOCOL_VERSIONS.some((each) => each === version);

export const VERSION_META = "io.modelcontextprotocol/protocolVersion";
export const CLIENT_CAPABILITIES_META = "io.modelcontextprotocol/clientCapabilities";
export const SERVER_INFO_META = "io.modelcontextprotocol/serverInfo";
export const UI_EXTENSION = "io.modelcontextprotocol/ui";

export type JsonObject = Record<string, unknown>;
export type RequestId = string | number;

export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: RequestId; result: JsonObject }
  // No id when the message was too broken to have one.
  | { jsonrpc: "2.0"; id: RequestId | null; error: JsonRpcError };

export interface JsonRpcError {
  code: number;
  message: string;
  data?: JsonObject;
}

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isRequestId = (value: unknown): value is RequestId =>
  typeof value === "string" || (typeof value === "number" && Number.isFinite(value));

// The version a message says it speaks, supported or not.
export function declaredVersion(message: unknown): unknown {
  if (!isObject(message) || !isObject(message.params) || !isObject(message.params._meta)) return;
  return message.params._meta[VERSION_META];
}

export async function sha256Hex(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
