import type { McpScope } from "@cal/intents";
import { MCP_PREFS_OFF, type McpPrefs } from "../../shared/mcp";
import { isObject } from "../ai/input";

// `prefs` as they can be: transcripts are a step beyond summaries, never offered alone.
export const settle = (prefs: McpPrefs): McpPrefs => ({
  ...prefs,
  allowMeetingTranscripts: prefs.allowMeetingSummaries && prefs.allowMeetingTranscripts,
});

const KEYS = Object.keys(MCP_PREFS_OFF) as (keyof McpPrefs)[];

// The saved preferences. Whatever isn't plainly on is off.
export function savedPrefs(value: unknown): McpPrefs {
  const prefs = { ...MCP_PREFS_OFF };
  if (isObject(value)) for (const key of KEYS) prefs[key] = value[key] === true;
  return settle(prefs);
}

// What a window asks to change, or undefined when it is anything but that.
export function prefsPatch(value: unknown): Partial<McpPrefs> | undefined {
  if (!isObject(value)) return undefined;
  const patch: Partial<McpPrefs> = {};
  for (const [name, flag] of Object.entries(value)) {
    const key = KEYS.find((each) => each === name);
    if (!key || typeof flag !== "boolean") return undefined;
    patch[key] = flag;
  }
  return patch;
}

/**
 * What an assistant on this Mac may do. `schedule:write` is always there, for Cal's own time
 * blocks: whether calendar events can be written too is up to the backend, which has no
 * `manageCalendarEvent` unless they may.
 */
export function grantedScopes(prefs: McpPrefs): McpScope[] {
  if (!prefs.enabled) return [];
  const { allowMeetingSummaries, allowMeetingTranscripts } = settle(prefs);
  return [
    "tasks:read",
    "habits:read",
    "schedule:read",
    "proposals:create",
    "tasks:write",
    "habits:write",
    "schedule:write",
    ...(allowMeetingSummaries ? (["meetings:read"] as const) : []),
    ...(allowMeetingTranscripts ? (["meetings:transcripts:read"] as const) : []),
  ];
}
