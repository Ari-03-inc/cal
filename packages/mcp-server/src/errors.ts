import type { McpScope } from "@cal/intents";
import { type JsonObject, SUPPORTED_PROTOCOL_VERSIONS } from "./protocol";

export const ErrorCode = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  // 2025-11-25 only; 2026-07-28 uses invalidParams.
  resourceNotFound: -32002,
  // Cal's own, from the range left to servers.
  insufficientScope: -32010,
  headerMismatch: -32020,
  unsupportedVersion: -32022,
} as const;

/** A JSON-RPC error. Its message and data go to the caller, so keep internals out. */
export class McpError extends Error {
  override readonly name = "McpError";

  constructor(
    readonly code: number,
    message: string,
    readonly data?: JsonObject,
  ) {
    super(message);
  }
}

export const unsupportedVersion = (requested: unknown) =>
  new McpError(ErrorCode.unsupportedVersion, "Unsupported protocol version", {
    supported: [...SUPPORTED_PROTOCOL_VERSIONS],
    requested: String(requested).slice(0, 64),
  });

// The HTTP layer turns this into a 403 that asks for `requiredScopes`.
export const insufficientScope = (
  requiredScopes: readonly McpScope[],
  granted: readonly string[],
) =>
  new McpError(ErrorCode.insufficientScope, `This needs ${requiredScopes.join(", ")}`, {
    error: "insufficient_scope",
    requiredScopes: [...requiredScopes],
    missingScopes: requiredScopes.filter((scope) => !granted.includes(scope)),
  });

export type ToolErrorCode =
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "IDEMPOTENCY_KEY_REUSED"
  | "PROPOSAL_NOT_FOUND"
  | "PROPOSAL_ALREADY_APPLIED"
  | "PROPOSAL_ALREADY_CLAIMED"
  | "PROPOSAL_EXPIRED"
  | "PROPOSAL_REJECTED"
  | "PROPOSAL_STALE"
  | "LOCAL_FINALIZATION_REQUIRED";

/** A tool that couldn't do what was asked: a result the model can read and act on. */
export class ToolError extends Error {
  override readonly name = "ToolError";

  constructor(
    readonly code: ToolErrorCode,
    message: string,
    readonly details: JsonObject = {},
  ) {
    super(message);
  }
}
