import type { ApplicableProposal, ProposalOptions, ProposalReply } from "@cal/app-core";
import type { Intent, ProposalStatus } from "@cal/intents";

/*
 * Local MCP as main and the window both see it (main/mcp): lets AI assistants on this Mac
 * use Cal through a private socket. Everything is off until the user turns it on.
 */

export interface McpPrefs {
  // Whether the server runs at all. The rest count only while it does.
  enabled: boolean;
  // Creating, changing and deleting events in this Mac's calendars.
  allowCalendarWrites: boolean;
  allowMeetingSummaries: boolean;
  // What was said word for word. Needs `allowMeetingSummaries`.
  allowMeetingTranscripts: boolean;
}

export const MCP_PREFS_OFF: McpPrefs = {
  enabled: false,
  allowCalendarWrites: false,
  allowMeetingSummaries: false,
  allowMeetingTranscripts: false,
};

export interface McpState {
  prefs: McpPrefs;
  // "error" when it should be running and couldn't start.
  status: "running" | "stopped" | "error";
  // Why, written for the user.
  error?: string;
  // Adds Cal to Claude Code, for a terminal.
  claudeCodeCommand: string;
  // Cal's server for assistants that aren't on this Mac, and the command that adds it to
  // Claude Code. Absent when the build's Convex deployment has no known site address.
  remote?: { url: string; command: string };
  // Whether this Mac uploads when the user is busy, for assistants on Remote MCP
  // (main/mcp/busySlots.ts). Each account chooses for itself; this is the choice of the one
  // signed in. It has nothing to do with `prefs.enabled`, which is about this Mac alone.
  shareBusySlots: boolean;
  // Busy times shared before are still to be deleted from Cal's server: it can't be reached,
  // or they are another account's.
  clearingBusySlots: boolean;
  // Why what was chosen about busy times may not last or can't be known, written for the user.
  busySlotsError?: string;
}

// The sign-in something was read under (`Session.account`). It is good for nothing once anyone
// has signed in or out since, even as the same user.
export interface RemoteAccount {
  user: string;
  generation: number;
}

// How claiming a proposal for this Mac went (`ClaimOutcome` in the backend's mcp/store.ts).
export type RemoteClaim =
  | "claimed"
  | "already_claimed"
  | "already_applied"
  | "expired"
  | "not_found"
  | "settled";

// A change an assistant proposed over Remote MCP, for this Mac to work out again.
export interface RemoteProposal {
  proposalId: string;
  label: string;
  status: ProposalStatus;
  // Epoch ms.
  expiresAt: number;
  intents: Intent[];
  // Whose it is. Main applies it to no one else's records.
  account: RemoteAccount;
}

// An assistant the user has let in over Remote MCP (`OAuthGrant` in the backend's mcp.ts).
export interface RemoteGrant {
  familyId: string;
  clientId: string;
  // What it calls itself. Only the host is verified.
  clientName: string;
  clientHost: string;
  scopes: string[];
  // Epoch ms.
  createdAt: number;
  lastUsedAt: number;
}

export interface McpErrorInfo {
  code: string;
  message: string;
}

// A call that fails rejects with a plain McpErrorInfo; it isn't an Error.
export interface McpBridge {
  state(): Promise<McpState>;
  setPrefs(patch: Partial<McpPrefs>): Promise<McpState>;
  // Opens Cal's bundle in Claude Desktop, which asks before it installs it.
  installClaudeDesktop(): Promise<void>;
  // The signed-in user's own proposal, whatever its status; null when there is none.
  fetchRemoteProposal(proposalId: string): Promise<RemoteProposal | null>;
  // Reserves it for this Mac, so that neither an assistant nor another Mac can apply it.
  claimRemoteProposal(proposalId: string, account: RemoteAccount): Promise<RemoteClaim>;
  // Gives the claim back; nothing was written.
  releaseRemoteProposal(proposalId: string, account: RemoteAccount): Promise<void>;
  // Applies `proposal`, which must be claimed, if `account` is still the one signed in.
  // Resolves with an error as `applyProposal` in CalBridge does.
  applyRemoteProposal(
    proposal: ApplicableProposal,
    options: ProposalOptions,
    account: RemoteAccount,
  ): Promise<ProposalReply>;
  // Tells the server this Mac applied it, as often as it takes; false when the server has it
  // as someone else's.
  markRemoteProposalFinalized(proposalId: string, account: RemoteAccount): Promise<boolean>;
  // The next three are for `accountId` alone, and are refused unless it is the one signed in.
  // Turning sharing off also deletes what was shared, as `clearBusySlots` does.
  setShareBusySlots(enabled: boolean, accountId: string): Promise<McpState>;
  // Stops sharing busy times, and deletes all that were shared, from the user's other Macs too,
  // whether or not this one shares. When that can't be done now, `clearingBusySlots` stays on
  // until it is.
  clearBusySlots(accountId: string): Promise<McpState>;
  // The assistants the user has let in, latest used first.
  listOAuthGrants(accountId: string): Promise<RemoteGrant[]>;
  // Ends one; `revoked` is false when there is no such one.
  revokeOAuthGrant(familyId: string): Promise<{ revoked: boolean }>;
  // Ends all of `accountId`'s, if it is still the one signed in, and says how many there were.
  revokeAllOAuthGrants(accountId: string): Promise<{ revoked: number }>;
  onChange(listener: (state: McpState) => void): () => void;
}

export type McpMethod = Exclude<keyof McpBridge, "onChange">;
export type McpReply = { ok: true; value: unknown } | { ok: false; error: McpErrorInfo };
