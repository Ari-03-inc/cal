import { MCP_PREFS_OFF, type McpPrefs, type McpState } from "../../shared/mcp";
import { claudeCodeCommand, type LocalMcp, remoteEndpoint } from ".";
import type { OAuthGrants } from "./grants";
import { settle } from "./prefs";

/*
 * Local MCP for fixture launches: the settings work, but nothing listens and nothing is
 * saved, so screenshots don't depend on this Mac. `opened` hears of the bundle that would
 * have been opened.
 */
export function createFixtureMcp(
  onChange: (state: McpState) => void,
  opened: (file: string) => void,
): LocalMcp {
  let prefs = MCP_PREFS_OFF;
  // Only one account is ever signed in.
  let shareBusySlots = false;
  const state = (): McpState => ({
    prefs,
    status: prefs.enabled ? "running" : "stopped",
    claudeCodeCommand: claudeCodeCommand(
      "/Applications/Cal.app/Contents/Resources/mcp/cal-mcp.mjs",
    ),
    remote: remoteEndpoint("https://cal.convex.cloud"),
    shareBusySlots,
    clearingBusySlots: false,
  });
  const changed = () => {
    onChange(state());
    return state();
  };
  const share = async (enabled: boolean) => {
    shareBusySlots = enabled;
    return changed();
  };
  return {
    state,
    start: async () => undefined,
    setPrefs: async (patch: Partial<McpPrefs>) => {
      prefs = settle({ ...prefs, ...patch });
      return changed();
    },
    setShareBusySlots: (enabled, _accountId) => share(enabled),
    clearBusySlots: (_accountId) => share(false),
    installClaudeDesktop: async () => opened("Cal-Local.mcpb"),
    stop: () => undefined,
  };
}

/** Two assistants already let in, who can be disconnected. */
export function createFixtureGrants(): OAuthGrants {
  const lastUsedAt = Date.now();
  let grants = [
    { name: "Claude", host: "claude.ai", scopes: ["tasks:read", "schedule:read"] },
    { name: "ChatGPT", host: "chatgpt.com", scopes: ["tasks:read", "tasks:write"] },
  ].map(({ name, host, scopes }) => ({
    familyId: name,
    clientId: `https://${host}/client`,
    clientName: name,
    clientHost: host,
    scopes,
    createdAt: lastUsedAt,
    lastUsedAt,
  }));
  const end = (ends: (familyId: string) => boolean) => {
    const before = grants.length;
    grants = grants.filter(({ familyId }) => !ends(familyId));
    return before - grants.length;
  };
  return {
    listOAuthGrants: async (_accountId) => grants,
    revokeOAuthGrant: async (id) => ({ revoked: end((familyId) => familyId === id) > 0 }),
    revokeAllOAuthGrants: async (_accountId) => ({ revoked: end(() => true) }),
  };
}
