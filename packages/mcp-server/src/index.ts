export type { Interval } from "@cal/scheduler";
export {
  createMcpServer,
  handleMcpMessage,
  type McpContext,
  type McpServer,
  type McpServerOptions,
} from "./dispatch";
export { ErrorCode, McpError, ToolError, type ToolErrorCode } from "./errors";
export { handleMcpHttpRequest, type McpHttpContext } from "./http";
export {
  chosenTimes,
  clashesOf,
  commitVerdict,
  isKnownClash,
  isReusable,
  PROPOSAL_TTL_MS,
  spanOf,
} from "./proposals";
export {
  type JsonRpcResponse,
  LATEST_PROTOCOL_VERSION,
  LEGACY_PROTOCOL_VERSION,
  type ProtocolVersion,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "./protocol";
export { SCHEDULE_PREVIEW_URI, schedulePreviewHtml, UI_MIME_TYPE } from "./schedulePreview";
export type * from "./types";
export { mergeIntervals } from "./views";
